import type { ReaderPage } from "../components/Reader";
import { pageUrl } from "./pageUrl";

/**
 * Đọc MOBI/AZW3 (không DRM) bằng parser PalmDB/MOBI viết tay, chạy thuần
 * trong WebView, không cần Node hay Rust:
 * - PalmDB header -> danh sách record
 * - Record 0: PalmDOC header (compression, encryption) + MOBI header
 *   (encoding, tên sách, first image index, EXTH)
 * - Text records 1..N: giải nén PalmDOC LZ77 (hoặc không nén), nối lại
 *   thành HTML, tách thành từng "trang" như chương EPUB.
 * - Ảnh nhúng: <img recindex="N"> -> data URL từ record N.
 *
 * Lỗi ném ra dùng mã để App.tsx dịch thành câu báo rõ cho người đọc:
 * MOBI_DRM (có DRM), MOBI_HUFF (nén Huff/CDIC chưa hỗ trợ),
 * MOBI_KF8 (AZW3 chỉ có phần KF8, không có phần Mobi7),
 * MOBI_KHONG_HOP_LE (không phải file MOBI/AZW3).
 */

// ---------------------------------------------------------------- PalmDOC
/**
 * Giải nén PalmDOC LZ77 (compression type 2), theo spec đã kiểm chứng
 * (fileformats.org/MobileRead Wiki, có ví dụ mẫu):
 * - 0x00: literal 0
 * - 0x01-0x08: literal run — copy n byte tiếp theo nguyên văn
 * - 0x09-0x7F: literal
 * - 0x80-0xBF + 1 byte: back-reference, 16 bit big-endian:
 *   distance = (v >> 3) & 0x7FF (1-2047), length = (v & 7) + 3 (3-10),
 *   copy từng byte (cho phép chồng lấn)
 * - 0xC0-0xFF: space + (byte XOR 0x80)
 */
export function palmdocDecompress(data: Uint8Array): Uint8Array {
  // v0.3.9+: bộ đệm Uint8Array tăng trưởng, cấp sẵn tối thiểu 4112 byte
  // (chuẩn PalmDOC mỗi text record giải nén tối đa 4096 byte nên 99.9%
  // record không phải cấp phát lại lần nào).
  let out = new Uint8Array(Math.max(4112, data.length * 3));
  let len = 0;
  const grow = (need: number) => {
    if (len + need <= out.length) return;
    let cap = out.length * 2;
    while (len + need > cap) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, len));
    out = next;
  };
  let i = 0;
  while (i < data.length) {
    const b = data[i++];
    if (b === 0x00) {
      grow(1);
      out[len++] = 0;
    } else if (b >= 0x01 && b <= 0x08) {
      const n = Math.min(b, data.length - i);
      grow(n);
      out.set(data.subarray(i, i + n), len);
      len += n;
      i += n;
    } else if (b <= 0x7f) {
      grow(1);
      out[len++] = b;
    } else if (b <= 0xbf) {
      if (i >= data.length) break;
      const v = (b << 8) | data[i++];
      const dist = (v >> 3) & 0x7ff;
      const n = (v & 0x7) + 3;
      const start = len - dist;
      if (dist === 0 || start < 0) {
        grow(n);
        for (let k = 0; k < n; k++) out[len++] = 0;
      } else if (dist >= n) {
        grow(n);
        out.set(out.subarray(start, start + n), len);
        len += n;
      } else {
        grow(n);
        for (let k = 0; k < n; k++) out[len++] = out[start + k]!;
      }
    } else {
      grow(2);
      out[len++] = 0x20;
      out[len++] = b ^ 0x80;
    }
  }
  return out.subarray(0, len);
}

/** Cắt bỏ các byte trailing metadata ở cuối mỗi text record theo
 *  `extraRecordDataFlags` (offset 0xF2 trong Record 0 của MOBI v6+).
 *  Không cắt thì vài byte cuối mỗi record 4KB giải nén ra ký tự rác
 *  hoặc làm vỡ ký tự tiếng Việt UTF-8 nằm vắt qua ranh giới record. */
