import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BookMeta, HistoryEntry } from "../types";
import { api } from "../lib/api";
import {
  getCachedBookCover,
  loadBookCover,
  rememberBookCover,
  supportsLazyBookCover,
} from "../lib/covers";
import { pageUrl } from "../lib/pageUrl";
import {
  buildLibraryItems,
  normProgress01,
  shelfState,
  type LibraryFilter,
  type LibraryGridItem,
} from "../lib/shelfState";

/** Gradient bìa theo định dạng (theo thiết kế v0.3.0: cv1–cv8). */
function formatGradient(format: string): string {
  switch (format.toLowerCase()) {
    case "epub":
      return "linear-gradient(150deg, #31413a, #1d2925)"; // cv1 xanh lá đậm
    case "pdf":
      return "linear-gradient(150deg, #5d2320, #38120f)"; // cv2 đỏ
    case "mobi":
      return "linear-gradient(150deg, #274156, #16222f)"; // cv3 xanh dương
    case "cbz":
      return "linear-gradient(150deg, #3d2c4e, #241831)"; // cv5 tím
    case "cbr":
      return "linear-gradient(150deg, #6b3418, #42200d)"; // cv6 cam nâu
    default:
      return "linear-gradient(150deg, #4a3a20, #2b2110)"; // cv4 nâu
  }
}

function formatSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Bìa sách: CBZ/PDF/MOBI/EPUB trên máy tải lười trang bìa khi thẻ cuộn tới
 *  (IntersectionObserver, rootMargin 200px) và giữ cache bền cấp ứng dụng để
 *  thoát sách quay về kệ thấy bìa ngay lập tức; lỗi hoặc file có mật khẩu
 *  giữ nguyên bìa gradient + tên sách theo thiết kế. */
