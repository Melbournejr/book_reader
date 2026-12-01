import type { SearchResult } from "../types";
import type { ReaderPage } from "../components/Reader";
import { api } from "./api";
import { b64ToBytes } from "./files";
import {
  decodeText,
  mobiBodyHtml,
  palmdocDecompress,
  parseMobiHeader,
  readRecordOffsets,
  resolveMobiImageRecord,
  splitPages,
  trimMobiRecordExtra,
} from "./mobi";
import { pageUrl } from "./pageUrl";
import { searchTextPages, stripHtml } from "./search";

/**
 * Mở MOBI/AZW3 LƯỜI — chỉ đọc bảng chỉ mục + vùng text cần thiết, không đọc
 * hay mã hóa base64 toàn bộ ảnh lúc mở:
 *   1. Vùng text nén ≤ 8MB (tiểu thuyết, sách tranh, manga lớn): gộp đọc đầu
 *      file 64KB, đọc song song vùng text, giải nén LZ77 với buffer 4KB cố định,
 *      chia trang tuyến tính O(n). Ảnh nhúng đi qua URL nhị phân `mio-page://mobi/...`
 *      (ánh xạ `http://mio-page.localhost/mobi/...` trên Windows WebView2), chỉ nạp
 *      khi trang đó thực sự hiển thị.
 *   2. Vùng text nén > 8MB (tuyển tập thuần chữ khổng lồ): chỉ kiểm tra record
 *      chữ đầu tiên lúc mở, chia cửa sổ 2 text record (~8KB) mỗi trang và giải
 *      nén lười từng trang khi đọc tới.
 */

export type MobiRangeReader = (
  path: string,
  offset: number,
  length: number,
) => Promise<string>;

export interface MobiLazyBook {
  title: string;
  total: number;
  /** Nhãn trang cho lưới trang (sách chữ hiện danh sách thay vì ảnh). */
  chapterTitles: string[];
  loadPage: (i: number) => Promise<ReaderPage>;
  search: (
    query: string,
    onProgress?: (done: number, total: number) => void,
  ) => Promise<SearchResult[]>;
  /** Số byte đã đọc từ đĩa lúc mở (để test đo: phải nhỏ hơn nhiều so
   *  với kích thước file). */
  bytesReadAtOpen: number;
}

/** Ngưỡng chuyển sang giải nén chữ theo cửa sổ trang (8 MB chữ nén ≈ 16–20 MB HTML). */
const STREAMING_TEXT_THRESHOLD = 8 * 1024 * 1024;
const RECS_PER_STREAM_PAGE = 2;

/** Đọc 1 vùng byte theo các đoạn 4MB (tối đa 4 đoạn song song để giảm độ trễ IPC). */
async function readRegion(
  path: string,
  offset: number,
  length: number,
  read: MobiRangeReader,
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0);
  const CHUNK = 4 * 1024 * 1024;
  if (length <= CHUNK) {
    const part = b64ToBytes(await read(path, offset, length));
    return part.byteLength === length ? part : part.subarray(0, Math.min(length, part.byteLength));
  }
  const out = new Uint8Array(length);
  const tasks: { start: number; len: number }[] = [];
  for (let done = 0; done < length; done += CHUNK) {
    tasks.push({ start: done, len: Math.min(CHUNK, length - done) });
  }
  const CONCURRENCY = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const job = tasks[cursor++]!;
      const part = b64ToBytes(await read(path, offset + job.start, job.len));
      out.set(part.subarray(0, Math.min(job.len, part.length)), job.start);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, () => worker()),
  );
  return out;
}

/** Đổi placeholder `<img data-mobi-rec="N" />` thành URL nhị phân `mio-page://mobi/...`
 *  Dùng `decoding="sync"` (không dùng `loading="lazy" decoding="async"`) để ảnh đã
 *  pre-decode trong WarmImageCache(24) vẽ ngay ở khung hình đầu của cú lật, không
 *  nháy đen hay hiện dở nửa tấm. */
function replaceImagePlaceholders(
  pageHtml: string,
  imageUrl: (recIdx: number) => string | null,
): string {
  if (pageHtml.indexOf("data-mobi-rec") < 0) return pageHtml;
  return pageHtml.replace(/<img data-mobi-rec="(\d+)" \/>/g, (_m, n) => {
    const url = imageUrl(parseInt(n, 10));
    return url ? `<img src="${url}" decoding="sync" draggable="false" />` : "";
  });
}

