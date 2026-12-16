import type { BookMeta, HistoryEntry } from "../types";
import { isComicFormat } from "./spread";

export type LibraryFilter = "all" | "local" | "telegram" | "opds" | "comic" | "reading";

export interface LibraryGridItem {
  key: string;
  title: string;
  author: string | null;
  format: string;
  size: number;
  source: "local" | "telegram";
  progress: number | null; // 0..1, null = chưa đọc
  path?: string | null;
  history?: HistoryEntry;
  local?: BookMeta;
}

/** Chuẩn hóa tiến độ đọc về khoảng 0..1 (tương thích cả DB lưu 0..1 lẫn 0..100). */
export function normProgress01(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  const v = percent > 1.0001 ? percent / 100 : percent;
  return Math.min(1, Math.max(0, v));
}

/** Chuẩn hóa đường dẫn không phân biệt hoa/thường và dấu gạch chéo trên Windows. */
export function normBookPath(p: string | null | undefined): string {
  if (!p) return "";
  return p.trim().replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
}

/** Chuẩn hóa tên sách (bỏ đuôi định dạng + khoảng trắng thừa) để phát hiện bản trùng. */
export function normBookStem(name: string): string {
  return name
    .trim()
    .replace(/\.(cbz|zip|cbr|rar|epub|pdf|mobi|azw3)$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Tìm file trên máy ứng với 1 bản ghi lịch sử (v0.3.19): khớp id, rồi đường
 * dẫn chuẩn hóa, cuối cùng (chỉ sách local) khớp tên + định dạng. Đường khớp
 * tên này cứu các bản ghi cũ bị mất path (path NULL) — vẫn mở/vá được.
 */
export function findLocalForHistoryEntry(
  h: HistoryEntry,
  localBooks: BookMeta[],
): BookMeta | undefined {
  const byId = localBooks.find((m) => m.id === h.id);
  if (byId) return byId;
  const np = normBookPath(h.path);
  if (np) {
    const byPath = localBooks.find((m) => normBookPath(m.path) === np);
    if (byPath) return byPath;
  }
  if (h.source === "local") {
    const stem = normBookStem(h.title);
    const fmt = h.format.toLowerCase();
    return localBooks.find(
      (m) => normBookStem(m.name) === stem && m.format.toLowerCase() === fmt,
    );
  }
  return undefined;
}

/**
 * Tìm bản ghi lịch sử ứng với 1 file trên máy (v0.3.19): khớp id (kể cả dạng
 * cũ `local:<path>`), rồi đường dẫn chuẩn hóa, cuối cùng khớp bản ghi local
 * bị mất path theo tên + định dạng để thư mục/kệ vẫn hiện tiến độ của nó.
 */
export function historyForLocalBook(
  meta: BookMeta,
  history: HistoryEntry[],
): HistoryEntry | undefined {
  const byId =
    history.find((h) => h.id === meta.id) ??
    history.find((h) => h.id === `local:${meta.path}`);
  if (byId) return byId;
  const np = normBookPath(meta.path);
  if (np) {
    const byPath = history.find((h) => normBookPath(h.path) === np);
    if (byPath) return byPath;
  }
  const stem = normBookStem(meta.name);
  const fmt = meta.format.toLowerCase();
  return history.find(
    (h) =>
      h.source === "local" &&
      !h.path &&
      normBookStem(h.title) === stem &&
      h.format.toLowerCase() === fmt,
  );
}

/**
 * Trang bắt đầu khi mở 1 file local (v0.3.19): trang được chỉ định rõ thì
 * dùng nó; không thì vào đúng trang đang đọc dở trong lịch sử (mọi lối vào:
 * kệ, thư mục, chọn file) — sách đã đọc xong mới bắt đầu lại từ trang 0.
 * Trước đây mở từ thư mục/kệ luôn về trang 0 và ghi đè mất tiến độ.
 */
export function resolveResumePage(
  meta: BookMeta,
  history: HistoryEntry[],
  explicitPage?: number,
): number {
  if (explicitPage !== undefined && explicitPage !== null) {
    return Math.max(0, explicitPage);
  }
  const h = historyForLocalBook(meta, history);
  if (!h || h.status === "done") return 0;
  return Math.max(0, h.current_page);
}

/**
 * Kế hoạch vá path cho các bản ghi local bị mất path (v0.3.19): trả danh sách
 * {entry, path} khớp được với file trên máy để ghi lại vào DB, giữ nguyên
 * trang/tiến độ. Không khớp được thì bỏ qua, không xóa lịch sử.
 */
export function planHistoryPathBackfill(
  history: HistoryEntry[],
  localBooks: BookMeta[],
): { entry: HistoryEntry; path: string }[] {
  if (localBooks.length === 0) return [];
  const out: { entry: HistoryEntry; path: string }[] = [];
  for (const h of history) {
    if (h.source !== "local" || h.path) continue;
    const matched = findLocalForHistoryEntry(h, localBooks);
    if (matched) out.push({ entry: h, path: matched.path });
  }
  return out;
}

/**
 * Xây danh sách thẻ hiển thị trên kệ sách cho từng bộ lọc:
 * - Khử trùng `localBooks` theo đường dẫn chuẩn hóa (tránh lặp file trên Windows).
 * - Khử trùng bản Telegram trùng đường dẫn hoặc trùng (tên sách + định dạng) với
 *   sách đã có sẵn trên máy (tránh hiện 2 thẻ — 1 có bìa, 1 không có bìa).
 * - Bộ lọc `"reading"` ("Đang đọc dở"): ghép `BookMeta` local tương ứng theo `id`
 *   hoặc đường dẫn chuẩn hóa để bấm vào mở trực tiếp như `"Tất cả"`, đồng thời
 *   khử trùng các bản ghi lịch sử trỏ cùng 1 file.
 */
export function buildLibraryItems(opts: {
  filter: LibraryFilter;
  query: string;
  localBooks: BookMeta[];
  history: HistoryEntry[];
  opdsPaths: string[];
}): LibraryGridItem[] {
  const { filter, query, localBooks, history, opdsPaths } = opts;
  const byId = new Map<string, HistoryEntry>();
  const byPathHist = new Map<string, HistoryEntry>();
  for (const h of history) {
    if (!byId.has(h.id)) byId.set(h.id, h);
    const np = normBookPath(h.path);
    if (np && !byPathHist.has(np)) byPathHist.set(np, h);
  }

  // Khử trùng localBooks theo đường dẫn chuẩn hóa (ưu tiên mục đầu tiên).
  const dedupedLocal: BookMeta[] = [];
  const localById = new Map<string, BookMeta>();
  const localByPath = new Map<string, BookMeta>();
  const localByStemFmt = new Map<string, BookMeta>();
  const localStems = new Set<string>();
  for (const m of localBooks) {
    const np = normBookPath(m.path);
    if (np && localByPath.has(np)) continue;
    dedupedLocal.push(m);
    localById.set(m.id, m);
    if (np) localByPath.set(np, m);
    const stem = normBookStem(m.name);
    localStems.add(stem);
    localByStemFmt.set(`${stem}|${m.format.toLowerCase()}`, m);
  }

  const findLocalForHistory = (h: HistoryEntry): BookMeta | undefined => {
    const byDirectId = localById.get(h.id);
    if (byDirectId) return byDirectId;
    const np = normBookPath(h.path);
    if (np) {
      const byP = localByPath.get(np);
      if (byP) return byP;
    }
    if (h.source === "local") {
      return localByStemFmt.get(`${normBookStem(h.title)}|${h.format.toLowerCase()}`);
    }
    return undefined;
  };

  const fromLocal = (m: BookMeta): LibraryGridItem => {
    const np = normBookPath(m.path);
    const h = byId.get(m.id) ?? byId.get(`local:${m.path}`) ?? (np ? byPathHist.get(np) : undefined);
    return {
      key: `local:${np || m.path}`,
      title: m.name,
      author: null,
      format: m.format,
      size: m.size,
      source: "local",
      progress: h ? normProgress01(h.percent) : null,
      path: m.path,
      history: h,
      local: m,
    };
  };

  const fromHistory = (h: HistoryEntry): LibraryGridItem => {
    const matchedLocal = h.source === "local" ? findLocalForHistory(h) : undefined;
    if (matchedLocal) {
      return {
        key: `hist:${h.id}`,
        title: matchedLocal.name,
        author: null,
        format: matchedLocal.format,
        size: matchedLocal.size,
        source: "local",
        progress: normProgress01(h.percent),
        path: matchedLocal.path,
        history: h,
        local: matchedLocal,
      };
    }
    return {
      key: `hist:${h.id}`,
      title: h.title,
      author: null,
      format: h.format,
      size: 0,
      source: h.source === "telegram" ? "telegram" : "local",
      progress: normProgress01(h.percent),
      path: h.path,
      history: h,
    };
  };

  const reading = history.filter((h) => h.status === "reading");
  const telegramHistory = history.filter((h) => h.source === "telegram");
  const opdsNorm = new Set(opdsPaths.map((p) => normBookPath(p)));

  let list: LibraryGridItem[];
  switch (filter) {
    case "local":
      list = dedupedLocal.map(fromLocal);
      break;
    case "telegram":
      list = telegramHistory.map(fromHistory);
      break;
    case "opds":
      list = dedupedLocal
        .filter((m) => opdsPaths.includes(m.path) || opdsNorm.has(normBookPath(m.path)))
        .map(fromLocal);
      break;
    case "comic":
      list = dedupedLocal.filter((m) => isComicFormat(m.format)).map(fromLocal);
      break;
    case "reading": {
      const seenKeys = new Set<string>();
      const seenStemFmt = new Set<string>();
      list = [];
      // Ưu tiên bản ghi gắn file trên máy (có bìa thật + mở trực tiếp) trước bản ghi trùng tên từ Telegram.
      const ordered = [...reading].sort((a, b) => {
        const aLocal = findLocalForHistory(a) ? 1 : 0;
        const bLocal = findLocalForHistory(b) ? 1 : 0;
        if (aLocal !== bLocal) return bLocal - aLocal;
        return (b.last_read ?? 0) - (a.last_read ?? 0);
      });
      for (const h of ordered) {
        const it = fromHistory(h);
        const dedupeKey = it.local
          ? `local:${normBookPath(it.local.path)}`
          : normBookPath(it.path)
            ? `path:${normBookPath(it.path)}`
            : `id:${h.id}`;
        const stemKey = `${normBookStem(it.title)}|${it.format.toLowerCase()}`;
        if (seenKeys.has(dedupeKey) || seenStemFmt.has(stemKey)) continue;
        seenKeys.add(dedupeKey);
        seenStemFmt.add(stemKey);
        list.push(it);
      }
      break;
    }
    default: {
      // Tất cả: sách máy + sách Telegram chưa có bản trùng trên máy.
      const extra = telegramHistory.filter((h) => {
        const np = normBookPath(h.path);
        if (np && localByPath.has(np)) return false;
        const stem = normBookStem(h.title);
        if (localByStemFmt.has(`${stem}|${h.format.toLowerCase()}`)) return false;
        if (localStems.has(stem)) return false;
        return true;
      });
      list = [...dedupedLocal.map(fromLocal), ...extra.map(fromHistory)];
      break;
    }
  }

  const q = query.trim().toLowerCase();
  return q ? list.filter((it) => it.title.toLowerCase().includes(q)) : list;
}

/** Lưu trạng thái bộ lọc và vị trí cuộn của kệ sách theo từng bộ lọc,
 *  giữ nguyên khi Library unmount để mở trình đọc và khôi phục khi thoát sách. */
export class ShelfStateStore {
  private filter: LibraryFilter = "all";
  private scrollByFilter = new Map<LibraryFilter, number>();

  getFilter(): LibraryFilter {
    return this.filter;
  }

  setFilter(f: LibraryFilter): void {
    this.filter = f;
  }

  getScroll(f: LibraryFilter): number {
    return this.scrollByFilter.get(f) ?? 0;
  }

  setScroll(f: LibraryFilter, top: number): void {
    this.scrollByFilter.set(f, Math.max(0, Math.round(top)));
  }

  reset(): void {
    this.filter = "all";
    this.scrollByFilter.clear();
  }
}

export const shelfState = new ShelfStateStore();
