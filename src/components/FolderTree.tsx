import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import type { BookMeta, FolderEntry, HistoryEntry } from "../types";
import { historyForLocalBook, normProgress01 } from "../lib/shelfState";

/**
 * Màn "Thư mục" (v0.3.3): duyệt thư mục truyện theo từng tầng như cây
 * thư mục trong Explorer — thư mục con trước, rồi tới file sách trong
 * thư mục đó. v0.3.21: nhiều thư mục gốc — tầng trên cùng là danh sách
 * gốc, bấm vào gốc nào duyệt gốc đó, thêm/bỏ gốc ngay tại đây (bỏ chỉ
 * bỏ khỏi app, file + lịch sử giữ nguyên).
 */

function formatSize(bytes: number): string {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function baseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export default function FolderTree({
  roots,
  history,
  onAddFolder,
  onRemoveFolder,
  onOpenLocal,
}: {
  /** Danh sách thư mục gốc trên máy (v0.3.21). */
  roots: string[];
  /** Lịch sử đọc để hiện tiến độ từng truyện trong thư mục (v0.3.19). */
  history: HistoryEntry[];
  onAddFolder: () => void;
  onRemoveFolder: (folder: string) => void;
  onOpenLocal: (meta: BookMeta) => void;
}) {
  // Đang duyệt gốc nào; null = đang ở danh sách gốc. Chỉ 1 gốc thì vào
  // thẳng như trước, khỏi thêm 1 cú bấm.
  const [root, setRoot] = useState<string | null>(
    roots.length === 1 ? roots[0]! : null,
  );
  const [path, setPath] = useState<string | null>(
    roots.length === 1 ? roots[0]! : null,
  );
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevRootsLenRef = useRef(roots.length);

  useEffect(() => {
    const prevLen = prevRootsLenRef.current;
    prevRootsLenRef.current = roots.length;
    // Gốc đang duyệt vừa bị bỏ -> về danh sách gốc.
    if (root && !roots.includes(root)) {
      setRoot(null);
      setPath(null);
      return;
    }
    // Vừa thêm gốc đầu tiên -> vào thẳng gốc đó.
    if (!root && prevLen === 0 && roots.length === 1) {
      setRoot(roots[0]!);
      setPath(roots[0]!);
    }
  }, [roots, root]);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .listFolder(path)
      .then((list) => {
        if (alive) setEntries(list);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [path]);

  // Breadcrumb: gốc -> ... -> thư mục hiện tại.
  const crumbs = useMemo(() => {
    if (!root || !path) return [];
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const r = norm(root);
    const c = norm(path);
    if (c === r) return [{ label: baseName(r), path: r }];
    const rel = c.startsWith(r + "/") ? c.slice(r.length + 1) : c;
    const segs = rel.split("/").filter(Boolean);
    const out = [{ label: baseName(r), path: r }];
    let acc = r;
    for (const s of segs) {
      acc += "/" + s;
      out.push({ label: s, path: acc });
    }
    return out;
  }, [root, path]);

  const goUp = useCallback(() => {
    if (!path || !root) return;
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    // Ở tầng gốc: lên nữa là về danh sách thư mục gốc.
    if (norm(path) === norm(root)) {
      setRoot(null);
      setPath(null);
      return;
    }
    const parent = norm(path).split("/").slice(0, -1).join("/") || root;
    setPath(parent);
  }, [path, root]);

  const header = (
    <div className="ft-head">
      <h1>Thư mục</h1>
      <button className="btn" onClick={onAddFolder}>
        Thêm thư mục
      </button>
    </div>
  );

  // Danh sách thư mục gốc.
  if (!root) {
    return (
      <div className="ft-wrap">
        {header}
        {roots.length === 0 ? (
          <>
            <p className="ft-empty">
              Chưa chọn thư mục truyện. Thêm thư mục gốc (ví dụ: Truyện
              tranh), rồi duyệt từng tầng thư mục con để mở sách. Thêm bao
              nhiêu gốc cũng được.
            </p>
            <button className="btn" onClick={onAddFolder}>
              Thêm thư mục truyện
            </button>
          </>
        ) : (
          <div className="ft-list">
            <div className="ft-group">Thư mục gốc · {roots.length}</div>
            {roots.map((r) => (
              <div key={r} className="ft-row ft-root">
                <button
                  className="ft-root-main"
                  onClick={() => {
                    setRoot(r);
                    setPath(r);
                  }}
                >
                  <span className="ft-ico">📁</span>
                  <span className="ft-root-text">
                    <span className="ft-name">{baseName(r)}</span>
                    <span className="ft-root-path">{r}</span>
                  </span>
                  <span className="ft-go">›</span>
                </button>
                <button
                  className="ft-root-remove"
                  title="Bỏ khỏi danh sách (không xóa file, không mất lịch sử)"
                  aria-label={`Bỏ thư mục gốc ${baseName(r)} khỏi danh sách`}
                  onClick={() => onRemoveFolder(r)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const folders = entries.filter((e) => e.is_folder);
  const books = entries.filter((e) => !e.is_folder);

  return (
    <div className="ft-wrap">
      {header}

      <div className="ft-crumbs">
        <button className="ft-up" onClick={goUp} aria-label="Lên 1 tầng">
          ← Lên
        </button>
        {crumbs.map((c, i) => (
          <span key={c.path}>
            {i > 0 && <span className="ft-sep">/</span>}
            {i === crumbs.length - 1 ? (
              <span className="ft-crumb-now">{c.label}</span>
            ) : (
              <button className="ft-crumb" onClick={() => setPath(c.path)}>
                {c.label}
              </button>
            )}
          </span>
        ))}
      </div>

      {loading ? (
        <p className="ft-empty">Đang liệt kê…</p>
      ) : error ? (
        <p className="ft-empty">Không mở được thư mục này: {error}</p>
      ) : entries.length === 0 ? (
        <p className="ft-empty">Thư mục này trống (không có thư mục con hay sách).</p>
      ) : (
        <div className="ft-list">
          {folders.length > 0 && (
            <div className="ft-group">Thư mục · {folders.length}</div>
          )}
          {folders.map((f) => (
            <button
              key={f.path}
              className="ft-row ft-folder"
              onClick={() => setPath(f.path)}
            >
              <span className="ft-ico">📁</span>
              <span className="ft-name">{f.name}</span>
              <span className="ft-go">›</span>
            </button>
          ))}
          {books.length > 0 && (
            <div className="ft-group">Sách · {books.length}</div>
          )}
          {books.map((b) => {
            const h = b.meta ? historyForLocalBook(b.meta, history) : undefined;
            const pct = h ? Math.round(normProgress01(h.percent) * 100) : 0;
            const showProgress =
              !!h && (h.status === "done" || h.current_page > 0 || pct > 0);
            return (
              <button
                key={b.path}
                className="ft-row ft-book"
                onClick={() => b.meta && onOpenLocal(b.meta)}
              >
                <span className="ft-badge">{(b.meta?.format ?? "?").toUpperCase()}</span>
                <span className="ft-name">{b.name}</span>
                {showProgress ? (
                  <span className="ft-progress">
                    <span className="ft-progress-label">
                      {h!.status === "done"
                        ? "Đã đọc xong"
                        : `Đang đọc · ${pct}%`}
                    </span>
                    <span className="ft-progress-bar">
                      <i style={{ width: `${h!.status === "done" ? 100 : pct}%` }} />
                    </span>
                  </span>
                ) : null}
                <span className="ft-size">
                  {b.meta ? formatSize(b.meta.size) : ""}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
