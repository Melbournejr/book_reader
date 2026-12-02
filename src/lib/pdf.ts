import {
  getDocument,
  GlobalWorkerOptions,
  PDFDataRangeTransport,
  PasswordException,
} from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { ReaderPage } from "../components/Reader";
import type { PdfRect, SearchResult } from "../types";
import { api } from "./api";
import { b64ToBytes } from "./files";
import { isCanvasBlank } from "./pdfUtils";
import { makeSnippet, matchRects, type TextSegment } from "./search";

export { isCanvasBlank };

let workerReady = false;

/**
 * pdf.js 6 dùng các hàm ES2025 của Uint8Array (toHex/toBase64/fromBase64)
 * và Map/WeakMap (getOrInsert/getOrInsertComputed) mà WebView2 cũ và Node
 * thử nghiệm chưa có — thiếu là mọi PDF đều lỗi ngay lúc mở (hàm
 * fingerprints gọi toHex, render gọi getOrInsertComputed). Polyfill khi
 * chưa có sẵn, có sẵn rồi thì không đụng vào.
 */
(function polyfillUint8ArrayExtras() {
  const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
  if (typeof proto.toHex !== "function") {
    proto.toHex = function (this: Uint8Array): string {
      let s = "";
      for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, "0");
      return s;
    };
  }
  if (typeof proto.toBase64 !== "function") {
    proto.toBase64 = function (this: Uint8Array): string {
      let bin = "";
      const CHUNK = 0x8000;
      for (let i = 0; i < this.length; i += CHUNK) {
        bin += String.fromCharCode.apply(
          null,
          this.subarray(i, i + CHUNK) as unknown as number[],
        );
      }
      return btoa(bin);
    };
  }
  const ctor = Uint8Array as unknown as Record<string, unknown>;
  if (typeof ctor.fromBase64 !== "function") {
    ctor.fromBase64 = (b64: string): Uint8Array => {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
  }
  if (typeof ctor.fromHex !== "function") {
    ctor.fromHex = (hex: string): Uint8Array => {
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    };
  }
  // Math.sumPrecise (ES2025) — pdf.js dùng để tính kích thước font/bảng;
  // thiếu thì nó chỉ cảnh báo rồi dùng đường vòng, nhưng cứ thêm cho chắc.
  const math = Math as unknown as Record<string, unknown>;
  if (typeof math.sumPrecise !== "function") {
    math.sumPrecise = function (values: Iterable<number>): number {
      let sum = 0;
      let comp = 0;
      for (const v of values) {
        const t = sum + v;
        if (Math.abs(sum) >= Math.abs(v)) comp += sum - t + v;
        else comp += v - t + sum;
        sum = t;
      }
      return sum + comp;
    };
  }
  // Map/WeakMap "upsert" (ES2025) — pdf.js gọi getOrInsertComputed ở khắp nơi.
  for (const Ctor of [Map, WeakMap] as const) {
    const p = Ctor.prototype as unknown as Record<string, unknown>;
    if (typeof p.getOrInsert !== "function") {
      p.getOrInsert = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
        if (this.has(key)) return this.get(key);
        this.set(key, value);
        return value;
      };
    }
    if (typeof p.getOrInsertComputed !== "function") {
      p.getOrInsertComputed = function (
        this: Map<unknown, unknown>,
        key: unknown,
        callback: (k: unknown) => unknown,
      ) {
        if (this.has(key)) return this.get(key);
        const value = callback(key);
        this.set(key, value);
        return value;
      };
    }
  }
})();

/** Gọi 1 lần lúc app chạy: chỉ worker pdf.js vào file đã bundle. */
export function setupPdfWorker(): void {
  if (workerReady) return;
  GlobalWorkerOptions.workerSrc = workerUrl;
  workerReady = true;
}

/**
 * Transport đọc PDF theo đoạn byte qua lệnh Rust read_range: pdf.js xin
 * đoạn nào thì đọc đoạn đó, không bao giờ nạp cả file PDF vào RAM.
 * (pdf.js mặc định xin theo đoạn 64 KB; đoạn đầu 64 KB nạp trước làm
 * initialData để nó đọc được mục lục/xref ngay.)
 */
class TauriRangeTransport extends PDFDataRangeTransport {
  private inflight = new Set<string>();

  constructor(
    private fetchRange: (begin: number, end: number) => Promise<Uint8Array>,
    length: number,
    initialData: Uint8Array,
  ) {
    super(length, initialData, length <= initialData.length);
  }

  override requestDataRange(begin: number, end: number): void {
    const key = `${begin}-${end}`;
    if (this.inflight.has(key)) return;
    this.inflight.add(key);
    const attempt = (retriesLeft: number): void => {
      void this.fetchRange(begin, end)
        .then((chunk) => {
          this.inflight.delete(key);
          this.onDataRange(begin, chunk);
        })
        .catch(() => {
          if (retriesLeft > 0) {
            setTimeout(() => attempt(retriesLeft - 1), 60);
            return;
          }
          this.inflight.delete(key);
          // chunk null = báo cho pdf.js biết đoạn này lỗi sau khi đã thử lại.
          this.onDataRange(begin, null);
        });
    };
    attempt(1);
  }
}

