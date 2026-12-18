import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TelegramClient } from "telegram";
import { api } from "./lib/api";
import type {
  BookMeta,
  HistoryEntry,
  PdfRect,
  ReaderSettings,
  SearchResult,
  StatsPerBook,
  StatsSummary,
  TelegramFile,
} from "./types";
import Library from "./components/Library";
import Reader, {
  type JumpRequest,
  type ReaderPage,
  type ReaderSearchApi,
  type ReaderThumbApi,
} from "./components/Reader";
import StatsView from "./components/StatsView";
import FolderTree from "./components/FolderTree";
import SourcesView from "./components/SourcesView";
import UpdateBanner from "./components/UpdateBanner";
import { readFileBytes } from "./lib/files";
import { prepareEpubChapterHtml } from "./lib/epub";
import { pageUrl } from "./lib/pageUrl";
import { searchTextPages, stripHtml } from "./lib/search";
import { downscaleDataUrl } from "./lib/thumbs";
import { resolveInitialRtl } from "./lib/spread";
import { APP_VERSION } from "./lib/update";
import { buildProgressEntry, progressMetaOf } from "./lib/progress";
import { LruCache } from "./lib/lru";
import {
  findLocalForHistoryEntry,
  historyForLocalBook,
  planHistoryPathBackfill,
  resolveResumePage,
} from "./lib/shelfState";
import {
  addFolder,
  mergeLocalBooks,
  parseStoredFolders,
  removeFolder,
} from "./lib/localFolders";
import {
  parseReaderSettings,
  resolveBookSettings,
  settingsKeyForMeta,
  shouldSaveProgressOnOpen,
} from "./lib/bookSettings";

type OpenBook =
  | { kind: "local"; meta: BookMeta; startPage: number }
  | { kind: "telegram"; file: TelegramFile; client: TelegramClient; startPage: number }
  | null;

type Screen = "library" | "folders" | "stats" | "sources";

function formatSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function loadStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export default function App() {
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [localBooks, setLocalBooks] = useState<BookMeta[]>([]);
  const [open, setOpen] = useState<OpenBook>(null);
  const [reader, setReader] = useState<{
    total: number;
    initialPages: (ReaderPage | null)[];
    loadPage: (i: number) => Promise<ReaderPage>;
    searchApi: ReaderSearchApi;
    thumbApi: ReaderThumbApi;
  } | null>(null);
  const [initialSettings, setInitialSettings] = useState<ReaderSettings | null>(null);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  /** Trang PDF đang cần vẽ highlight vàng khi nhảy tới kết quả tìm. */
  const pdfHlRef = useRef<{ page: number; rects: PdfRect[] } | null>(null);
  const [title, setTitle] = useState("");
  const [loading, setLoading] = useState("");
  const [openError, setOpenError] = useState("");
  /** Mặc định RTL chung cho sách chưa có cài đặt riêng (Cài đặt).
   *  Truyện tranh (CBZ/CBR) thì auto-RTL khi mở, xem resolveInitialRtl. */
  const [rtl, setRtl] = useState(false);
  /** Dọn dẹp sách đang mở (đóng PDF...) khi thoát khỏi trình đọc. */
  const cleanupRef = useRef<(() => void) | null>(null);
  /** P2: TTS cho PDF — text từng trang lấy từ pdf.js (book mở trong openLocal). */
  const ttsTextRef = useRef<((page: number) => Promise<string | null>) | null>(null);
  /** P2: thống kê đọc — 1 phiên = mở sách -> đóng sách (ghi SQLite lúc đóng). */
  const [statsSummary, setStatsSummary] = useState<StatsSummary | null>(null);
  const [statsPerBook, setStatsPerBook] = useState<StatsPerBook[]>([]);
  const sessionRef = useRef<{
    bookId: string;
    startedAt: number;
    startPage: number;
    maxPage: number;
    total: number;
  } | null>(null);

  // ---- v0.3.0: màn hình chính (thư viện / thống kê / nguồn sách) ----
  const [screen, setScreen] = useState<Screen>("library");
  const [settingsOpen, setSettingsOpen] = useState(false);
  // v0.3.21: nhiều thư mục gốc; gốc đơn cũ tự thành gốc đầu tiên.
  const [localFolders, setLocalFolders] = useState<string[]>(() =>
    parseStoredFolders(
      loadStored("mio-local-folders"),
      loadStored("mio-local-folder"),
    ),
  );
  const [opdsPaths, setOpdsPaths] = useState<string[]>(() => {
    try {
      const raw = loadStored("mio-opds-paths");
      const arr = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [bookmarkCount, setBookmarkCount] = useState(0);

  const telegramHistory = useMemo(
    () => history.filter((h) => h.source === "telegram"),
    [history],
  );
  const continueBook = useMemo(
    () => history.find((h) => h.status === "reading") ?? null,
    [history],
  );
  const totalSize = useMemo(
    () => localBooks.reduce((a, b) => a + (b.size || 0), 0),
    [localBooks],
  );

  const reloadStats = useCallback(async () => {
    try {
      setStatsSummary(await api.statsSummary());
      setStatsPerBook(await api.statsPerBook());
    } catch {
      setStatsSummary(null);
      setStatsPerBook([]);
    }
  }, []);

  useEffect(() => {
    void reloadStats();
  }, [reloadStats]);

  const reloadBookmarkCount = useCallback(async () => {
    try {
      setBookmarkCount(await api.bookmarksBookCount());
    } catch {
      setBookmarkCount(0);
    }
  }, []);

  useEffect(() => {
    void reloadBookmarkCount();
  }, [reloadBookmarkCount]);

  /** Ghi phiên đọc vừa xong vào SQLite (quá ngắn + không lật trang nào thì bỏ qua). */
  const flushSession = useCallback(async () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    if (!s) return;
    const endedAt = Date.now();
    const seconds = Math.max(0, Math.round((endedAt - s.startedAt) / 1000));
    const pages = Math.max(0, s.maxPage - s.startPage);
    const finished = s.maxPage >= s.total - 1 ? 1 : 0;
    if (seconds < 3 && pages === 0 && finished === 0) return;
    try {
      await api.statsSession({
        book_id: s.bookId,
        started_at: s.startedAt,
        ended_at: endedAt,
        seconds,
        pages_read: pages,
        finished,
      });
    } catch {
      // Ghi thống kê lỗi thì kệ, không chặn việc đọc.
    }
  }, []);

  // Mở sách -> bắt đầu phiên; đóng sách (open -> null) -> ghi phiên.
  useEffect(() => {
    if (!open || !reader) return;
    const id = open.kind === "local" ? open.meta.id : `tg:${open.file.file_id}`;
    sessionRef.current = {
      bookId: id,
      startedAt: Date.now(),
      startPage: open.startPage,
      maxPage: open.startPage,
      total: reader.total,
    };
    return () => {
      // Ghi phiên xong rồi mới tải lại thống kê (kẻo thống kê tải
      // trước khi phiên kịp ghi vào SQLite).
      void flushSession().then(() => void reloadStats());
    };
  }, [open, reader, flushSession, reloadStats]);

  /**
   * Cài đặt riêng cuốn này (v0.3.20): khóa theo đường dẫn chuẩn hóa trong
   * bảng book_settings; nhặt lại cài đặt cũ trong history.settings khớp
   * đường dẫn; chiều đọc chưa lưu thì đọc cờ metadata của file (EPUB/CBZ),
   * rồi kế thừa cuốn cùng thư mục, cuối cùng mới hỏi 1 lần.
   */
  const loadSettingsForMeta = async (
    meta: BookMeta,
  ): Promise<ReaderSettings | null> => {
    try {
      const [stored, legacy] = await Promise.all([
        api.bookSettingsList().catch(() => []),
        api.historySettingsLegacy().catch(() => []),
      ]);
      const key = settingsKeyForMeta(meta);
      let resolved = resolveBookSettings({
        key,
        stored,
        legacy,
        metadataRtl: null,
      });
      if (
        resolved.rtlSource !== "saved" &&
        (meta.format === "cbz" || meta.format === "epub")
      ) {
        const hint = await api
          .bookDirectionHint(meta.path, meta.format)
          .catch(() => null);
        if (hint !== null) {
          resolved = resolveBookSettings({
            key,
            stored,
            legacy,
            metadataRtl: hint,
          });
        }
      }
      return resolved.settings;
    } catch {
      return null;
    }
  };

  /** Cài đặt theo khóa trực tiếp (sách Telegram: tg:<file_id>). */
  const loadSettingsForKey = async (
    key: string,
  ): Promise<ReaderSettings | null> => {
    try {
      const stored = await api.bookSettingsList().catch(() => []);
      const hit = stored.find((e) => e.key === key);
      if (hit) return parseReaderSettings(hit.settings);
      return parseReaderSettings(
        await api.historySettingsGet(key).catch(() => null),
      );
    } catch {
      return null;
    }
  };

  // v0.3.19: cache metadata sách (path/source/title/format) theo id, sống độc
  // lập với render. Trước đây metadata chỉ nằm trong historyRef mà ref bị
  // `historyRef.current = history` mỗi render ghi đè — sách mở với
  // refreshUi=false (MOBI) chưa vào history state nên lần lưu tiến độ lúc
  // lật trang không tìm thấy entry, ghi path=null đè mất đường dẫn trong DB.
  const historyRef = useRef<HistoryEntry[]>([]);
  const bookMetaCacheRef = useRef(new Map<string, Partial<HistoryEntry>>());
  const rememberBookMeta = useCallback(
    (id: string, meta: Partial<HistoryEntry>) => {
      const picked = progressMetaOf(meta);
      if (Object.keys(picked).length === 0) return;
      bookMetaCacheRef.current.set(id, {
        ...bookMetaCacheRef.current.get(id),
        ...picked,
      });
    },
    [],
  );

  const reloadHistory = useCallback(async () => {
    try {
      const list = await api.historyList();
      historyRef.current = list;
      for (const h of list) rememberBookMeta(h.id, h);
      setHistory(list);
    } catch {
      setHistory([]);
    }
  }, [rememberBookMeta]);

  useEffect(() => {
    void reloadHistory();
  }, [reloadHistory]);

  // Quét gộp sách từ mọi thư mục gốc; gốc nào không đọc được (mất ổ...)
  // thì bỏ qua gốc đó, các gốc còn lại vẫn hiện.
  const scanFolders = useCallback(async (folders: string[]) => {
    const lists = await Promise.all(
      folders.map((f) => api.listBooks(f).catch(() => [])),
    );
    setLocalBooks(mergeLocalBooks(lists));
  }, []);

  // Nhớ các thư mục đã chọn lần trước: mở app lên là kệ có sẵn sách.
  useEffect(() => {
    const folders = parseStoredFolders(
      loadStored("mio-local-folders"),
      loadStored("mio-local-folder"),
    );
    if (folders.length > 0) void scanFolders(folders);
  }, [scanFolders]);

  // v0.3.19: vá path cho các bản ghi lịch sử local đã bị mất path (lỗi cũ
  // ghi path=NULL lúc lật trang). Khớp được với file trên máy thì ghi lại
  // path vào DB, giữ nguyên trang/tiến độ — Đọc tiếp và bìa tự đúng lại.
  const backfillTriedRef = useRef(new Set<string>());
  useEffect(() => {
    const plan = planHistoryPathBackfill(history, localBooks).filter(
      (p) => !backfillTriedRef.current.has(p.entry.id),
    );
    if (plan.length === 0) return;
    for (const p of plan) backfillTriedRef.current.add(p.entry.id);
    void (async () => {
      for (const { entry, path } of plan) {
        rememberBookMeta(entry.id, { path });
        await api
          .historySave({ ...entry, path } as unknown as Record<string, unknown>)
          .catch(() => {});
      }
      await reloadHistory();
    })();
  }, [history, localBooks, reloadHistory, rememberBookMeta]);

  const titleRef = useRef(title);
  titleRef.current = title;
  const openRef = useRef<OpenBook>(null);
  openRef.current = open;

  const saveProgress = useCallback(
    async (
      id: string,
      page: number,
      totalPages: number,
      extra: Partial<HistoryEntry> = {},
      refreshUi = true,
    ) => {
      // v0.3.19: gộp metadata extra > cache > entry cũ, không bao giờ để
      // path/source/title/format đã biết thành rỗng (xem lib/progress.ts).
      rememberBookMeta(id, extra);
      const base = buildProgressEntry({
        id,
        page,
        totalPages,
        extra,
        cached: bookMetaCacheRef.current.get(id),
        existing: historyRef.current.find((h) => h.id === id),
        titleFallback: titleRef.current,
      });
      rememberBookMeta(id, base);
      // Cập nhật sẵn trong bộ nhớ ref để các lần lật kế tiếp đọc đúng metadata
      // mà KHÔNG gọi setHistory gây re-render toàn App + Reader giữa lúc lật.
      historyRef.current = [
        base,
        ...historyRef.current.filter((h) => h.id !== id),
      ];
      await api.historySave(base as unknown as Record<string, unknown>);
      if (refreshUi) void reloadHistory();
    },
    [reloadHistory, rememberBookMeta],
  );

  /**
   * Lưu tiến độ lúc MỞ sách (v0.3.20): mở ở trang 0 không bao giờ ghi đè
   * tiến độ đang đọc dở — chốt an toàn để không mất trang kiểu mở từ kệ
   * bị điền trang 0 (v0.3.19). Lật trang/đóng sách vẫn lưu bình thường.
   */
  const saveProgressOnOpen = async (
    meta: BookMeta,
    startPage: number,
    totalPages: number,
    extra: Partial<HistoryEntry>,
    refreshUi = true,
  ) => {
    const existing = historyForLocalBook(meta, historyRef.current);
    if (!shouldSaveProgressOnOpen(startPage, existing)) return;
    await saveProgress(meta.id, startPage, totalPages, extra, refreshUi);
  };

  // Dịch mã lỗi từ các bộ đọc (PDF/MOBI/CBR) thành câu báo rõ cho người đọc.
  const friendlyOpenError = (e: unknown): string => {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("PDF_MAT_KHAU"))
      return "File PDF này có mật khẩu — app chưa mở được PDF có mật khẩu.";
    if (msg.includes("MOBI_DRM"))
      return "File MOBI/AZW3 này có DRM — app không mở được sách có DRM.";
    if (msg.includes("MOBI_HUFF"))
      return "File MOBI này dùng nén Huff/CDIC — app chưa hỗ trợ, chỉ đọc được nén PalmDOC/không nén.";
    if (msg.includes("MOBI_KF8"))
      return "File AZW3 này chỉ có phần KF8 — app chưa đọc được, chỉ đọc được file có phần Mobi7.";
    if (msg.includes("MOBI_KHONG_HOP_LE"))
      return "File này không phải MOBI/AZW3 hợp lệ.";
    if (msg.includes("CBR_MA_KHAU"))
      return "File RAR này có mật khẩu — app chưa mở được RAR có mật khẩu.";
    if (msg.includes("CBR_TAP"))
      return "File RAR này chia nhiều tập — app chưa mở được RAR nhiều tập, gom lại 1 file rồi mở.";
    if (msg.includes("CBR_KHONG_CO_ANH"))
      return "File RAR này không có ảnh truyện nào bên trong.";
    if (msg.includes("CBR_KHONG_MO_DUOC"))
      return "Không mở được file RAR này (file hỏng hoặc định dạng lạ).";
    if (msg.includes("CBR_WASM"))
      return "Không nạp được bộ giải nén RAR — thử mở lại app.";
    return msg;
  };

  // ---- Mở sách local: CBZ/CBR đọc lười từng trang, EPUB/MOBI đọc chương,
  // PDF render từng trang qua pdf.js (range transport, không nạp cả file) ----
  const openLocal = async (meta: BookMeta, explicitStartPage?: number) => {
    // v0.3.19: không chỉ định trang thì vào đúng trang đang đọc dở trong
    // lịch sử (kệ/thư mục/chọn file đều vậy), sách đọc xong mới về trang 0.
    // Trước đây mặc định trang 0 rồi lưu đè, xóa mất tiến độ.
    const startPage = resolveResumePage(
      meta,
      historyRef.current,
      explicitStartPage,
    );
    rememberBookMeta(meta.id, {
      source: "local",
      path: meta.path,
      title: meta.name,
      format: meta.format,
    });
    setOpenError("");
    setLoading(`Đang mở ${meta.name}…`);
    try {
      if (meta.format === "cbz") {
        const names = await api.cbzIndex(meta.path);
        const total = names.length;
        // v0.3.9: trang nạp qua URL protocol mio-page:// (Rust phục vụ
        // đúng 1 entry trong ZIP) thay vì base64 qua invoke — ảnh nạp
        // như ảnh web bình thường: bất đồng bộ, cache theo URL, giải
        // mã ngoài luồng chính (đúng mô hình blob URL của bản web mà
        // Thiện khen mượt). fallback base64 dùng khi protocol lỗi
        // (vd file đã đổi/xóa sau khi mở) — trang vẫn hiện, chỉ chậm.
        const load = async (i: number): Promise<ReaderPage> => ({
          content: pageUrl("cbz", meta.path, i),
          isImage: true,
          label: names[i],
          fallback: async () => {
            const p = await api.cbzPage(meta.path, i);
            return p.data_url;
          },
        });
        // Nạp trước trang đầu + 2 trang kề (chỉ tạo URL, không tải
        // byte nào), còn lại nạp khi lật tới.
        const first = await Promise.all(
          [startPage, startPage + 1, startPage + 2]
            .filter((i) => i < total)
            .map(load),
        );
        // Mảng thưa: chỉ 3 trang đầu có sẵn, các trang sau Reader nạp lười
        // qua loadPage khi lật tới — đọc được tới trang cuối của CBZ 2028 trang.
        const initialPages: (ReaderPage | null)[] = Array(total).fill(null);
        first.forEach((p, k) => {
          initialPages[startPage + k] = p;
        });
        // Truyện ảnh: không tìm được chữ trong tranh; thumbnail thu nhỏ
        // từ trang đầy đủ khi lưới trang cuộn tới. Thumbnail dùng base64
        // riêng (downscaleDataUrl đọc qua fetch — fetch không đọc được
        // protocol URL của ảnh gốc nếu chưa cache, nên vẫn lấy base64).
        const thumb = async (i: number): Promise<string | null> => {
          const p = await api.cbzPage(meta.path, i);
          return downscaleDataUrl(p.data_url);
        };
        setReader({
          total,
          initialPages,
          loadPage: load,
          searchApi: { search: null },
          thumbApi: { thumb },
        });
        setInitialSettings(await loadSettingsForMeta(meta));
        setTitle(meta.name);
        setOpen({ kind: "local", meta, startPage });
        await saveProgressOnOpen(meta, startPage, total, {
          source: "local",
          path: meta.path,
          title: meta.name,
          format: "cbz",
        });
      } else if (meta.format === "epub") {
        // Nạp lười từng chương EPUB: chỉ tải mục lục + chương đang mở (startPage,
        // startPage+1) thay vì đọc tuần tự hàng trăm chương trước khi hiện trình đọc.
        const toc = await api.epubToc(meta.path);
        const total = toc.length;
        if (total === 0) throw new Error("EPUB không có chương nào đọc được.");
        const chapterCache = new LruCache<number, ReaderPage>(32);
        const load = async (i: number): Promise<ReaderPage> => {
          const hit = chapterCache.get(i);
          if (hit) return hit;
          const ch = toc[i];
          if (!ch) throw new Error("Chương không tồn tại");
          const rawHtml = await api.epubChapter(meta.path, ch.href);
          const page: ReaderPage = {
            content: prepareEpubChapterHtml(rawHtml, meta.path, ch.href),
            isImage: false,
            label: ch.title,
          };
          chapterCache.set(i, page);
          return page;
        };
        const firstIndices = [startPage, startPage + 1, startPage + 2].filter(
          (i) => i >= 0 && i < total,
        );
        const first = await Promise.all(firstIndices.map(load));
        const initialPages: (ReaderPage | null)[] = Array(total).fill(null);
        first.forEach((p, k) => {
          initialPages[firstIndices[k]!] = p;
        });
        setReader({
          total,
          initialPages,
          loadPage: load,
          searchApi: {
            search: async (query, onProgress, signal) => {
              const texts: { label: string; text: string }[] = [];
              for (let i = 0; i < total; i++) {
                if (signal.aborted) break;
                const p = await load(i);
                texts.push({ label: p.label, text: stripHtml(p.content) });
                onProgress(i + 1, total);
              }
              return searchTextPages(texts, query);
            },
          },
          thumbApi: { thumb: null, chapterTitles: toc.map((c) => c.title) },
        });
        setInitialSettings(await loadSettingsForMeta(meta));
        setTitle(meta.name);
        setOpen({ kind: "local", meta, startPage });
        await saveProgressOnOpen(
          meta,
          startPage,
          total,
          {
            source: "local",
            path: meta.path,
            title: meta.name,
            format: "epub",
          },
          false,
        );
      } else if (meta.format === "pdf") {
        // pdf.js nặng (~500KB) nên chỉ nạp khi mở PDF, như GramJS chỉ nạp
        // khi mở tab Telegram — app mở lên vẫn nhẹ.
        const { openPdf, setupPdfWorker } = await import("./lib/pdf");
        setupPdfWorker();
        const book = await openPdf(meta.path, meta.size);
        cleanupRef.current = book.close;
        ttsTextRef.current = (i) => book.pageText(i);
        const total = book.numPages;
        // Trang đang nhảy tới từ kết quả tìm thì render kèm highlight vàng.
        const load = (i: number) =>
          book.renderPage(i, pdfHlRef.current?.page === i ? pdfHlRef.current.rects : undefined);
        const first = await Promise.all(
          [startPage, startPage + 1, startPage + 2]
            .filter((i) => i < total)
            .map(load),
        );
        const initialPages: (ReaderPage | null)[] = Array(total).fill(null);
        first.forEach((p, k) => {
          initialPages[startPage + k] = p;
        });
        setReader({
          total,
          initialPages,
          loadPage: load,
          searchApi: {
            search: (q, onProgress, signal) => book.search(q, onProgress, signal),
            onJump: (r: SearchResult) => {
              pdfHlRef.current = { page: r.page, rects: r.rects ?? [] };
              setJumpRequest({ page: r.page, key: Date.now() });
            },
          },
          thumbApi: { thumb: (i) => book.renderThumb(i) },
        });
        setInitialSettings(await loadSettingsForMeta(meta));
        setTitle(meta.name);
        setOpen({ kind: "local", meta, startPage });
        await saveProgressOnOpen(meta, startPage, total, {
          source: "local",
          path: meta.path,
          title: meta.name,
          format: "pdf",
        });
      } else if (meta.format === "mobi") {
        // MOBI nạp lười: chỉ đọc header + bảng offsets + vùng text cần thiết
        // rồi chia trang; ảnh nhúng đi thẳng qua protocol nhị phân mio-page://mobi/...
        // (không tạo chuỗi base64).
        const { openMobiLazy } = await import("./lib/mobiLazy");
        const book = await openMobiLazy(meta.path, meta.size, meta.name);
        const total = book.total;
        const load = async (i: number): Promise<ReaderPage> => book.loadPage(i);
        const firstIndices = [startPage, startPage + 1, startPage + 2].filter(
          (i) => i >= 0 && i < total,
        );
        const first = await Promise.all(firstIndices.map(load));
        const initialPages: (ReaderPage | null)[] = Array(total).fill(null);
        first.forEach((p, k) => {
          initialPages[firstIndices[k]!] = p;
        });
        setReader({
          total,
          initialPages,
          loadPage: load,
          searchApi: {
            search: async (query, onProgress) => book.search(query, onProgress),
          },
          thumbApi: { thumb: null, chapterTitles: book.chapterTitles },
        });
        setInitialSettings(await loadSettingsForMeta(meta));
        setTitle(book.title);
        setOpen({ kind: "local", meta, startPage });
        await saveProgressOnOpen(
          meta,
          startPage,
          total,
          {
            source: "local",
            path: meta.path,
            title: book.title,
            format: "mobi",
          },
          false,
        );
      } else if (meta.format === "cbr") {
        const { openCbr } = await import("./lib/cbr");
        const bytes = await readFileBytes(meta.path, meta.size);
        const book = await openCbr(bytes);
        const total = book.names.length;
        const load = (i: number) => book.page(i);
        const first = await Promise.all(
          [startPage, startPage + 1, startPage + 2]
            .filter((i) => i < total)
            .map(load),
        );
        const initialPages: (ReaderPage | null)[] = Array(total).fill(null);
        first.forEach((p, k) => {
          initialPages[startPage + k] = p;
        });
        const thumb = async (i: number): Promise<string | null> => {
          const p = await load(i);
          return p.isImage ? downscaleDataUrl(p.content) : null;
        };
        setReader({
          total,
          initialPages,
          loadPage: load,
          searchApi: { search: null },
          thumbApi: { thumb },
        });
        setInitialSettings(await loadSettingsForMeta(meta));
        setTitle(meta.name);
        setOpen({ kind: "local", meta, startPage });
        await saveProgressOnOpen(meta, startPage, total, {
          source: "local",
          path: meta.path,
          title: meta.name,
          format: "cbr",
        });
      } else {
        setOpenError(`Định dạng ${meta.format.toUpperCase()} chưa hỗ trợ ở bản này.`);
        return;
      }
    } catch (e) {
      setOpenError(`Lỗi mở sách (${meta.name}): ${friendlyOpenError(e)}`);
    } finally {
      setLoading("");
    }
  };

  // ---- Mở sách trên Telegram: tải chỉ mục ZIP từ đuôi file, rồi từng trang ----
  // Nạp GramJS động ở đây (không import tĩnh): nếu WebView không chạy được
  // GramJS thì chỉ tab Telegram lỗi, thư viện local vẫn đọc bình thường.
  const openTelegram = async (file: TelegramFile, client: TelegramClient) => {
    setLoading(`Đang mở ${file.name} từ Telegram…`);
    try {
      const { telegramCbzIndex, telegramCbzPage } = await import("./lib/telegram");
      const entries = await telegramCbzIndex(client, file);
      const load = async (i: number): Promise<ReaderPage> => ({
        content: await telegramCbzPage(client, file, entries[i]),
        isImage: true,
        label: entries[i].name,
      });
      const first = await Promise.all([0, 1, 2].filter((i) => i < entries.length).map(load));
      const initialPages: (ReaderPage | null)[] = Array(entries.length).fill(null);
      first.forEach((p, k) => {
        initialPages[k] = p;
      });
      const thumb = async (i: number): Promise<string | null> => {
        const p = await load(i);
        return p.isImage ? downscaleDataUrl(p.content) : null;
      };
      setReader({
        total: entries.length,
        initialPages,
        loadPage: load,
        searchApi: { search: null },
        thumbApi: { thumb },
      });
      const id = `tg:${file.file_id}`;
      setInitialSettings(await loadSettingsForKey(id));
      setTitle(file.name);
      setOpen({ kind: "telegram", file, client, startPage: 0 });
      await saveProgress(id, 0, entries.length, {
        source: "telegram",
        telegram_file_id: file.file_id,
        telegram_msg_id: file.msg_id,
        title: file.name,
        format: "cbz",
      });
    } catch (e) {
      setLoading(`Lỗi mở file Telegram: ${String(e)} — xem README mục "Telegram: phần rủi ro nhất".`);
    } finally {
      setLoading("");
    }
  };

  const resume = async (h: HistoryEntry) => {
    // v0.3.19: chỉ sách Telegram mới sang Nguồn sách. Sách local mất path
    // (bản ghi cũ bị lỗi ghi path=NULL) thì khớp với file trên máy để mở
    // luôn + vá path; không khớp được mới báo chỉ lại đường dẫn.
    if (h.source === "telegram") {
      setScreen("sources");
      return;
    }
    const matched = findLocalForHistoryEntry(h, localBooks);
    if (matched) {
      if (!h.path) {
        rememberBookMeta(h.id, { path: matched.path });
        void api
          .historySave({
            ...h,
            path: matched.path,
          } as unknown as Record<string, unknown>)
          .catch(() => {});
      }
      await openLocal(matched, h.current_page);
      return;
    }
    if (h.path) {
      try {
        const meta = await api.fileMetadata(h.path);
        await openLocal(meta, h.current_page);
        return;
      } catch {
        // Rơi xuống thông báo chỉ lại đường dẫn bên dưới.
      }
    }
    setOpenError(
      `Không mở được "${h.title}" — file đã bị dời hoặc xóa. Bấm vào sách đó trong thư viện để chỉ lại đường dẫn.`,
    );
  };

  const resumeById = async (bookId: string) => {
    const h = history.find((x) => x.id === bookId);
    if (h) await resume(h);
  };

  const relink = async (h: HistoryEntry) => {
    const p = await api.pickFile();
    if (p) {
      await api.historyRelink(h.id, p);
      void reloadHistory();
    }
  };

  const pickFile = async () => {
    const p = await api.pickFile();
    if (p) {
      const meta = await api.fileMetadata(p);
      await openLocal(meta);
    }
  };

  const persistFolders = (folders: string[]) => {
    try {
      localStorage.setItem("mio-local-folders", JSON.stringify(folders));
      // Giữ khóa cũ = gốc đầu tiên để hạ cấp bản cũ vẫn thấy thư mục.
      if (folders.length > 0) {
        localStorage.setItem("mio-local-folder", folders[0]!);
      } else {
        localStorage.removeItem("mio-local-folder");
      }
    } catch {
      // Bỏ qua lỗi lưu.
    }
  };

  // v0.3.21: chọn thư mục là THÊM gốc mới, không thay gốc cũ nữa.
  const pickFolder = async () => {
    const f = await api.pickFolder();
    if (!f) return;
    const next = addFolder(localFolders, f);
    setLocalFolders(next);
    persistFolders(next);
    await scanFolders(next);
  };

  // Bỏ 1 gốc khỏi danh sách: chỉ bỏ khỏi app, file + lịch sử giữ nguyên.
  const dropFolder = async (folder: string) => {
    const next = removeFolder(localFolders, folder);
    setLocalFolders(next);
    persistFolders(next);
    await scanFolders(next);
  };

  const openDownloaded = async (path: string) => {
    setOpdsPaths((prev) => {
      if (prev.includes(path)) return prev;
      const next = [...prev, path];
      try {
        localStorage.setItem("mio-opds-paths", JSON.stringify(next));
      } catch {
        // Bỏ qua lỗi lưu.
      }
      return next;
    });
    const meta = await api.fileMetadata(path);
    await openLocal(meta);
  };

  const progressSaveTimerRef = useRef<number | null>(null);
  const pendingProgressRef = useRef<{ id: string; page: number; total: number } | null>(null);

  const flushPendingProgress = useCallback(async () => {
    if (progressSaveTimerRef.current !== null) {
      window.clearTimeout(progressSaveTimerRef.current);
      progressSaveTimerRef.current = null;
    }
    const p = pendingProgressRef.current;
    pendingProgressRef.current = null;
    if (p) {
      await saveProgress(p.id, p.page, p.total, {}, false);
    }
  }, [saveProgress]);

  const handleReaderProgress = useCallback(
    (page: number, totalPages: number) => {
      const curOpen = openRef.current;
      if (!curOpen) return;
      const id = curOpen.kind === "local" ? curOpen.meta.id : `tg:${curOpen.file.file_id}`;
      if (sessionRef.current) {
        sessionRef.current.maxPage = Math.max(sessionRef.current.maxPage, page);
      }
      pendingProgressRef.current = { id, page, total: totalPages };
      if (progressSaveTimerRef.current !== null) {
        window.clearTimeout(progressSaveTimerRef.current);
      }
      progressSaveTimerRef.current = window.setTimeout(() => {
        progressSaveTimerRef.current = null;
        const p = pendingProgressRef.current;
        pendingProgressRef.current = null;
        if (p) void saveProgress(p.id, p.page, p.total, {}, false);
      }, 250);
    },
    [saveProgress],
  );

  const handleTtsTextForPage = useCallback(
    (page: number) => ttsTextRef.current?.(page) ?? Promise.resolve(null),
    [],
  );

  const closeReader = useCallback(() => {
    // Lưu nốt tiến độ xong mới nạp lại lịch sử, tránh nạp phải bản cũ
    // (trang/% ở thẻ Tiếp tục đọc và thư mục phải đúng ngay khi thoát ra).
    void flushPendingProgress().then(() => reloadHistory());
    cleanupRef.current?.();
    cleanupRef.current = null;
    ttsTextRef.current = null;
    pdfHlRef.current = null;
    setJumpRequest(null);
    setInitialSettings(null);
    setOpen(null);
    setReader(null);
    void reloadBookmarkCount();
  }, [flushPendingProgress, reloadHistory, reloadBookmarkCount]);

  const handleOpenStatsFromReader = useCallback(() => {
    closeReader();
    setScreen("stats");
  }, [closeReader]);

  // Thông tin sách cho menu ⋯ trong trình đọc.
  const bookInfo = useMemo(() => {
    if (!open) return "";
    if (open.kind === "local") {
      return `${open.meta.format.toUpperCase()} · ${formatSize(open.meta.size)}`;
    }
    return `CBZ · ${formatSize(open.file.size)} · Telegram`;
  }, [open]);

  const readerRtl = open
    ? resolveInitialRtl(
        open.kind === "local" ? open.meta.format : "cbz",
        initialSettings?.rtl,
        rtl,
      )
    : rtl;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">M</span>
          <span>
            <span className="brand-name">Mio Reader</span>
            <br />
            <span className="brand-sub">Đọc sách &amp; truyện</span>
          </span>
        </div>
        <button
          className={`nav-item${screen === "library" && !open ? " active" : ""}`}
          onClick={() => setScreen("library")}
        >
          <span className="nic">📚</span> Thư viện
          <span className="cnt">{localBooks.length + telegramHistory.length}</span>
        </button>
        <button
          className={`nav-item${screen === "folders" && !open ? " active" : ""}`}
          onClick={() => setScreen("folders")}
        >
          <span className="nic">🗂</span> Thư mục
        </button>
        <button
          className="nav-item"
          onClick={() => {
            if (continueBook) void resume(continueBook);
            else setScreen("library");
          }}
        >
          <span className="nic">▶</span> Đang đọc
        </button>
        <button
          className={`nav-item${screen === "stats" && !open ? " active" : ""}`}
          onClick={() => setScreen("stats")}
        >
          <span className="nic">📊</span> Thống kê
        </button>
        <button
          className={`nav-item${screen === "sources" && !open ? " active" : ""}`}
          onClick={() => setScreen("sources")}
        >
          <span className="nic">🌐</span> Nguồn sách
        </button>
        <div className="side-label">Kệ của tôi</div>
        <button className="nav-item" onClick={() => setScreen("library")}>
          <span className="nic">🔖</span> Đã đánh dấu
          <span className="cnt">{bookmarkCount}</span>
        </button>
        <button className="nav-item" onClick={() => setScreen("library")}>
          <span className="nic">⬇</span> Đã tải xuống
          <span className="cnt">{localBooks.length}</span>
        </button>
        <div className="side-foot">
          <button className="nav-item" onClick={() => setSettingsOpen(true)}>
            <span className="nic">⚙</span> Cài đặt
          </button>
          <div className="storage-bar">
            <i style={{ width: `${Math.min(100, (totalSize / (5 * 1073741824)) * 100)}%` }} />
          </div>
          <div className="storage-txt">
            Kệ sách: {formatSize(totalSize) || "0 KB"} · {localBooks.length} cuốn
          </div>
          <div className="storage-txt">Mio Reader v{APP_VERSION}</div>
        </div>
      </aside>

      <div className="main">
        {loading && <div className="loading-bar">{loading}</div>}
        {openError && (
          <div className="error-bar" role="alert">
            <span>{openError}</span>
            <button type="button" onClick={() => setOpenError("")} aria-label="Đóng thông báo lỗi">
              ✕
            </button>
          </div>
        )}
        {open && reader ? (
          <Reader
            title={title}
            bookId={open.kind === "local" ? open.meta.id : `tg:${open.file.file_id}`}
            settingsKey={
              open.kind === "local"
                ? settingsKeyForMeta(open.meta)
                : `tg:${open.file.file_id}`
            }
            format={open.kind === "local" ? open.meta.format : "cbz"}
            total={reader.total}
            initialPages={reader.initialPages}
            loadPage={reader.loadPage}
            startPage={open.startPage}
            rtl={readerRtl}
            onProgress={handleReaderProgress}
            onClose={closeReader}
            searchApi={reader.searchApi}
            thumbApi={reader.thumbApi}
            initialSettings={initialSettings}
            jumpRequest={jumpRequest}
            ttsTextForPage={handleTtsTextForPage}
            bookInfo={bookInfo}
            onOpenStats={handleOpenStatsFromReader}
          />
        ) : screen === "library" ? (
          <Library
            localBooks={localBooks}
            history={history}
            opdsPaths={opdsPaths}
            continueBook={continueBook}
            onOpenLocal={(b, startPage) => void openLocal(b, startPage)}
            onPickFile={() => void pickFile()}
            onPickFolder={() => void pickFolder()}
            onResume={(h) => void resume(h)}
            onOpenSources={() => setScreen("sources")}
            onRelink={(h) => void relink(h)}
            onRemoveHistory={(id) => {
              void api.historyDelete(id).then(() => reloadHistory());
            }}
          />
        ) : screen === "folders" ? (
          <FolderTree
            roots={localFolders}
            history={history}
            onAddFolder={() => void pickFolder()}
            onRemoveFolder={(f) => void dropFolder(f)}
            onOpenLocal={(b) => void openLocal(b)}
          />
        ) : screen === "stats" ? (
          <StatsView
            summary={statsSummary}
            perBook={statsPerBook}
            history={history}
            onResume={(id) => void resumeById(id)}
          />
        ) : (
          <SourcesView
            localFolders={localFolders}
            localCount={localBooks.length}
            onPickFolder={() => void pickFolder()}
            onOpenTelegramBook={(f, c) => void openTelegram(f, c)}
            onOpenDownloaded={(path) => openDownloaded(path)}
          />
        )}
      </div>

      {settingsOpen && (
        <>
          <div className="scrim" onClick={() => setSettingsOpen(false)} />
          <aside className="sheet" role="dialog" aria-label="Cài đặt">
            <div className="sheet-head">
              <h2>Cài đặt</h2>
              <button className="x" onClick={() => setSettingsOpen(false)} aria-label="Đóng">
                ✕
              </button>
            </div>
            <div className="sheet-body">
              <p className="mgroup">Đọc sách</p>
              <div className="settings-row">
                <span className="sr-label">
                  <span className="t">Manga phải → trái (mặc định)</span>
                  <br />
                  <span className="d">
                    Áp dụng cho sách chưa có cài đặt riêng. Truyện tranh
                    (CBZ/CBR) thì mặc định đã bật RTL khi mở.
                  </span>
                </span>
                <button
                  className={`switch${rtl ? " on" : ""}`}
                  role="switch"
                  aria-checked={rtl}
                  aria-label="Manga phải sang trái mặc định"
                  onClick={() => setRtl((v) => !v)}
                />
              </div>
              <p className="mgroup">Cập nhật</p>
              <UpdateBanner />
              <p className="mgroup">Giới thiệu</p>
              <div className="settings-row">
                <span className="sr-label">
                  <span className="t">Mio Reader v{APP_VERSION}</span>
                  <br />
                  <span className="d">
                    Đọc sách &amp; truyện trên PC — đọc trực tiếp từ ổ cứng,
                    không nhân bản file. Lịch sử &amp; thống kê chỉ lưu trên
                    máy này.
                  </span>
                </span>
              </div>
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
