import { api } from "./api";
import { prepareEpubChapterHtml } from "./epub";
import { b64ToBytes } from "./files";
import {
  mobiCoverCandidates,
  parseMobiCoverHeader,
  readRecordOffsets,
} from "./mobi";
import type { MobiRangeReader } from "./mobiLazy";
import { extractPageImageUrls } from "./pageImages";
import { pageUrl } from "./pageUrl";
import { downscaleDataUrl } from "./thumbs";

/**
 * Tải ảnh bìa lười cho kệ sách (Library.tsx `BookCover`):
 * - Cache cấp ứng dụng (module singleton `CoverCache(300)` + IndexedDB lưu bền
 *   ảnh thu nhỏ PDF) để thoát sách quay về kệ thấy ảnh bìa NGAY LẬP TỨC, không
 *   render lại từ đầu; vẫn giữ nạp lười qua IntersectionObserver (rootMargin 200px).
 * - PDF: dùng `openPdf` (đọc range qua Rust `read_range`, không nạp cả file) ->
 *   `renderThumb(0)` -> `downscaleDataUrl(..., 240)` -> luôn gọi `book.close()`
 *   trong `finally`. PDF có mật khẩu (`PDF_MAT_KHAU`) hoặc lỗi trả `null` gọn.
 * - MOBI/AZW3: đọc header (~64 KB), thử ứng viên EXTH 201/202 rồi quét tối đa 6
 *   record từ `firstImageIndex`, kiểm tra 16 byte magic JPEG/PNG/GIF/WebP (tránh
 *   record `FONT`/`RESC`/`INDX` hoặc spacer 1×1) -> trả URL `mio-page://mobi/...`.
 * - EPUB: đọc mục lục + chương đầu, trích ảnh bìa -> trả URL `mio-page://epub/...`.
 * - CBZ: lưu URL `mio-page://cbz/.../0` vào cache sau lần đầu cuộn tới để quay
 *   về kệ không nháy trắng hay đợi observer lại.
 * - CBR: cố ý bỏ qua ở kệ sách vì `node-unrar-js` WASM buộc nạp cả file RAR vào RAM.
 */

const IDB_NAME = "mio-cover-thumbs-v1";
const IDB_STORE = "thumbs";
const IDB_MAX_ENTRIES = 300;

let idbPromise: Promise<IDBDatabase | null> | null = null;

function openCoverDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!idbPromise) {
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            const store = db.createObjectStore(IDB_STORE, { keyPath: "key" });
            store.createIndex("ts", "ts", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return idbPromise;
}

async function idbGetThumb(key: string): Promise<string | null> {
  const db = await openCoverDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as { url?: string } | undefined;
        resolve(typeof rec?.url === "string" ? rec.url : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutThumb(key: string, url: string): Promise<void> {
  const db = await openCoverDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put({ key, url, ts: Date.now() });
      const countReq = store.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - IDB_MAX_ENTRIES;
        if (excess > 0) {
          let removed = 0;
          const curReq = store.index("ts").openCursor();
          curReq.onsuccess = () => {
            const cursor = curReq.result;
            if (cursor && removed < excess) {
              cursor.delete();
              removed++;
              cursor.continue();
            }
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Kiểm tra 16 byte đầu có đúng magic header của ảnh thật (JPEG/PNG/GIF/WebP) không. */
export function hasImageMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return true; // PNG
  }
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return true; // GIF
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true; // WebP
  }
  return false;
}

export class CoverCache {
  private map = new Map<string, string>();
  private failed = new Set<string>();
  private inflight = new Map<string, Promise<string | null>>();

  constructor(private max = 300) {}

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

  set(key: string, url: string): void {
    this.failed.delete(key);
    this.map.delete(key);
    this.map.set(key, url);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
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
          this.set(key, v);
        } else if (!signal?.aborted) {
          this.failed.add(key);
          if (this.failed.size > 1000) {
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
  useDiskCache?: boolean;
}

/** Render bìa trang 0 cho PDF qua range reader của `openPdf`, thu nhỏ ≤ 240px,
 *  lưu IndexedDB và luôn đóng tài liệu sau khi xong để tránh rò rỉ handle/RAM. */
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

  const useDisk = deps.useDiskCache !== false && !deps.openPdf;
  const diskKey = `pdf:${path.replace(/\\/g, "/").toLowerCase()}:${fileSize}`;
  if (useDisk) {
    const cached = await idbGetThumb(diskKey);
    if (cached) return cached;
  }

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
    const finalUrl = await shrink(raw, 240).catch(() => raw);
    if (useDisk && finalUrl) {
      void idbPutThumb(diskKey, finalUrl);
    }
    return finalUrl;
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

/** Lấy URL ảnh bìa MOBI/AZW3 chỉ bằng đọc header (~64 KB) + 16 byte magic ảnh
 *  qua `read_range`, kiểm tra đúng định dạng ảnh thật (JPEG/PNG/GIF/WebP),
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
    const info = parseMobiCoverHeader(r0);
    if (!info) return null;
    const candidates = mobiCoverCandidates(info, nRec);
    for (const idx of candidates) {
      const recOff = offsets[idx]!;
      const recLen = offsets[idx + 1]! - recOff;
      // Bỏ qua record rỗng / metadata nhỏ (< 256B, trừ trường hợp fixture siêu nhỏ) hoặc > 32MB.
      if (recLen <= 0 || recLen > 32 * 1024 * 1024 || recOff >= fileSize) continue;
      const headLen = Math.min(16, recLen);
      const magicBytes =
        recOff + headLen <= probe.length
          ? probe.subarray(recOff, recOff + headLen)
          : b64ToBytes(await read(path, recOff, headLen));
      if (!hasImageMagicBytes(magicBytes)) continue;
      // Bỏ qua ảnh spacer 1x1 (< 256 byte) nếu vẫn còn ứng viên khác lớn hơn.
      if (recLen < 256 && candidates.length > 1) continue;
      return pageUrl("mobi", path, `${recOff}-${recLen}`);
    }
    return null;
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

export const shelfCoverCache = new CoverCache(300);
const shelfCoverQueue = new CoverQueue(2);

function coverCacheKey(format: string, path: string): string {
  return `${format.toLowerCase()}:${path.replace(/\\/g, "/").toLowerCase()}`;
}

export function supportsLazyBookCover(format: string): boolean {
  const f = format.toLowerCase();
  return f === "pdf" || f === "mobi" || f === "azw3" || f === "epub";
}

export function getCachedBookCover(format: string, path: string): string | null {
  return shelfCoverCache.get(coverCacheKey(format, path));
}

export function rememberBookCover(format: string, path: string, url: string): void {
  shelfCoverCache.set(coverCacheKey(format, path), url);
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
