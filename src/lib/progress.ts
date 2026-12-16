import type { HistoryEntry } from "../types";

/**
 * Dựng bản ghi lịch sử để lưu tiến độ (v0.3.19).
 *
 * Lỗi cũ: lưu tiến độ lúc lật trang chạy với extra={} và tra metadata trong
 * historyRef — ref này bị `historyRef.current = history` mỗi render ghi đè,
 * mà sách MOBI mở với refreshUi=false nên entry chưa vào history state.
 * Kết quả: entry không tìm thấy -> path=null -> ghi đè mất đường dẫn trong DB,
 * bấm "Đọc tiếp" nhảy sang Nguồn sách và thẻ lịch sử mất bìa.
 *
 * Hàm này gộp metadata theo thứ tự ưu tiên extra > cache > entry cũ > mặc
 * định, và KHÔNG BAO GIỜ để path/source/title/format đã biết thành rỗng.
 * Cache (bookMetaCacheRef ở App) sống độc lập với render nên không bị ghi đè.
 */
export function buildProgressEntry(opts: {
  id: string;
  page: number;
  totalPages: number;
  extra?: Partial<HistoryEntry>;
  cached?: Partial<HistoryEntry> | null;
  existing?: HistoryEntry | null;
  titleFallback?: string;
  now?: number;
}): HistoryEntry {
  const { id, page, totalPages } = opts;
  const extra = opts.extra ?? {};
  const cached = opts.cached ?? {};
  const existing = opts.existing ?? null;
  const percent = totalPages > 0 ? page / Math.max(1, totalPages - 1) : 0;
  const status = page >= totalPages - 1 && totalPages > 0 ? "done" : "reading";
  return {
    id,
    source: (extra.source ??
      cached.source ??
      existing?.source ??
      "local") as HistoryEntry["source"],
    path: extra.path ?? cached.path ?? existing?.path ?? null,
    telegram_file_id:
      extra.telegram_file_id ??
      cached.telegram_file_id ??
      existing?.telegram_file_id ??
      null,
    telegram_msg_id:
      extra.telegram_msg_id ??
      cached.telegram_msg_id ??
      existing?.telegram_msg_id ??
      null,
    title: extra.title ?? cached.title ?? existing?.title ?? opts.titleFallback ?? "",
    format: extra.format ?? cached.format ?? existing?.format ?? "cbz",
    current_page: page,
    total_pages: totalPages,
    chapter: extra.chapter ?? cached.chapter ?? existing?.chapter ?? null,
    percent,
    last_read: opts.now ?? Date.now(),
    status,
    file_exists: existing?.file_exists ?? true,
  };
}

/** Trích phần metadata cần nhớ trong cache từ 1 bản ghi/extra bất kỳ. */
export function progressMetaOf(
  e: Partial<HistoryEntry>,
): Partial<HistoryEntry> {
  const out: Partial<HistoryEntry> = {};
  if (e.source) out.source = e.source;
  if (e.path) out.path = e.path;
  if (e.telegram_file_id) out.telegram_file_id = e.telegram_file_id;
  if (e.telegram_msg_id !== undefined && e.telegram_msg_id !== null)
    out.telegram_msg_id = e.telegram_msg_id;
  if (e.title) out.title = e.title;
  if (e.format) out.format = e.format;
  if (e.chapter) out.chapter = e.chapter;
  return out;
}