export async function openMobiLazy(
  path: string,
  size: number,
  fallbackTitle: string,
  read: MobiRangeReader = api.readRange,
): Promise<MobiLazyBook> {
  if (size < 78) throw new Error("MOBI_KHONG_HOP_LE");
  let bytesRead = 0;
  const readBytes = async (offset: number, length: number): Promise<Uint8Array> => {
    const safeLen = Math.max(0, Math.min(length, size - offset));
    if (safeLen <= 0) return new Uint8Array(0);
    const b64 = await read(path, offset, safeLen);
    bytesRead += safeLen;
    return b64ToBytes(b64);
  };

  // 1. Gộp đọc 64KB đầu tiên: với sách thường (< 8.000 record) chỉ tốn ĐÚNG 1 lần đọc
  //    là có đủ cả PDB header + bảng offsets + Record 0.
  const probeLen = Math.min(size, 65536);
  const probe = await readBytes(0, probeLen);
  if (probe.length < 78) throw new Error("MOBI_KHONG_HOP_LE");
  const nRec = new DataView(probe.buffer, probe.byteOffset, probe.byteLength).getUint16(76, false);
  if (nRec < 1) throw new Error("MOBI_KHONG_HOP_LE");

  const tableBytes = 78 + nRec * 8;
  let head: Uint8Array;
  if (tableBytes <= probe.length) {
    head = probe.subarray(0, tableBytes);
  } else {
    const rest = await readBytes(probe.length, tableBytes - probe.length);
    head = new Uint8Array(tableBytes);
    head.set(probe, 0);
    head.set(rest, probe.length);
  }
  const offsets = readRecordOffsets(head, size);

  // 2. Đọc Record 0 -> header MOBI (dùng lại probe nếu đã nằm gọn trong 64KB đầu).
  const r0Start = offsets[0]!;
  const r0End = offsets[1]!;
  if (r0End <= r0Start || r0Start >= size) throw new Error("MOBI_KHONG_HOP_LE");
  const r0 =
    r0End <= probe.length
      ? probe.subarray(r0Start, r0End)
      : await readBytes(r0Start, r0End - r0Start);

  const {
    title,
    compression,
    encoding,
    textLength,
    textRecCount,
    firstImageIndex,
    extraFlags,
  } = parseMobiHeader(r0, fallbackTitle);

  const nText = Math.min(textRecCount, nRec - 1);
  if (nText < 1) throw new Error("MOBI_KF8");

  // Ảnh nhúng đi thẳng qua custom protocol nhị phân mio-page://mobi/<path>/<offset>-<length>
  // (hoặc http://mio-page.localhost/mobi/... trên Windows WebView2) — không bao giờ tạo chuỗi base64.
  const imageUrl = (recIdx: number): string | null => {
    const pdbIdx = resolveMobiImageRecord(recIdx, firstImageIndex, nRec);
    if (pdbIdx < 0 || pdbIdx >= nRec) return null;
    const recOff = offsets[pdbIdx]!;
    const recLen = offsets[pdbIdx + 1]! - recOff;
    if (recLen <= 0 || recOff >= size) return null;
    return pageUrl("mobi", path, `${recOff}-${recLen}`);
  };

  const textStart = offsets[1]!;
  const textEnd = Math.min(size, offsets[nText + 1] ?? size);
  const textSpan = Math.max(0, textEnd - textStart);

  // ---- TẦNG 2: Sách thuần chữ siêu lớn (> 8MB chữ nén) — giải nén lười theo cửa sổ trang ----
  if (textSpan > STREAMING_TEXT_THRESHOLD) {
    const firstRecEnd = Math.min(size, offsets[Math.min(nText + 1, 3)] ?? size);
    const sampleRegion = await readBytes(textStart, firstRecEnd - textStart);
    const r1Raw = trimMobiRecordExtra(
      sampleRegion.subarray(0, Math.min(sampleRegion.length, offsets[2]! - textStart)),
      extraFlags,
    );
    const r1Dec = compression === 2 ? palmdocDecompress(r1Raw) : r1Raw;
    if (!decodeText(r1Dec, encoding).trim()) throw new Error("MOBI_KF8");

    const totalPages = Math.max(1, Math.ceil(nText / RECS_PER_STREAM_PAGE));
    const pageCache = new Map<number, string>();

    const getRawPageHtml = async (pageIdx: number): Promise<string> => {
      const cached = pageCache.get(pageIdx);
      if (cached !== undefined) return cached;
      const recA = pageIdx * RECS_PER_STREAM_PAGE + 1;
      const recB = Math.min(nText, recA + RECS_PER_STREAM_PAGE - 1);
      const byteA = offsets[recA]!;
      const byteB = Math.min(size, offsets[recB + 1] ?? size);
      const region = await readRegion(path, byteA, byteB - byteA, read);
      const decParts: Uint8Array[] = [];
      let totalLen = 0;
      for (let r = recA; r <= recB; r++) {
        const slice = region.subarray(offsets[r]! - byteA, offsets[r + 1]! - byteA);
        const trimmed = trimMobiRecordExtra(slice, extraFlags);
        const dec = compression === 2 ? palmdocDecompress(trimmed) : trimmed;
        decParts.push(dec);
        totalLen += dec.length;
      }
      const joined = new Uint8Array(totalLen);
      let p = 0;
      for (const d of decParts) {
        joined.set(d, p);
        p += d.length;
      }
      const html = mobiBodyHtml(decodeText(joined, encoding)).replace(
        /<img\b[^>]*recindex=["']?(\d+)["']?[^>]*>/gi,
        (_m, n) => `<img data-mobi-rec="${n}" />`,
      );
      pageCache.set(pageIdx, html);
      if (pageCache.size > 32) {
        const oldest = pageCache.keys().next().value;
        if (oldest !== undefined) pageCache.delete(oldest);
      }
      return html;
    };

    const bytesReadAtOpen = bytesRead;
    const chapterTitles = Array.from({ length: totalPages }, (_, i) => `Trang ${i + 1}`);

    return {
      title,
      total: totalPages,
      chapterTitles,
      bytesReadAtOpen,
      loadPage: async (i: number): Promise<ReaderPage> => {
        if (i < 0 || i >= totalPages) throw new Error("Trang không tồn tại");
        const rawHtml = await getRawPageHtml(i);
        const content = replaceImagePlaceholders(rawHtml, imageUrl);
        return { content, isImage: false, label: `Trang ${i + 1}` };
      },
      search: async (query, onProgress) => {
        const q = query.trim();
        if (!q) return [];
        const out: SearchResult[] = [];
        const BATCH_PAGES = 64;
        for (let base = 0; base < totalPages; base += BATCH_PAGES) {
          const endPage = Math.min(totalPages, base + BATCH_PAGES);
          const recA = base * RECS_PER_STREAM_PAGE + 1;
          const recB = Math.min(nText, endPage * RECS_PER_STREAM_PAGE);
          const byteA = offsets[recA]!;
          const byteB = Math.min(size, offsets[recB + 1] ?? size);
          const region = await readRegion(path, byteA, byteB - byteA, read);
          const batchPages: { label: string; text: string }[] = [];
          for (let pg = base; pg < endPage; pg++) {
            const rStart = pg * RECS_PER_STREAM_PAGE + 1;
            const rEnd = Math.min(nText, rStart + RECS_PER_STREAM_PAGE - 1);
            const parts: Uint8Array[] = [];
            let len = 0;
            for (let r = rStart; r <= rEnd; r++) {
              const sl = region.subarray(offsets[r]! - byteA, offsets[r + 1]! - byteA);
              const tr = trimMobiRecordExtra(sl, extraFlags);
              const dec = compression === 2 ? palmdocDecompress(tr) : tr;
              parts.push(dec);
              len += dec.length;
            }
            const buf = new Uint8Array(len);
            let o = 0;
            for (const pt of parts) {
              buf.set(pt, o);
              o += pt.length;
            }
            batchPages.push({
              label: `Trang ${pg + 1}`,
              text: stripHtml(decodeText(buf, encoding)),
            });
          }
          const hits = searchTextPages(batchPages, q);
          for (const h of hits) out.push({ ...h, page: base + h.page });
          onProgress?.(endPage, totalPages);
          await new Promise((r) => setTimeout(r, 0));
        }
        return out;
      },
    };
  }

  // ---- TẦNG 1: Sách tiêu chuẩn (≤ 8MB chữ nén, kể cả sách 400MB nhiều ảnh) ----
  let textRegion: Uint8Array;
  if (textEnd <= probe.length) {
    textRegion = probe.subarray(textStart, textEnd);
  } else {
    textRegion = await readRegion(path, textStart, textSpan, read);
    bytesRead += textSpan;
  }

  const chunks = new Array<Uint8Array>(nText);
  let total = 0;
  for (let i = 1; i <= nText; i++) {
    const a = offsets[i]! - textStart;
    const b = Math.min(textRegion.length, offsets[i + 1]! - textStart);
    const raw = b > a ? trimMobiRecordExtra(textRegion.subarray(a, b), extraFlags) : new Uint8Array(0);
    const dec = compression === 2 ? palmdocDecompress(raw) : raw;
    chunks[i - 1] = dec;
    total += dec.length;
  }
  const all = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    all.set(c, pos);
    pos += c.length;
  }
  const textBytes = all.subarray(0, Math.min(textLength || total, total));
  const html = decodeText(textBytes, encoding);
  if (!html.trim()) throw new Error("MOBI_KF8");

  const body = mobiBodyHtml(html).replace(
    /<img\b[^>]*recindex=["']?(\d+)["']?[^>]*>/gi,
    (_m, n) => `<img data-mobi-rec="${n}" />`,
  );
  const pageHtmls = splitPages(body);
  if (pageHtmls.length === 0) throw new Error("MOBI_KF8");
  const bytesReadAtOpen = bytesRead;

  const loadPage = async (i: number): Promise<ReaderPage> => {
    const pageHtml = pageHtmls[i];
    if (pageHtml === undefined) throw new Error("Trang không tồn tại");
    const content = replaceImagePlaceholders(pageHtml, imageUrl);
    return { content, isImage: false, label: `Trang ${i + 1}` };
  };

  const search = async (
    query: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<SearchResult[]> => {
    const texts = pageHtmls.map((p, i) => ({
      label: `Trang ${i + 1}`,
      text: stripHtml(p),
    }));
    return searchTextPages(texts, query, onProgress);
  };

  return {
    title,
    total: pageHtmls.length,
    chapterTitles: pageHtmls.map((_, i) => `Trang ${i + 1}`),
    loadPage,
    search,
    bytesReadAtOpen,
  };
}
