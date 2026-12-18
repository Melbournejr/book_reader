import type { Bookmark } from "../types";

/**
 * v0.3.26: đánh dấu đúng trang con (hàm thuần, test Node).
 * Trước đây bookmark chỉ lưu chương (page=cur) nên mọi trang con của
 * chương đã đánh dấu đều hiện ruy băng, bấm vào ra đầu chương, và
 * bấm trùng tạo dòng trùng. Nay lưu thêm sub (trang con, chế độ lật)
 * hoặc frac (vị trí cuộn 0..1, chế độ cuộn); dòng cũ sub/frac null
 * coi như đầu chương (sub 0 / frac 0).
 */

export interface BookmarkPos {
  page: number;
  sub: number | null;
  frac: number | null;
}

export function bookmarkSub(b: Bookmark): number {
  return b.sub ?? 0;
}

export function bookmarkFrac(b: Bookmark): number {
  return b.frac ?? 0;
}

/** Bucket vị trí cuộn: chia chương thành 20 mốc để nhận diện trùng/gần. */
export function fracBucket(frac: number): number {
  return Math.round(Math.min(1, Math.max(0, frac)) * 20);
}

/** Khóa nhận diện 1 đánh dấu (gộp trùng cùng sách+chương+trang con/mốc cuộn). */
export function bookmarkKey(bookId: string, pos: BookmarkPos): string {
  const subPart = pos.sub === null ? "-" : String(pos.sub);
  const fracPart = pos.frac === null ? "-" : String(fracBucket(pos.frac));
  return `${bookId}|${pos.page}|${subPart}|${fracPart}`;
}

/**
 * Đánh dấu có đang hiện trên spread lật trang không: đúng chương và
 * trang con của nó nằm trong các trang con đang mở (sub..sub+step-1).
 * Trang con khác trong cùng chương KHÔNG hiện nữa.
 */
export function bookmarkVisiblePaged(
  b: Bookmark,
  chapter: number,
  sub: number,
  step: number,
): boolean {
  if (b.page !== chapter) return false;
  const s = bookmarkSub(b);
  return s >= sub && s < sub + Math.max(1, step);
}

/** Ruy băng cho đúng 1 mặt trang con. */
export function bookmarkOnSub(b: Bookmark, chapter: number, sub: number): boolean {
  return b.page === chapter && bookmarkSub(b) === sub;
}

/** Chế độ cuộn: hiện khi mốc cuộn hiện tại trùng mốc đã đánh dấu. */
export function bookmarkVisibleScroll(
  b: Bookmark,
  chapter: number,
  frac: number,
): boolean {
  return b.page === chapter && fracBucket(bookmarkFrac(b)) === fracBucket(frac);
}

/** Truyện ảnh/PDF: theo trang như cũ (spread 1 hoặc 2 trang). */
export function bookmarkVisiblePage(
  b: Bookmark,
  cur: number,
  twoPage: boolean,
): boolean {
  return b.page === cur || (twoPage && b.page === cur + 1);
}

/** Gộp trùng phía client (giữ dòng cũ nhất) — DB cũng gộp, đây là chốt chặn. */
export function dedupeBookmarks(list: Bookmark[]): Bookmark[] {
  const seen = new Map<string, Bookmark>();
  for (const b of [...list].sort((a, z) => a.created_at - z.created_at || a.id - z.id)) {
    const key = bookmarkKey(b.book_id, {
      page: b.page,
      sub: b.sub ?? null,
      frac: b.frac ?? null,
    });
    if (!seen.has(key)) seen.set(key, b);
  }
  return [...seen.values()].sort(
    (a, z) => a.page - z.page || bookmarkSub(a) - bookmarkSub(z) || a.created_at - z.created_at,
  );
}

/** Nhãn dòng đánh dấu: chương + trang con khi có. */
export function bookmarkLabel(b: Bookmark, isTextBook: boolean): string {
  if (isTextBook && b.sub !== null && b.sub !== undefined) {
    return `Chương ${b.page + 1} · trang con ${b.sub + 1}`;
  }
  if (isTextBook && b.frac !== null && b.frac !== undefined && b.frac > 0) {
    return `Chương ${b.page + 1} · ${Math.round(b.frac * 100)}% chương`;
  }
  return isTextBook ? `Chương ${b.page + 1}` : `Trang ${b.page + 1}`;
}

/**
 * Phím tắt đọc sách không được ăn khi đang mở sheet/menu (v0.3.26:
 * phím B từng tạo đánh dấu ngay cả khi bảng đánh dấu đang mở).
 * Escape vẫn xử lý riêng để đóng sheet.
 */
export function shortcutBlocked(sheetOpen: boolean, key: string): boolean {
  if (!sheetOpen) return false;
  return key !== "Escape";
}