export function trimMobiRecordExtra(raw: Uint8Array, extraFlags: number): Uint8Array {
  if (!extraFlags || raw.length === 0) return raw;
  let end = raw.length;
  for (let bit = 15; bit >= 1; bit--) {
    if ((extraFlags & (1 << bit)) === 0) continue;
    let size = 0;
    let shift = 0;
    let p = end;
    while (p > 0 && shift < 28) {
      const b = raw[--p]!;
      size |= (b & 0x7f) << shift;
      shift += 7;
      if (b & 0x80) break;
    }
    if (size > 0 && size <= end) end -= size;
  }
  if (extraFlags & 1) {
    if (end > 0) {
      const pad = (raw[end - 1]! & 0x03) + 1;
      if (pad <= end) end -= pad;
    }
  }
  return end === raw.length ? raw : raw.subarray(0, end);
}

// ---------------------------------------------------------------- helpers
function ascii(data: Uint8Array, off: number, len: number): string {
  let s = "";
  for (let i = off; i < off + len && i < data.length; i++) s += String.fromCharCode(data[i]);
  return s;
}

/** Giải mã text MOBI theo encoding (1252 hoặc utf-8). Export để loader
 *  lười dùng chung. */
export function decodeText(bytes: Uint8Array, encoding: number): string {
  try {
    return new TextDecoder(encoding === 1252 ? "windows-1252" : "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Lấy phần body từ HTML đầy đủ của MOBI: bỏ script/style/head/guide,
 *  đổi pagebreak thành ranh giới trang (ký tự pagebreak \u0001). File
 *  không có thẻ HTML thì coi là văn bản thuần, chia đoạn thành <p>.
 *  Dùng chung cho parseMobi (đọc cả file) và loader lười (chỉ đọc text
 *  records) — hai đường phải xử lý chữ giống hệt nhau, chỉ khác cách
 *  lấy ảnh. */
export function mobiBodyHtml(html: string): string {
  let body = html;
  // Quét phần đầu tìm <body ...> không nhân bản chuỗi hàng chục MB bằng toLowerCase().
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  if (bodyOpen) {
    const start = bodyOpen.index + bodyOpen[0].length;
    const tailFrom = Math.max(start, html.length - 16384);
    let endIdx = -1;
    const closeRe = /<\/body\s*>/gi;
    closeRe.lastIndex = tailFrom;
    let m: RegExpExecArray | null;
    while ((m = closeRe.exec(html)) !== null) endIdx = m.index;
    if (endIdx < 0 && tailFrom > start) {
      closeRe.lastIndex = start;
      while ((m = closeRe.exec(html)) !== null) endIdx = m.index;
    }
    body = endIdx > start ? html.slice(start, endIdx) : html.slice(start);
  }
  body = body.replace(/<(script|style|head|guide)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  if (body.indexOf("pagebreak") >= 0 || body.indexOf("PAGEBREAK") >= 0) {
    body = body
      .replace(/<mbp:pagebreak\b[^>]*>(?:<\/mbp:pagebreak>)?/gi, "\u0001")
      .replace(/<\/mbp:pagebreak>/gi, "");
  }

  // File không có thẻ HTML: coi là văn bản thuần, chia đoạn.
  // Dùng /<[a-z][^>]*>/i (tuyến tính) thay cho /<[a-z][\s\S]*>/i (backtracking O(n²) trên file lớn).
  if (!/<[a-z][^>]*>/i.test(body)) {
    body = body
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
      .join("");
  }
  return body;
}

/** Tìm điểm cắt trang an toàn O(1) trong cửa sổ [pos, limit], ưu tiên </p>,
 *  rồi </div> / <br> / xuống dòng, và không bao giờ cắt đôi thẻ <...>. */
function findSafePageCut(part: string, pos: number, maxChars: number): number {
  const limit = Math.min(part.length, pos + maxChars);
  if (limit >= part.length) return part.length;

  // Cắt cửa sổ nhỏ dài tối đa `maxChars` (~6000 ký tự) trước khi gọi lastIndexOf!
  // Gọi part.lastIndexOf(..., limit) trực tiếp trên chuỗi 3–20MB sẽ quét ngược
  // về tận đầu chuỗi mỗi trang nếu sách dùng <div> thay vì <p> (O(n²)).
  const win = part.slice(pos, limit);

  // 1. Ưu tiên cắt ngay sau thẻ đóng </p> hoặc </P> cuối cùng trong cửa sổ.
  const pIdx = Math.max(win.lastIndexOf("</p>"), win.lastIndexOf("</P>"));
  if (pIdx >= 0) return pos + pIdx + 4;

  // 2. Fallback cho sách dùng </div> hoặc xuống dòng thay vì <p>:
  const half = maxChars >> 1;
  const divIdx = Math.max(win.lastIndexOf("</div>"), win.lastIndexOf("</DIV>"));
  if (divIdx >= half) return pos + divIdx + 6;

  const nlIdx = win.lastIndexOf("\n");
  if (nlIdx > half) return pos + nlIdx + 1;

  // 3. Cắt cứng ở limit nhưng tránh cắt giữa thẻ HTML `<...>`.
  const lastOpen = win.lastIndexOf("<");
  const lastClose = win.lastIndexOf(">");
  if (lastOpen > lastClose && lastOpen > 0) {
    return pos + lastOpen;
  }
  return limit;
}

/** Tách 1 đoạn HTML dài thành các trang ~6000 ký tự, chạy O(n) theo con trỏ
 *  (không còn vòng while cur.slice(maxChars) tốn O(n²) trên sách 20–40MB). */
export function splitPages(html: string, maxChars = 6000): string[] {
  const parts = html.split("\u0001");
  const pages: string[] = [];
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]!;
    if (part.trim() === "") continue;
    if (part.length <= maxChars) {
      pages.push(part);
      continue;
    }
    let pos = 0;
    while (pos < part.length) {
      if (part.length - pos <= maxChars) {
        const tail = part.slice(pos);
        if (tail.trim() !== "") pages.push(tail);
        break;
      }
      let cut = findSafePageCut(part, pos, maxChars);
      if (cut <= pos) cut = Math.min(part.length, pos + maxChars);
      const chunk = part.slice(pos, cut);
      if (chunk.trim() !== "") pages.push(chunk);
      pos = cut;
    }
  }
  return pages;
}

// ---------------------------------------------------------------- parser
export interface MobiBook {
  title: string;
  pages: ReaderPage[];
}

/** Thông tin header MOBI (record 0) — đủ để mở sách lười mà không cần
 *  đọc cả file. Lỗi ném ra dùng mã như parseMobi (MOBI_DRM /
 *  MOBI_HUFF / MOBI_KHONG_HOP_LE). */
export interface MobiHeader {
  title: string;
  /** 1 = không nén, 2 = PalmDOC LZ77. */
  compression: number;
  /** 1252 (windows-1252) hoặc 65001 (utf-8). */
  encoding: number;
  /** Tổng số byte text (đã giải nén) theo PalmDOC header. */
  textLength: number;
  /** Số text record (record 1..textRecCount). */
  textRecCount: number;
  /** Chỉ số PDB record đầu tiên chứa ảnh (offset 108 trong Record 0; 0 nếu không ghi). */
  firstImageIndex: number;
  /** Offset ảnh bìa tương đối từ `firstImageIndex` (EXTH 201 CoverOffset / 202 ThumbOffset; -1 nếu không có). */
  coverOffset: number;
  /** Cờ trailing bytes cuối mỗi text record (offset 242 trong Record 0). */
  extraFlags: number;
}

/** Đọc bảng record offsets từ đầu file PalmDB: 78 byte header + 8 byte
 *  mỗi record. Trả về mảng offsets dài nRec + 1 (phần tử cuối = kích
 *  thước file, làm mốc cuối cho record cuối). Chỉ cần đọc
 *  78 + 8*nRec byte đầu file — với MOBI 400MB (~100k record) cũng chỉ
 *  ~800KB. */
export function readRecordOffsets(head: Uint8Array, fileSize: number): number[] {
  if (head.length < 78) throw new Error("MOBI_KHONG_HOP_LE");
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const u16 = (o: number) => dv.getUint16(o, false);
  const u32 = (o: number) => dv.getUint32(o, false);
  if (ascii(head, 60, 4) !== "BOOK" || ascii(head, 64, 4) !== "MOBI") {
    throw new Error("MOBI_KHONG_HOP_LE");
  }
  const nRec = u16(76);
  if (nRec < 1) throw new Error("MOBI_KHONG_HOP_LE");
  if (head.length < 78 + nRec * 8) throw new Error("MOBI_KHONG_HOP_LE");
  const offsets = new Array<number>(nRec + 1);
  for (let r = 0; r < nRec; r++) offsets[r] = u32(78 + r * 8);
  offsets[nRec] = fileSize;
  return offsets;
}

/** Ánh xạ `recindex` trong `<img recindex="N">` sang chỉ số PDB record thật:
 *  - MOBI chuẩn có `firstImageIndex > 0` (offset 108): ảnh 1 nằm ở `firstImageIndex`,
 *    ảnh N nằm ở `firstImageIndex + (N - 1)`.
 *  - Fixture tổng hợp cũ để `firstImageIndex = 0`: `recindex` trỏ thẳng PDB record. */
export function resolveMobiImageRecord(
  recIndex: number,
  firstImageIndex: number,
  nRec: number,
): number {
  if (
    firstImageIndex > 0 &&
    firstImageIndex < 0xffffffff &&
    firstImageIndex < nRec &&
    recIndex >= 1
  ) {
    const mapped = firstImageIndex + recIndex - 1;
    if (mapped < nRec) return mapped;
  }
  return recIndex;
}

/** Thông tin ảnh bìa tối thiểu từ Record 0 (dùng cho kệ sách — vẫn đọc được
 *  cover JPEG không nén ngay cả khi text dùng nén HUFF/CDIC; chỉ chặn DRM). */
export interface MobiCoverInfo {
  firstImageIndex: number;
  coverOffset: number;
  thumbOffset: number;
}

export function parseMobiCoverHeader(r0: Uint8Array): MobiCoverInfo | null {
  if (r0.length < 24) return null;
  const r0v = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const r0u16 = (o: number) => (o + 2 <= r0.byteLength ? r0v.getUint16(o, false) : 0);
  const r0u32 = (o: number) => (o + 4 <= r0.byteLength ? r0v.getUint32(o, false) : 0);
  const encryption = r0u16(12) !== 0 ? r0u16(12) : r0u16(14);
  if (encryption !== 0) return null;
  if (ascii(r0, 16, 4) !== "MOBI") return null;
  const headerLen = r0u32(20);
  const firstImageIndex = r0u32(108);
  const exthFlags = r0u32(128);
  let coverOffset = -1;
  let thumbOffset = -1;
  if (exthFlags & 0x40) {
    try {
      const exthStart = 16 + headerLen;
      if (ascii(r0, exthStart, 4) === "EXTH") {
        const exthLen = r0u32(exthStart + 4);
        const count = r0u32(exthStart + 8);
        let p = exthStart + 12;
        const end = Math.min(r0.length, exthStart + exthLen);
        for (let k = 0; k < count && p + 8 <= end; k++) {
          const type = r0u32(p);
          const len = r0u32(p + 4);
          if (len < 8 || p + len > end) break;
          if (type === 201 && len >= 12) {
            const v = r0u32(p + 8);
            if (v !== 0xffffffff) coverOffset = v;
          } else if (type === 202 && len >= 12) {
            const v = r0u32(p + 8);
            if (v !== 0xffffffff) thumbOffset = v;
          }
          p += len;
        }
      }
    } catch {
      // EXTH lỗi thì dùng firstImageIndex.
    }
  }
  return { firstImageIndex, coverOffset, thumbOffset };
}

/** Danh sách ứng viên chỉ số PDB record chứa ảnh bìa theo thứ tự ưu tiên:
 *  EXTH 201 (CoverOffset) -> EXTH 202 (ThumbOffset) -> 6 record đầu từ firstImageIndex. */
export function mobiCoverCandidates(info: MobiCoverInfo, nRec: number): number[] {
  const first = info.firstImageIndex;
  if (first <= 0 || first >= 0xffffffff || first >= nRec) return [];
  const out: number[] = [];
  const push = (idx: number) => {
    if (idx > 0 && idx < nRec && !out.includes(idx)) out.push(idx);
  };
  if (info.coverOffset >= 0) push(first + info.coverOffset);
  if (info.thumbOffset >= 0) push(first + info.thumbOffset);
  for (let d = 0; d < 6; d++) push(first + d);
  return out;
}

/** Tìm chỉ số PDB record của ảnh bìa MOBI (ưu tiên EXTH CoverOffset/ThumbOffset,
 *  rồi tới ảnh đầu tiên `firstImageIndex`). Trả null nếu sách không có ảnh. */
export function resolveMobiCoverRecord(header: MobiHeader, nRec: number): number | null {
  const first = header.firstImageIndex;
  if (first <= 0 || first >= 0xffffffff || first >= nRec) return null;
  if (header.coverOffset >= 0) {
    const idx = first + header.coverOffset;
    if (idx < nRec) return idx;
  }
  return first;
}

/** Đọc header MOBI từ record 0 (đã lấy riêng bằng read_range). Dùng
 *  chung cho parseMobi (đọc cả file) và loader lười (chỉ đọc đầu file). */
export function parseMobiHeader(r0: Uint8Array, fallbackTitle: string): MobiHeader {
  if (r0.length < 20) throw new Error("MOBI_KHONG_HOP_LE");
  const r0v = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const r0u16 = (o: number) => (o + 2 <= r0.byteLength ? r0v.getUint16(o, false) : 0);
  const r0u32 = (o: number) => (o + 4 <= r0.byteLength ? r0v.getUint32(o, false) : 0);

  const compression = r0u16(0);
  // Spec PalmDOC (16 byte đầu Record 0):
  //   0..2: compression, 2..4: unused(0), 4..8: textLength,
  //   8..10: textRecCount, 10..12: recordSize (4096), 12..14: encryptionType.
  // Tương thích ngược cả fixture test cũ (từng ghi lệch ở offset 6, 10, 14):
  // file MOBI thật luôn có recordSize == 4096 ở offset 10 (hoặc bytes 4..6 != 0).
  const isLegacyFixture =
    r0u16(10) !== 4096 && r0u16(4) === 0 && r0u32(6) > 0 && r0u16(10) > 0;
  const textLength = isLegacyFixture ? r0u32(6) : r0u32(4);
  const textRecCount = isLegacyFixture ? r0u16(10) : r0u16(8);
  const encryption = r0u16(12) !== 0 ? r0u16(12) : r0u16(14);

  if (encryption !== 0) throw new Error("MOBI_DRM");
  if (compression !== 1 && compression !== 2) throw new Error("MOBI_HUFF");
  if (ascii(r0, 16, 4) !== "MOBI") throw new Error("MOBI_KHONG_HOP_LE");

  const headerLen = r0u32(20);
  const encoding = r0u32(28) || 65001;
  const fullNameOff = r0u32(84);
  const fullNameLen = r0u32(88);
  const firstImageIndex = r0u32(108);
  const exthFlags = r0u32(128);
  const extraFlags =
    !isLegacyFixture && headerLen >= 0xe4 && r0.byteLength >= 244 ? r0u16(242) : 0;

  let title = fallbackTitle;
  if (fullNameLen > 0 && fullNameLen < 4096) {
    // Theo spec, fullNameOff tính từ đầu Record 0; tương thích cả fixture tính từ +16.
    const offDirect =
      fullNameOff >= 16 + headerLen && fullNameOff + fullNameLen <= r0.length
        ? fullNameOff
        : 16 + fullNameOff + fullNameLen <= r0.length
          ? 16 + fullNameOff
          : -1;
    if (offDirect >= 0) {
      const t = decodeText(r0.subarray(offDirect, offDirect + fullNameLen), encoding);
      if (t.trim()) title = t.trim();
    }
  }
  // EXTH (nếu có): record type 503 = tiêu đề đầy đủ, 201 = CoverOffset, 202 = ThumbOffset.
  let coverOffset = -1;
  let thumbOffset = -1;
  if (exthFlags & 0x40) {
    try {
      const exthStart = 16 + headerLen;
      if (ascii(r0, exthStart, 4) === "EXTH") {
        const exthLen = r0u32(exthStart + 4);
        const count = r0u32(exthStart + 8);
        let p = exthStart + 12;
        const end = Math.min(r0.length, exthStart + exthLen);
        for (let k = 0; k < count && p + 8 <= end; k++) {
          const type = r0u32(p);
          const len = r0u32(p + 4);
          if (len < 8 || p + len > end) break;
          if (type === 503) {
            const t = decodeText(r0.subarray(p + 8, p + len), encoding);
            if (t.trim()) title = t.trim();
          } else if (type === 201 && len >= 12) {
            const v = r0u32(p + 8);
            if (v !== 0xffffffff) coverOffset = v;
          } else if (type === 202 && len >= 12) {
            const v = r0u32(p + 8);
            if (v !== 0xffffffff) thumbOffset = v;
          }
          p += len;
        }
      }
    } catch {
      // EXTH lỗi thì kệ, vẫn dùng tiêu đề đã có.
    }
  }
  return {
    title,
    compression,
    encoding,
    textLength,
    textRecCount,
    firstImageIndex,
    coverOffset: coverOffset >= 0 ? coverOffset : thumbOffset,
    extraFlags,
  };
}

export function parseMobi(
  data: Uint8Array,
  fallbackTitle: string,
  path = fallbackTitle,
): MobiBook {
  if (data.length < 78) throw new Error("MOBI_KHONG_HOP_LE");
  const offsets = readRecordOffsets(data, data.length);
  const nRec = offsets.length - 1;
  const rec = (i: number): Uint8Array => {
    if (i < 0 || i >= nRec) return new Uint8Array(0);
    const a = offsets[i]!;
    const b = offsets[i + 1]!;
    if (b <= a || a >= data.length) return new Uint8Array(0);
    return data.subarray(a, Math.min(b, data.length));
  };

  const r0 = rec(0);
  const {
    title,
    compression,
    encoding,
    textLength,
    textRecCount,
    firstImageIndex,
    extraFlags,
  } = parseMobiHeader(r0, fallbackTitle);

  // Nối text records 1..textRecCount (giới hạn theo số record thật có).
  const nText = Math.min(textRecCount, nRec - 1);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let i = 1; i <= nText; i++) {
    const raw = trimMobiRecordExtra(rec(i), extraFlags);
    const dec = compression === 2 ? palmdocDecompress(raw) : raw;
    chunks.push(dec);
    total += dec.length;
  }
  const all = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    all.set(c, pos);
    pos += c.length;
  }
  const textBytes = all.subarray(0, Math.min(textLength || total, total));
  const html = decodeText(textBytes, encoding);
  if (!html.trim()) throw new Error("MOBI_KF8");

  // Ảnh nhúng: <img recindex="N"> -> URL nhị phân qua custom protocol mio-page://mobi/<path>/<offset>-<length>
  // (trên Windows WebView2 ánh xạ thành http://mio-page.localhost/mobi/...), không dùng chuỗi base64.
  const imageUrl = (recIdx: number): string | null => {
    const pdbIdx = resolveMobiImageRecord(recIdx, firstImageIndex, nRec);
    if (pdbIdx < 0 || pdbIdx >= nRec) return null;
    const a = offsets[pdbIdx]!;
    const b = Math.min(offsets[pdbIdx + 1]!, data.length);
    if (b <= a || a >= data.length) return null;
    return pageUrl("mobi", path, `${a}-${b - a}`);
  };

  const body = mobiBodyHtml(html).replace(
    /<img\b[^>]*recindex=["']?(\d+)["']?[^>]*>/gi,
    (_m, n) => {
      const url = imageUrl(parseInt(n, 10));
      return url ? `<img src="${url}" />` : "";
    },
  );

  const pageHtmls = splitPages(body);
  if (pageHtmls.length === 0) throw new Error("MOBI_KF8");
  return {
    title,
    pages: pageHtmls.map((content, i) => ({
      content,
      isImage: false,
      label: `Trang ${i + 1}`,
    })),
  };
}
