import { api } from "./api";
import { prepareEpubChapterHtml } from "./epub";
import { b64ToBytes } from "./files";
import { parseMobiHeader, readRecordOffsets, resolveMobiCoverRecord } from "./mobi";
import type { MobiRangeReader } from "./mobiLazy";
import { extractPageImageUrls } from "./pageImages";
import { pageUrl } from "./pageUrl";
import { downscaleDataUrl } from "./thumbs";

/**
 * Tải ảnh bìa lười cho kệ sách (Library.tsx `BookCover`):
 * - PDF: dùng `openPdf` (đọc range qua Rust `read_range`, không nạp cả file) ->
 *   `renderThumb(0)` -> `downscaleDataUrl(..., 240)` -> luôn gọi `book.close()`
 *   trong `finally` để không rò handle hay RAM. PDF có mật khẩu ném `PDF_MAT_KHAU`
 *   sẽ bắt gọn và trả `null` (giữ bìa gradient + tên sách, không bao giờ hỏi mật khẩu).
 * - MOBI/AZW3: chỉ đọc 64 KB đầu file (header + bảng offsets + Record 0), lấy
 *   EXTH CoverOffset/ThumbOffset hoặc ảnh đầu tiên -> trả URL `mio-page://mobi/...`
 *   nhị phân (không đọc ảnh trong JS, không base64).
 * - EPUB: đọc mục lục + chương đầu, trích ảnh bìa -> trả URL `mio-page://epub/...`.
 * - CBR: cố ý bỏ qua ở kệ sách vì `node-unrar-js` WASM buộc nạp toàn bộ file RAR
 *   vào RAM.
 * - Giới hạn tối đa 2 tác vụ đồng thời (`CoverQueue(2)`) và cache LRU tối đa 60 bìa
 *   (`CoverCache(60)`) để thư mục hàng trăm PDF cuộn mượt, RAM có trần.
 */

export class CoverCache {
  private map = new Map<string, string>();
  private failed = new Set<string>();
  private inflight = new Map<string, Promise<string | null>>();

  constructor(private max = 60) {}

  get size(): number {
    return this.map.size;
  }

  get(key: string): string | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  hasFailed(key: string): boolean {
    return this.failed.has(key);
  }

  load(
    key: string,
    produce: () => Promise<string | null>,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const hit = this.get(key);
    if (hit) return Promise.resolve(hit);
    if (this.failed.has(key)) return Promise.resolve(null);
    const inf = this.inflight.get(key);
    if (inf) return inf;

    const p = produce()
      .then((v) => {
        this.inflight.delete(key);
        if (v) {
          this.map.set(key, v);
          while (this.map.size > this.max) {
            const oldest = this.map.keys().next().value;
            if (oldest === undefined) break;
            this.map.delete(oldest);
          }
        } else if (!signal?.aborted) {
          this.failed.add(key);
          if (this.failed.size > 500) {
            const first = this.failed.values().next().value;
            if (first !== undefined) this.failed.delete(first);
          }
        }
        return v;
      })
      .catch(() => {
        this.inflight.delete(key);
        if (!signal?.aborted) this.failed.add(key);
        return null;
      });
    this.inflight.set(key, p);
    return p;
  }

  clear(): void {
    this.map.clear();
    this.failed.clear();
    this.inflight.clear();
  }
}

export class CoverQueue {
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(private maxConcurrent = 2) {}

  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve, reject) => {
      const start = () => {
        if (signal?.aborted) {
          this.next();
          resolve(null);
          return;
        }
        this.running++;
        task()
          .then((res) => resolve(res))
          .catch((err) => reject(err))
          .finally(() => {
            this.running--;
            this.next();
          });
      };
      if (this.running < this.maxConcurrent) {
        start();
      } else {
        this.queue.push(start);
      }
    });
  }

  private next(): void {
    while (this.running < this.maxConcurrent && this.queue.length > 0) {
      const fn = this.queue.shift()!;
      fn();
    }
  }
}

export interface PdfCoverDeps {
  openPdf?: (
    path: string,
    size: number,
  ) => Promise<{ renderThumb: (i: number) => Promise<string>; close: () => void }>;
  downscale?: (dataUrl: string, maxWidth?: number) => Promise<string>;
  statSize?: (path: string) => Promise<number>;
}

/** Render bìa trang 0 cho PDF qua range reader của `openPdf`, thu nhỏ ≤ 240px
 *  và luôn đóng tài liệu sau khi xong để tránh rò rỉ handle/RAM. */
