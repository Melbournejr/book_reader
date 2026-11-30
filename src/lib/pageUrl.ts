/**
 * URL trang ảnh qua custom protocol `mio-page://` (v0.3.9).
 *
 * Vấn đề nó giải quyết: đường nạp trang cũ (Rust `cbz_page` trả base64
 * qua invoke -> `<img src="data:...">` vài MB) bắt chuỗi base64 khổng
 * lồ đi qua JSON invoke, rồi trình duyệt giải mã lại trên luồng chính
 * — mỗi lần lật trả giá vài trăm ms, cảm giác "đơ". Bản web (mà Thiện
 * khen mượt) dùng File API + blob URL: ảnh nạp như URL thật, bất đồng
 * bộ, cache được, giải mã ngoài luồng chính.
 *
 * `mio-page://cbz/<đường dẫn đã encode>/<số trang>` được Rust phục vụ
 * trực tiếp từ file ZIP (xem main.rs `page_response`): không base64,
 * không JSON, ảnh load như ảnh web bình thường (async, cache theo URL,
 * giải mã ngoài luồng chính). Nếu protocol lỗi (vd bản cũ chưa có
 * protocol, hoặc file đã đổi), `<img onError>` trong Reader dùng
 * `fallback` (base64 qua `cbz_page`) — trang vẫn hiện, chỉ chậm hơn.
 *
 * Định dạng URL ổn định theo (sách, số trang) để WebView cache được
 * ảnh đã giải mã: lật tới-lui cùng trang không giải mã lại.
 */

export type PageUrlKind = "cbz" | "mobi" | "epub";

/**
 * Lấy tiền tố URL đúng cho custom protocol `mio-page` trên Tauri v2:
 * - Trong WebView2 Windows, Tauri v2 ánh xạ custom scheme thành
 *   `http://mio-page.localhost/` (qua `__TAURI_INTERNALS__.convertFileSrc`).
 *   Gọi thẳng `mio-page://cbz/...` trên Windows WebView2 sẽ lỗi mạng / 404
 *   vì `"cbz"` bị hiểu là host thay vì path và WebView2 dùng `.localhost`.
 * - Ngoài Tauri (Node test): trả dạng chuẩn `mio-page://<kind>/...` để
 *   mọi bài test chuỗi URL cũ vẫn khớp.
 */
function protocolBase(kind: PageUrlKind): string {
  const g = globalThis as unknown as {
    __TAURI_INTERNALS__?: {
      convertFileSrc?: (filePath: string, protocol?: string) => string;
    };
  };
  const conv = g.__TAURI_INTERNALS__?.convertFileSrc;
  if (typeof conv === "function") {
    try {
      const root = conv("", "mio-page").replace(/\/+$/, "");
      return `${root}/${kind}`;
    } catch {
      // Fallback bên dưới nếu môi trường giả lập thiếu convertFileSrc.
    }
  }
  return `mio-page://${kind}`;
}

/** URL protocol cho 1 trang CBZ hoặc tài nguyên MOBI/EPUB. */
export function pageUrl(
  kind: PageUrlKind,
  path: string,
  indexOrHref: number | string,
): string {
  const tail =
    typeof indexOrHref === "number"
      ? String(indexOrHref)
      : encodeURIComponent(indexOrHref);
  return `${protocolBase(kind)}/${encodeURIComponent(path)}/${tail}`;
}

/** Tách URL trang ảnh thành {kind, path, index, resource} — hỗ trợ cả
 *  `mio-page://<kind>/<path>/<id>`, `mio-page://localhost/<kind>/<path>/<id>`,
 *  và `http(s)://mio-page.localhost/<kind>/<path>/<id>` của Windows WebView2. */
export function parsePageUrl(
  url: string,
): { kind: string; path: string; index: number; resource: string } | null {
  let rest: string | null = null;
  const mHttp = /^https?:\/\/mio-page\.localhost\/(.+)$/i.exec(url);
  if (mHttp) {
    rest = mHttp[1]!;
  } else {
    const mScheme = /^mio-page:\/\/(?:localhost\/)?(.+)$/i.exec(url);
    if (mScheme) rest = mScheme[1]!;
  }
  if (!rest) return null;
  const firstSlash = rest.indexOf("/");
  const lastSlash = rest.lastIndexOf("/");
  if (firstSlash <= 0 || lastSlash <= firstSlash) return null;
  try {
    const kind = rest.slice(0, firstSlash);
    const path = decodeURIComponent(rest.slice(firstSlash + 1, lastSlash));
    const rawTail = rest.slice(lastSlash + 1);
    const resource = decodeURIComponent(rawTail);
    const index = /^\d+$/.test(rawTail) ? parseInt(rawTail, 10) : -1;
    return { kind, path, index, resource };
  } catch {
    return null;
  }
}

/** Có phải URL trang ảnh qua custom protocol không. */
export function isPageUrl(content: string): boolean {
  return (
    content.startsWith("mio-page://") ||
    content.startsWith("http://mio-page.localhost/") ||
    content.startsWith("https://mio-page.localhost/")
  );
}