export interface PdfBook {
  numPages: number;
  /** Render 1 trang; highlightRects (viewport scale 1) vẽ nền vàng lên
   *  chỗ khớp khi nhảy tới kết quả tìm — trang có highlight không vào cache. */
  renderPage: (i: number, highlightRects?: PdfRect[]) => Promise<ReaderPage>;
  /** Render thumbnail nhỏ (rộng tối đa 240px) cho lưới trang. */
  renderThumb: (i: number) => Promise<string>;
  /** Tìm chữ trong toàn bộ PDF, từng trang một (có tiến độ, hủy được). */
  search: (
    query: string,
    onProgress: (done: number, total: number) => void,
    signal: AbortSignal,
  ) => Promise<SearchResult[]>;
  /** Text thuần của 1 trang (cho TTS đọc thành tiếng). */
  pageText: (i: number) => Promise<string>;
  close: () => void;
}

/** Canvas dùng để render 1 trang PDF (mặc định: canvas của trình duyệt).
 * pdf.js v6 tự lấy context từ canvas, nên factory chỉ cần tạo canvas. */
export type CanvasFactory = (w: number, h: number) => HTMLCanvasElement;

function domCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

/**
 * Mở PDF: trả về số trang + hàm render từng trang khi lật tới.
 * `fetchRange` mặc định đọc qua lệnh Rust read_range (app thật); test
 * truyền hàm đọc từ fs. Ném lỗi có message "PDF_MAT_KHAU" nếu file có
 * mật khẩu.
 */