export async function loadPdfCover(
  path: string,
  size?: number,
  deps: PdfCoverDeps = {},
): Promise<string | null> {
  let fileSize = size && size > 0 ? size : 0;
  if (!fileSize) {
    try {
      fileSize = deps.statSize
        ? await deps.statSize(path)
        : (await api.fileMetadata(path)).size;
    } catch {
      return null;
    }
  }
  if (!fileSize || fileSize <= 0) return null;

  let book: { renderThumb: (i: number) => Promise<string>; close: () => void } | null = null;
  try {
    if (deps.openPdf) {
      book = await deps.openPdf(path, fileSize);
    } else {
      const { openPdf, setupPdfWorker } = await import("./pdf");
      setupPdfWorker();
      book = await openPdf(path, fileSize);
    }
    const raw = await book.renderThumb(0);
    if (!raw) return null;
    const shrink = deps.downscale ?? downscaleDataUrl;
    return await shrink(raw, 240).catch(() => raw);
  } catch {
    // Bao gồm PDF_MAT_KHAU (PDF có mật khẩu) hoặc file hỏng -> giữ placeholder.
    return null;
  } finally {
    try {
      book?.close();
    } catch {
      // Bỏ qua lỗi khi đóng.
    }
  }
}

/** Lấy URL ảnh bìa MOBI/AZW3 chỉ bằng đọc header (~64 KB) qua `read_range`,
 *  không giải nén text và không chuyển base64 ảnh. */
export async function loadMobiCover(
  path: string,
  size?: number,
  read: MobiRangeReader = api.readRange,
  statSize?: (p: string) => Promise<number>,
): Promise<string | null> {
  let fileSize = size && size > 0 ? size : 0;
  if (!fileSize) {
    try {
      fileSize = statSize ? await statSize(path) : (await api.fileMetadata(path)).size;
    } catch {
      return null;
    }
  }
  if (fileSize < 78) return null;

  try {
    const probeLen = Math.min(fileSize, 65536);
    const probe = b64ToBytes(await read(path, 0, probeLen));
    if (probe.length < 78) return null;
    const nRec = new DataView(probe.buffer, probe.byteOffset, probe.byteLength).getUint16(76, false);
    if (nRec < 2) return null;

    const tableBytes = 78 + nRec * 8;
    let head: Uint8Array;
    if (tableBytes <= probe.length) {
      head = probe.subarray(0, tableBytes);
    } else {
      const rest = b64ToBytes(await read(path, probe.length, tableBytes - probe.length));
      head = new Uint8Array(tableBytes);
      head.set(probe, 0);
      head.set(rest, probe.length);
    }
    const offsets = readRecordOffsets(head, fileSize);
    const r0Start = offsets[0]!;
    const r0End = offsets[1]!;
    if (r0End <= r0Start || r0Start >= fileSize) return null;
    const r0 =
      r0End <= probe.length
        ? probe.subarray(r0Start, r0End)
        : b64ToBytes(await read(path, r0Start, r0End - r0Start));
    const header = parseMobiHeader(r0, "");
    const coverIdx = resolveMobiCoverRecord(header, nRec);
    if (coverIdx === null) return null;
    const recOff = offsets[coverIdx]!;
    const recLen = offsets[coverIdx + 1]! - recOff;
    if (recLen <= 0 || recLen > 32 * 1024 * 1024 || recOff >= fileSize) return null;
    return pageUrl("mobi", path, `${recOff}-${recLen}`);
  } catch {
    return null;
  }
}

export interface EpubCoverDeps {
  epubToc?: (path: string) => Promise<{ title: string; href: string }[]>;
  epubChapter?: (path: string, href: string) => Promise<string>;
}

/** Lấy URL ảnh bìa EPUB từ chương đầu (chỉ đọc mục lục + 1 entry HTML nhỏ),
 *  trả URL `mio-page://epub/...` (hoặc null nếu chương đầu thuần chữ). */
export async function loadEpubCover(
  path: string,
  deps: EpubCoverDeps = {},
): Promise<string | null> {
  try {
    const toc = deps.epubToc ? await deps.epubToc(path) : await api.epubToc(path);
    const first = toc[0];
    if (!first?.href) return null;
    const rawHtml = deps.epubChapter
      ? await deps.epubChapter(path, first.href)
      : await api.epubChapter(path, first.href);
    const cleaned = prepareEpubChapterHtml(rawHtml, path, first.href);
    const urls = extractPageImageUrls({ isImage: false, content: cleaned }, 1);
    return urls[0] ?? null;
  } catch {
    return null;
  }
}

const shelfCoverCache = new CoverCache(60);
const shelfCoverQueue = new CoverQueue(2);

function coverCacheKey(format: string, path: string): string {
  return `${format.toLowerCase()}:${path}`;
}

export function supportsLazyBookCover(format: string): boolean {
  const f = format.toLowerCase();
  return f === "pdf" || f === "mobi" || f === "azw3" || f === "epub";
}

export function getCachedBookCover(format: string, path: string): string | null {
  return shelfCoverCache.get(coverCacheKey(format, path));
}

export function loadBookCover(
  format: string,
  path: string,
  size?: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const f = format.toLowerCase();
  if (!supportsLazyBookCover(f)) return Promise.resolve(null);
  const key = coverCacheKey(f, path);
  return shelfCoverCache.load(
    key,
    () =>
      shelfCoverQueue.run(async () => {
        if (f === "pdf") return loadPdfCover(path, size);
        if (f === "mobi" || f === "azw3") return loadMobiCover(path, size);
        if (f === "epub") return loadEpubCover(path);
        return null;
      }, signal),
    signal,
  );
}