export function BookCover({
  title,
  author,
  format,
  path,
  size,
  className,
}: {
  title: string;
  author?: string | null;
  format: string;
  path?: string | null;
  size?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [img, setImg] = useState<string | null>(() =>
    path ? getCachedBookCover(format, path) : null,
  );

  useEffect(() => {
    const fmt = format.toLowerCase();
    if (!path) {
      setImg(null);
      return;
    }
    if (fmt !== "cbz" && !supportsLazyBookCover(fmt)) {
      setImg(null);
      return;
    }
    const cached = getCachedBookCover(fmt, path);
    if (cached) {
      setImg(cached);
      return;
    }
    setImg(null);
    const el = ref.current;
    if (!el) return;
    let alive = true;
    const ac = new AbortController();
    const io = new IntersectionObserver(
      (es) => {
        if (!es.some((e) => e.isIntersecting)) return;
        io.disconnect();
        if (fmt === "cbz") {
          const url = pageUrl("cbz", path, 0);
          rememberBookCover("cbz", path, url);
          setImg(url);
          return;
        }
        void loadBookCover(fmt, path, size, ac.signal).then((url) => {
          if (alive && url) setImg(url);
        });
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => {
      alive = false;
      ac.abort();
      io.disconnect();
    };
  }, [format, path, size]);

  return (
    <div ref={ref} className={className ?? "cover"} style={{ background: formatGradient(format) }}>
      {img ? (
        <img
          src={img}
          alt=""
          decoding="async"
          onError={() => {
            if (format.toLowerCase() !== "cbz" || !path || img.startsWith("data:")) {
              setImg(null);
              return;
            }
            api
              .cbzPage(path, 0)
              .then((p) => {
                rememberBookCover("cbz", path, p.data_url);
                setImg(p.data_url);
              })
              .catch(() => setImg(null));
          }}
        />
      ) : (
        <>
          <div className="cv-title">{title}</div>
          {author ? <div className="cv-author">{author}</div> : null}
        </>
      )}
      <span className="fmt-badge">{format}</span>
    </div>
  );
}

interface Props {
  localBooks: BookMeta[];
  history: HistoryEntry[];
  /** Đường dẫn các file đã tải về qua OPDS (để lọc chip OPDS). */
  opdsPaths: string[];
  continueBook: HistoryEntry | null;
  onOpenLocal: (m: BookMeta, startPage?: number) => void;
  onPickFile: () => void;
  onPickFolder: () => void;
  onResume: (h: HistoryEntry) => void;
  onOpenSources: () => void;
  /** File local bị dời/xóa: chỉ lại đường dẫn mới, giữ nguyên lịch sử. */
  onRelink: (h: HistoryEntry) => void;
  /** Xóa 1 mục khỏi lịch sử đọc (kèm bookmark/gạch chân/phiên của nó). */
  onRemoveHistory: (id: string) => void;
}

/** Thư viện (v0.3.0): thẻ "Tiếp tục đọc" + kệ sách, lọc theo nguồn.
 *  Giữ nguyên bộ lọc + vị trí cuộn của kệ khi mở sách rồi thoát về. */
export default function Library({
  localBooks,
  history,
  opdsPaths,
  continueBook,
  onOpenLocal,
  onPickFile,
  onPickFolder,
  onResume,
  onOpenSources,
  onRelink,
  onRemoveHistory,
}: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<LibraryFilter>(() => shelfState.getFilter());
  const screenRef = useRef<HTMLDivElement>(null);

  const telegramHistory = useMemo(
    () => history.filter((h) => h.source === "telegram"),
    [history],
  );

  const items: LibraryGridItem[] = useMemo(
    () => buildLibraryItems({ filter, query, localBooks, history, opdsPaths }),
    [filter, query, localBooks, history, opdsPaths],
  );

  // Khôi phục vị trí cuộn của bộ lọc hiện tại khi Library mount lại sau khi thoát sách
  // hoặc khi đổi bộ lọc chip.
  useLayoutEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const saved = shelfState.getScroll(filter);
    el.scrollTop = saved;
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            if (screenRef.current) screenRef.current.scrollTop = saved;
          })
        : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [filter, localBooks.length]);

  const saveCurrentScroll = () => {
    const el = screenRef.current;
    if (el) shelfState.setScroll(filter, el.scrollTop);
  };

  const selectFilter = (next: LibraryFilter) => {
    saveCurrentScroll();
    shelfState.setFilter(next);
    setFilter(next);
  };

  const totalCount = localBooks.length + telegramHistory.length;
  const showContinue = continueBook !== null;

  const openItem = (it: LibraryGridItem) => {
    saveCurrentScroll();
    // Nếu đã ghép được BookMeta local trên kệ, mở trực tiếp luôn (không đi vòng
    // qua onResume -> fileMetadata), giữ nguyên trang đang đọc khi mở từ "Đang đọc dở".
    if (it.local) {
      // v0.3.19: mở từ mục lọc nào cũng vào đúng trang đang đọc dở
      // (openLocal tự tra lịch sử); trước đây ngoài "Đang đọc dở" luôn
      // về trang 0 và ghi đè mất tiến độ.
      onOpenLocal(it.local);
      return;
    }
    if (it.history && !it.history.file_exists && it.source === "local") {
      // File bị dời/xóa: bấm vào để chỉ lại đường dẫn, không mở lỗi.
      onRelink(it.history);
      return;
    }
    if (it.history) {
      if (it.history.source === "telegram") onOpenSources();
      else onResume(it.history);
    }
  };

  const chips: { id: LibraryFilter; label: string }[] = [
    { id: "all", label: "Tất cả" },
    { id: "local", label: "Máy này" },
    { id: "telegram", label: "Telegram" },
    { id: "opds", label: "OPDS" },
    { id: "comic", label: "Truyện tranh" },
    { id: "reading", label: "Đang đọc dở" },
  ];

  return (
    <div
      className="screen"
      ref={screenRef}
      onScroll={(e) => shelfState.setScroll(filter, e.currentTarget.scrollTop)}
    >
      <div className="screen-head">
        <h1>Thư viện</h1>
        <span className="sub">
          {totalCount} cuốn · {localBooks.length} trên máy này
          {telegramHistory.length > 0 ? ` · ${telegramHistory.length} từ Telegram` : ""}
        </span>
        <div className="spacer" />
        <div className="searchbox">
          <span className="sicon">⌕</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm tên sách…"
            aria-label="Tìm tên sách"
          />
        </div>
        <button onClick={onPickFile}>+ Mở 1 file</button>
        <button onClick={onPickFolder}>Thêm thư mục</button>
      </div>

      <div className="chips">
        {chips.map((c) => (
          <button
            key={c.id}
            className={`chip${filter === c.id ? " active" : ""}`}
            onClick={() => selectFilter(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>

      {showContinue && (
        <div className="continue-card">
          <div className="cc-body">
            <p className="cc-label">Tiếp tục đọc</p>
            <h2>{continueBook.title}</h2>
            <p className="cc-meta">
              Trang {continueBook.current_page + 1}
              {continueBook.total_pages > 0 ? ` / ${continueBook.total_pages}` : ""}
              {continueBook.chapter ? ` · ${continueBook.chapter}` : ""}
              {` · ${Math.round(normProgress01(continueBook.percent) * 100)}%`}
            </p>
            <div className="cc-progress">
              <i style={{ width: `${Math.round(normProgress01(continueBook.percent) * 100)}%` }} />
            </div>
            <div className="cc-actions">
              <button
                className="btn-read"
                onClick={() => {
                  saveCurrentScroll();
                  onResume(continueBook);
                }}
              >
                Đọc tiếp →
              </button>
              <button className="ghost" onClick={() => onRemoveHistory(continueBook.id)}>
                Bỏ khỏi Đang đọc
              </button>
            </div>
          </div>
          <BookCover
            title={continueBook.title}
            format={continueBook.format}
            path={continueBook.source === "telegram" ? null : continueBook.path}
            size={
              continueBook.path
                ? localBooks.find((m) => m.path === continueBook.path)?.size
                : undefined
            }
            className="cc-cover"
          />
        </div>
      )}

      <p className="section-title">Trên kệ</p>
      {items.length === 0 ? (
        <div className="empty-note">
          {filter === "telegram"
            ? "Chưa có sách nào từ Telegram. Mở màn Nguồn sách để đăng nhập Telegram rồi tải truyện về."
            : filter === "opds"
              ? "Chưa có sách nào tải qua OPDS. Mở màn Nguồn sách → OPDS để duyệt catalogue."
              : localBooks.length === 0
                ? "Chưa có sách nào. Bấm “Mở 1 file” hoặc “Thêm thư mục” để đưa sách vào kệ."
                : "Không tìm thấy sách nào khớp."}
        </div>
      ) : (
        <div className="book-grid">
          {items.map((it) => (
            <button key={it.key} className="book-card" onClick={() => openItem(it)}>
              <BookCover
                title={it.title}
                author={it.author}
                format={it.format}
                path={it.source === "telegram" ? null : it.path}
                size={it.size}
              />
              <div className="bk-title">{it.title}</div>
              <div className="bk-meta">
                {it.format.toUpperCase()}
                {it.size > 0 ? ` · ${formatSize(it.size)}` : ""}
                {it.source === "telegram" ? " · Telegram" : ""}
                {it.history && !it.history.file_exists && it.source === "local"
                  ? " · ⚠ Mất file — bấm để chỉ lại"
                  : ""}
              </div>
              {it.progress !== null && it.progress > 0 && (
                <div className="bk-progress">
                  <i style={{ width: `${Math.round(it.progress * 100)}%` }} />
                </div>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
