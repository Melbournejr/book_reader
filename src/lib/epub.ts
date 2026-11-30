import { pageUrl } from "./pageUrl";

/**
 * Chuẩn hóa đường dẫn tương đối bên trong ZIP của EPUB:
 * ví dụ chapter ở `"OEBPS/Text/chap1.xhtml"` + ảnh `"../Images/pic 1.jpg"`
 * -> `"OEBPS/Images/pic 1.jpg"`.
 */
export function resolveEpubHref(chapterHref: string, rawRef: string): string | null {
  const trimmed = rawRef.trim();
  if (
    !trimmed ||
    /^(data:|blob:|https?:|mailto:|#|javascript:|mio-page:)/i.test(trimmed)
  ) {
    return null;
  }
  const withoutHash = trimmed.split("#")[0]!.split("?")[0]!;
  if (!withoutHash) return null;

  let decoded = withoutHash;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    // Giữ nguyên nếu tên file chứa dấu % không phải percent-encoding.
  }

  const baseDir = chapterHref.includes("/")
    ? chapterHref.slice(0, chapterHref.lastIndexOf("/"))
    : "";
  const combined = withoutHash.startsWith("/")
    ? decoded.slice(1)
    : baseDir
      ? `${baseDir}/${decoded}`
      : decoded;

  const stack: string[] = [];
  for (const part of combined.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Làm sạch HTML chương EPUB trước khi đưa vào `.epub-page`:
 * - Chỉ lấy phần trong `<body>...</body>`, bỏ `<script>`/`<style>`/`<head>`
 *   để CSS của sách không rò rỉ ra ngoài phá giao diện app hoặc nền đêm.
 * - Viết lại `<img src="...">` và `<image href/xlink:href="...">` tương đối
 *   sang URL protocol `mio-page` để ảnh minh họa/bìa trong EPUB hiển thị thật.
 */
export function prepareEpubChapterHtml(
  rawHtml: string,
  epubPath: string,
  chapterHref: string,
): string {
  let body = rawHtml;
  const bodyOpen = /<body\b[^>]*>/i.exec(rawHtml);
  if (bodyOpen) {
    const start = bodyOpen.index + bodyOpen[0].length;
    const closeMatch = /<\/body\s*>/i.exec(rawHtml.slice(start));
    body = closeMatch ? rawHtml.slice(start, start + closeMatch.index) : rawHtml.slice(start);
  }

  body = body
    .replace(/<(script|style|head|link|meta|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(link|meta|base)\b[^>]*\/?>/gi, "");

  // Viết lại <img ... src="...">
  body = body.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, src: string) => {
      const resolved = resolveEpubHref(chapterHref, src);
      if (!resolved) return full;
      return `${prefix}${quote}${pageUrl("epub", epubPath, resolved)}${quote}`;
    },
  );

  // Viết lại SVG <image ... xlink:href="..." | href="..."> (rất phổ biến ở trang bìa EPUB Calibre)
  body = body.replace(
    /(<image\b[^>]*?\b(?:xlink:)?href\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, href: string) => {
      const resolved = resolveEpubHref(chapterHref, href);
      if (!resolved) return full;
      return `${prefix}${quote}${pageUrl("epub", epubPath, resolved)}${quote}`;
    },
  );

  return body;
}
