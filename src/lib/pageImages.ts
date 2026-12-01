import { stripHtml } from "./search";
import { isComicFormat } from "./spread";

export interface PageLike {
  content: string;
  isImage: boolean;
}

const IMG_SRC_RE = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
const SVG_HREF_RE = /<image\b[^>]*?\b(?:xlink:)?href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

/**
 * Trích tất cả URL ảnh trên 1 trang để pre-decode vào WarmImageCache:
 * - Trang ảnh thuần (`isImage: true`, CBZ/CBR/PDF): trả `[page.content]`.
 * - Trang HTML (MOBI/EPUB): trích `<img src="...">` và SVG `<image href="...">`
 *   (tối đa `maxPerPage` ảnh để tránh trang nhiều icon nhỏ chiếm hết cache).
 */
export function extractPageImageUrls(
  page: PageLike | null | undefined,
  maxPerPage = 6,
): string[] {
  if (!page || !page.content) return [];
  if (page.isImage) return [page.content];
  if (
    page.content.indexOf("<img") < 0 &&
    page.content.indexOf("<IMG") < 0 &&
    page.content.indexOf("<image") < 0 &&
    page.content.indexOf("<IMAGE") < 0
  ) {
    return [];
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  const scan = (re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(page.content)) !== null) {
      const u = (m[1] ?? m[2] ?? "").trim();
      if (!u || seen.has(u)) continue;
      seen.add(u);
      urls.push(u);
      if (urls.length >= maxPerPage) break;
    }
  };
  scan(IMG_SRC_RE);
  if (urls.length < maxPerPage) scan(SVG_HREF_RE);
  return urls;
}

/**
 * Trang HTML (MOBI/EPUB) có phải là trang ảnh toàn trang kiểu manga/truyện tranh
 * không: có 1–2 ảnh và hầu như không có chữ văn xuôi (≤ 24 ký tự hiển thị).
 */
export function isFullPageImageHtml(html: string): boolean {
  if (!html) return false;
  const urls = extractPageImageUrls({ isImage: false, content: html }, 3);
  if (urls.length === 0 || urls.length > 2) return false;
  const visibleText = stripHtml(html).replace(/\s+/g, " ").trim();
  return visibleText.length <= 24;
}

/**
 * Nếu trang chỉ là 1 ảnh toàn trang (CBZ/CBR/PDF hoặc trang MOBI/EPUB
 * manga chứa đúng 1 ảnh `<img>`/`<image>` và ≤ 24 ký tự hiển thị), trả về
 * URL ảnh để Reader vẽ thẳng bằng `<img className="page-img">` giống hệt
 * CBZ — bỏ hoàn toàn thẻ bọc/inline style/flex co ảnh từ HTML MOBI/EPUB.
 */
export function extractFullPageImageUrl(
  page: PageLike | null | undefined,
): string | null {
  if (!page || !page.content) return null;
  if (page.isImage) return page.content;
  if (!isFullPageImageHtml(page.content)) return null;
  const urls = extractPageImageUrls(page, 2);
  return urls.length === 1 ? urls[0]! : null;
}

/**
 * Cuốn sách có phải truyện tranh hoặc MOBI/EPUB dạng ảnh toàn trang (manga)
 * hay không — dùng để hiện bộ chọn chiều đọc [Trái → Phải] / [Phải → Trái · Manga Nhật]
 * và hỏi chiều đọc lần đầu mở.
 *
 * Phân biệt rõ tiểu thuyết có 1 trang bìa ảnh + các chương chữ:
 * - 1 trang đã nạp: trang đó phải là ảnh toàn trang.
 * - 2 trang đã nạp: cả 2 trang phải là ảnh toàn trang (tránh nhận nhầm bìa + chương 1).
 * - ≥ 3 trang đã nạp: ít nhất 60% số trang mẫu là ảnh toàn trang.
 */
export function isImageBookPages(
  format: string,
  pages: (PageLike | null | undefined)[],
): boolean {
  if (isComicFormat(format)) return true;
  const f = format.toLowerCase();
  if (f !== "mobi" && f !== "epub") return false;
  const loaded = pages.filter((p): p is PageLike => Boolean(p));
  if (loaded.length === 0) return false;
  let imgCount = 0;
  for (const p of loaded) {
    if (p.isImage || isFullPageImageHtml(p.content)) imgCount++;
  }
  if (loaded.length === 1) return imgCount === 1;
  if (loaded.length === 2) return imgCount === 2;
  return imgCount / loaded.length >= 0.6;
}

/** Có cần hỏi chiều đọc lần đầu mở cuốn sách này không. */
export function shouldAskReadingDirection(
  format: string,
  pages: (PageLike | null | undefined)[],
  savedRtl: boolean | undefined,
): boolean {
  if (savedRtl !== undefined) return false;
  return isImageBookPages(format, pages);
}
