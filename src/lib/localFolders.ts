import type { BookMeta } from "../types";
import { normBookPath } from "./shelfState";

/**
 * v0.3.21: nhiều thư mục gốc trên máy thay vì 1. Trước đây chọn thư mục
 * mới là thay gốc cũ, sách thư mục cũ biến khỏi kệ. Nay danh sách gốc lưu
 * ở localStorage "mio-local-folders" (JSON), gốc cũ "mio-local-folder"
 * tự thành gốc đầu tiên khi nâng cấp.
 */

/** Đọc danh sách gốc đã lưu; chưa có thì lấy gốc đơn cũ làm gốc đầu tiên. */
export function parseStoredFolders(
  rawJson: string | null,
  legacySingle: string | null,
): string[] {
  if (rawJson) {
    try {
      const arr = JSON.parse(rawJson) as unknown;
      if (Array.isArray(arr)) {
        const list = arr.filter(
          (x): x is string => typeof x === "string" && x.trim() !== "",
        );
        return dedupeFolders(list);
      }
    } catch {
      // JSON hỏng thì rơi xuống gốc cũ bên dưới.
    }
  }
  return legacySingle && legacySingle.trim() !== "" ? [legacySingle] : [];
}

/** Bỏ gốc trùng nhau theo đường dẫn chuẩn hóa, giữ thứ tự thêm vào. */
export function dedupeFolders(folders: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of folders) {
    const k = normBookPath(f);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

/** Thêm 1 gốc; đã có (kể cả lệch dấu gạch/hoa-thường) thì giữ nguyên list. */
export function addFolder(folders: string[], folder: string): string[] {
  return dedupeFolders([...folders, folder]);
}

/** Bỏ 1 gốc khỏi danh sách (chỉ bỏ khỏi app, không đụng file/lịch sử). */
export function removeFolder(folders: string[], folder: string): string[] {
  const k = normBookPath(folder);
  return folders.filter((f) => normBookPath(f) !== k);
}

/**
 * Gộp sách quét từ nhiều gốc: trùng cuốn (gốc lồng nhau, cùng file quét 2
 * lần) chỉ giữ 1, khớp theo id rồi đường dẫn chuẩn hóa. Sắp theo tên.
 */
export function mergeLocalBooks(lists: BookMeta[][]): BookMeta[] {
  const seen = new Set<string>();
  const out: BookMeta[] = [];
  for (const list of lists) {
    for (const b of list) {
      const key = normBookPath(b.path) || b.id;
      if (seen.has(key) || seen.has(b.id)) continue;
      seen.add(key);
      seen.add(b.id);
      out.push(b);
    }
  }
  out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return out;
}
