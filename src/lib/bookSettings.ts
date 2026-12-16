import type { BookMeta, ReaderSettings } from "../types";
import { normBookPath } from "./shelfState";

/**
 * v0.3.20: cài đặt riêng từng cuốn (chiều đọc, zoom, 2-trang...) khóa theo
 * đường dẫn CHUẨN HÓA, không theo id lịch sử. Trước đây settings nằm trong
 * cột history.settings khóa theo id = sha256(chuỗi path nguyên văn): mở cùng
 * một cuốn từ kệ/thư mục/lịch sử mà chuỗi path lệch dấu gạch/hoa-thường là
 * thành "cuốn khác", mất cài đặt, hộp hỏi chiều đọc hiện lại mỗi lần. Lưu
 * cũng là UPDATE vào dòng lịch sử có sẵn — dòng chưa kịp tạo là lưu hụt.
 * Nay: bảng book_settings riêng, khóa = normBookPath, lưu upsert.
 */

export interface StoredSettingsEntry {
  /** Khóa đã chuẩn hóa (book_settings) hoặc đường dẫn gốc (legacy history). */
  key: string;
  settings: string;
}

/** Khóa cài đặt của 1 file local: đường dẫn chuẩn hóa. */
export function settingsKeyForMeta(meta: BookMeta): string {
  return normBookPath(meta.path);
}

export function parseReaderSettings(
  raw: string | null | undefined,
): ReaderSettings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ReaderSettings;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Thư mục chứa file theo khóa chuẩn hóa ("" nếu không có thư mục). */
export function settingsDirOf(key: string): string {
  const i = key.lastIndexOf("/");
  return i > 0 ? key.slice(0, i) : "";
}

/**
 * Chiều đọc kế thừa từ cuốn CÙNG THƯ MỤC đã chọn trước (vol01 -> vol02):
 * tìm entry khác file, cùng thư mục, có rtl đã lưu.
 */
export function siblingRtl(
  entries: StoredSettingsEntry[],
  key: string,
): boolean | undefined {
  const dir = settingsDirOf(key);
  if (!dir) return undefined;
  for (const e of entries) {
    const k = normBookPath(e.key);
    if (!k || k === key || settingsDirOf(k) !== dir) continue;
    const s = parseReaderSettings(e.settings);
    if (s && s.rtl !== undefined) return s.rtl;
  }
  return undefined;
}

export type RtlSource = "saved" | "metadata" | "sibling" | "ask";

/**
 * Giải quyết cài đặt khi mở sách. Ưu tiên: lựa chọn đã lưu của chính cuốn
 * (bảng mới, rồi legacy history.settings khớp đường dẫn) > cờ metadata
 * trong file (EPUB page-progression-direction / CBZ ComicInfo Manga) >
 * kế thừa cuốn cùng thư mục > chưa biết (hỏi đúng 1 lần rồi lưu).
 * Trả settings không có rtl khi phải hỏi.
 */
export function resolveBookSettings(opts: {
  key: string;
  stored: StoredSettingsEntry[]; // book_settings (key đã chuẩn hóa)
  legacy: StoredSettingsEntry[]; // history.settings cũ (key = path gốc)
  metadataRtl: boolean | null;
}): { settings: ReaderSettings | null; rtlSource: RtlSource } {
  const exact = opts.stored.find((e) => normBookPath(e.key) === opts.key);
  const legacyHit = opts.legacy.find(
    (e) => normBookPath(e.key) === opts.key,
  );
  const base =
    parseReaderSettings(exact?.settings) ??
    parseReaderSettings(legacyHit?.settings);
  if (base && base.rtl !== undefined) {
    return { settings: base, rtlSource: "saved" };
  }
  if (opts.metadataRtl !== null) {
    return {
      settings: { ...(base ?? {}), rtl: opts.metadataRtl },
      rtlSource: "metadata",
    };
  }
  const sib =
    siblingRtl(opts.stored, opts.key) ?? siblingRtl(opts.legacy, opts.key);
  if (sib !== undefined) {
    return {
      settings: { ...(base ?? {}), rtl: sib },
      rtlSource: "sibling",
    };
  }
  return { settings: base, rtlSource: "ask" };
}

/**
 * Chốt an toàn tiến độ (v0.3.20): mở sách ở trang 0 KHÔNG được ghi đè tiến
 * độ đang đọc dở. Chỉ lật trang/đóng sách mới lưu. Sách đã đọc xong mở lại
 * từ đầu thì lưu bình thường (đọc lại).
 */
export function shouldSaveProgressOnOpen(
  startPage: number,
  existing: { current_page: number; status: string } | undefined,
): boolean {
  if (startPage > 0) return true;
  if (!existing) return true;
  if (existing.status === "done") return true;
  return existing.current_page <= 0;
}