export async function openPdf(
  path: string,
  size: number,
  fetchRange: (begin: number, end: number) => Promise<Uint8Array> = (begin, end) =>
    api.readRange(path, begin, end - begin).then(b64ToBytes),
  makeCanvas: CanvasFactory = domCanvas,
  standardFontDataUrl = "standard_fonts/",
): Promise<PdfBook> {
  const firstLen = Math.min(size, 65536);
  const initial = await fetchRange(0, firstLen);
  const transport = new TauriRangeTransport(
    (begin, end) => fetchRange(begin, end),
    size,
    initial,
  );
  let doc: PDFDocumentProxy;
  const loadingTask = getDocument({ range: transport, standardFontDataUrl });
  try {
    // standardFontDataUrl: font chuẩn (Helvetica/Times/...) để render
    // đúng chữ thay vì font hệ thống — file .pfb trong public/standard_fonts/.
    doc = await loadingTask.promise;
  } catch (e) {
    void loadingTask.destroy().catch(() => {});
    if (e instanceof PasswordException) throw new Error("PDF_MAT_KHAU");
    throw e;
  }

  // Cache trang đã render THÀNH CÔNG gần đây (tối đa 16 trang). Trang lỗi
  // hoặc render trắng xóa bất thường KHÔNG BAO GIỜ được đưa vào cache.
  const cache = new Map<number, ReaderPage>();
  // Hàng đợi tuần tự hóa render trong cùng 1 tài liệu PDF (concurrency = 1):
  // pdf.js dùng chung commonObjs (font/ảnh) giữa các trang; chạy nhiều
  // page.render() song song kèm page.cleanup() dễ xóa nhầm tài nguyên font/ảnh
  // của trang khác đang vẽ dở gây trang trắng xóa (lỗi v0.3.17 trên PDF 484 trang).
  let renderChain: Promise<unknown> = Promise.resolve();
  const enqueueRender = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = renderChain.then(fn, fn);
    renderChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const renderPageOnce = async (
    i: number,
    highlightRects?: PdfRect[],
  ): Promise<{ rp: ReaderPage; blank: boolean; hasContent: boolean }> => {
    const highlighted = !!highlightRects && highlightRects.length > 0;
    const page = await doc.getPage(i + 1);
    const v1 = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 1600 / Math.max(1, v1.width));
    const viewport = page.getViewport({ scale });
    const canvas = makeCanvas(
      Math.max(1, Math.floor(viewport.width)),
      Math.max(1, Math.floor(viewport.height)),
    );
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    await page.render({ canvas, viewport }).promise;
    const blank = isCanvasBlank(canvas);
    let hasContent = !blank;
    if (blank) {
      try {
        const tc = await page.getTextContent();
        if (tc.items.some((it) => "str" in it && Boolean(it.str.trim()))) {
          hasContent = true;
        } else {
          const ops = await page.getOperatorList();
          // Trang chỉ có lệnh khung/nền thường có <= 8 ops; nhiều hơn nghĩa là có hình/nét vẽ.
          hasContent = ops.fnArray.length > 8;
        }
      } catch {
        hasContent = true;
      }
    }
    if (highlighted && ctx) {
      // Vẽ nền vàng lên đúng hộp chữ khớp (rects ở hệ scale 1 -> nhân scale).
      ctx.fillStyle = "rgba(255, 224, 102, 0.55)";
      for (const r of highlightRects) {
        ctx.fillRect(r.x * scale, r.y * scale, r.w * scale, r.h * scale);
      }
    }
    const content = canvas.toDataURL("image/jpeg", 0.85);
    if (!content || !content.startsWith("data:image/") || content.length < 64) {
      throw new Error("PDF_RENDER_EMPTY");
    }
    return {
      rp: {
        content,
        isImage: true,
        label: `Trang ${i + 1}`,
      },
      blank,
      hasContent,
    };
  };

  const renderPage = async (i: number, highlightRects?: PdfRect[]): Promise<ReaderPage> => {
    const highlighted = !!highlightRects && highlightRects.length > 0;
    if (!highlighted) {
      const hit = cache.get(i);
      if (hit) return hit;
    }
    return enqueueRender(async () => {
      if (!highlighted) {
        const hit = cache.get(i);
        if (hit) return hit;
      }
      let res = await renderPageOnce(i, highlightRects);
      if (res.blank && res.hasContent) {
        // Trang có nội dung thật nhưng canvas trắng xóa: thử vẽ lại 1 lần sạch sẽ.
        await new Promise((r) => setTimeout(r, 40));
        res = await renderPageOnce(i, highlightRects);
        if (res.blank && res.hasContent) {
          throw new Error("PDF_RENDER_BLANK");
        }
      }
      if (!highlighted) {
        cache.set(i, res.rp);
        if (cache.size > 16) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      return res.rp;
    });
  };

  /** Thumbnail nhỏ cho lưới trang: render thẳng ở scale thấp, không qua cache trang lớn. */
  const renderThumb = async (i: number): Promise<string> =>
    enqueueRender(async () => {
      const page = await doc.getPage(i + 1);
      const v1 = page.getViewport({ scale: 1 });
      const scale = Math.min(0.5, 240 / Math.max(1, v1.width));
      const viewport = page.getViewport({ scale });
      const canvas = makeCanvas(
        Math.max(1, Math.floor(viewport.width)),
        Math.max(1, Math.floor(viewport.height)),
      );
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      await page.render({ canvas, viewport }).promise;
      return canvas.toDataURL("image/jpeg", 0.7);
    });

  /**
   * Tìm chữ trong toàn bộ PDF: đọc text từng trang qua getTextContent,
   * mỗi trang trả tối đa 3 kết quả kèm hộp chữ (để vẽ highlight khi nhảy
   * tới). Đọc từng trang + nhường event loop nên UI không đơ; hủy được
   * bằng AbortSignal (kết quả dở dang vẫn trả về tới trang đã đọc).
   */
  const search = async (
    query: string,
    onProgress: (done: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<SearchResult[]> => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: SearchResult[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      if (signal.aborted) return out;
      const page = await doc.getPage(p);
      try {
        const tc = await page.getTextContent();
        const viewport = page.getViewport({ scale: 1 });
        // Nối text các item, ghi lại [start,end) của từng item trong chuỗi.
        let text = "";
        const segs: TextSegment[] = [];
        for (const it of tc.items) {
          if (!("str" in it) || !it.str) continue;
          const tr = (it as { transform: number[] }).transform;
          const h = (it as { height?: number }).height ?? 10;
          const w = (it as { width?: number }).width ?? 0;
          // transform[4],[5] là góc dưới-trái trong hệ PDF (y từ dưới lên).
          const x = tr[4];
          const y = viewport.height - tr[5] - h;
          const start = text.length;
          text += it.str;
          segs.push({ start, end: text.length, x, y, w, h, str: it.str });
          text += " ";
        }
        for (const m of matchRects(text, segs, q)) {
          out.push({
            page: p - 1,
            label: `Trang ${p}`,
            snippet: makeSnippet(text, m.at, q.length),
            rects: m.rects,
          });
        }
      } finally {
        page.cleanup();
      }
      onProgress?.(p, doc.numPages);
      await new Promise((r) => setTimeout(r, 0));
    }
    return out;
  };

  return {
    numPages: doc.numPages,
    renderPage,
    renderThumb,
    search,
    /** Text thuần của 1 trang: nối các item text bằng khoảng trắng. */
    pageText: async (i: number): Promise<string> => {
      const page = await doc.getPage(i + 1);
      try {
        const tc = await page.getTextContent();
        const parts: string[] = [];
        for (const it of tc.items) {
          if ("str" in it && it.str) parts.push(it.str);
        }
        return parts.join(" ").replace(/\s+/g, " ").trim();
      } finally {
        page.cleanup();
      }
    },
    close: () => {
      cache.clear();
      doc.cleanup();
      void doc.loadingTask.destroy();
    },
  };
}
