use crate::db;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HistoryEntry {
    pub id: String,
    pub source: String,
    pub path: Option<String>,
    pub telegram_file_id: Option<String>,
    pub telegram_msg_id: Option<i64>,
    pub title: String,
    pub format: String,
    pub current_page: i64,
    pub total_pages: i64,
    pub chapter: Option<String>,
    pub percent: f64,
    pub last_read: i64,
    pub status: String,
    /// Frontend tự kiểm tra: file local còn tồn tại không.
    /// Nếu false -> hiển thị "mất file, chỉ lại đường dẫn".
    pub file_exists: bool,
}

#[derive(Debug, Deserialize)]
pub struct HistorySave {
    pub id: String,
    pub source: String,
    pub path: Option<String>,
    pub telegram_file_id: Option<String>,
    pub telegram_msg_id: Option<i64>,
    pub title: String,
    pub format: String,
    pub current_page: i64,
    pub total_pages: i64,
    pub chapter: Option<String>,
    pub percent: f64,
    pub last_read: i64,
    pub status: String,
}

#[derive(Debug, Deserialize)]
pub struct Bookmark {
    pub book_id: String,
    pub page: i64,
    pub chapter: Option<String>,
    pub note: Option<String>,
    pub created_at: i64,
    /// v0.3.26: trang con trong chương (chế độ lật); None = đầu chương.
    #[serde(default)]
    pub sub: Option<i64>,
    /// v0.3.26: vị trí cuộn 0..1 (chế độ cuộn); None = đầu chương.
    #[serde(default)]
    pub frac: Option<f64>,
}

pub fn list(db_path: &Path) -> Result<Vec<HistoryEntry>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, source, path, telegram_file_id, telegram_msg_id, title, format,
                    current_page, total_pages, chapter, percent, last_read, status
             FROM history ORDER BY last_read DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let path: Option<String> = r.get(2)?;
            let file_exists = match &path {
                Some(p) => Path::new(p).exists(),
                None => true, // nguồn Telegram: không kiểm tra local
            };
            Ok(HistoryEntry {
                id: r.get(0)?,
                source: r.get(1)?,
                path,
                telegram_file_id: r.get(3)?,
                telegram_msg_id: r.get(4)?,
                title: r.get(5)?,
                format: r.get(6)?,
                current_page: r.get(7)?,
                total_pages: r.get(8)?,
                chapter: r.get(9)?,
                percent: r.get(10)?,
                last_read: r.get(11)?,
                status: r.get(12)?,
                file_exists,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn save(db_path: &Path, e: HistorySave) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "INSERT INTO history
            (id, source, path, telegram_file_id, telegram_msg_id, title, format,
             current_page, total_pages, chapter, percent, last_read, status)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(id) DO UPDATE SET
            current_page = excluded.current_page,
            total_pages = excluded.total_pages,
            chapter = COALESCE(excluded.chapter, history.chapter),
            percent = excluded.percent,
            last_read = excluded.last_read,
            status = excluded.status,
            -- v0.3.19: không bao giờ ghi đè metadata đã có bằng NULL/rỗng
            -- (lỗi cũ: lưu tiến độ lúc lật trang ghi path=NULL, mất đường
            -- dẫn -> Đọc tiếp nhảy sang Nguồn sách, lịch sử mất bìa).
            source = COALESCE(NULLIF(excluded.source, ''), history.source),
            title = COALESCE(NULLIF(excluded.title, ''), history.title),
            format = COALESCE(NULLIF(excluded.format, ''), history.format),
            path = COALESCE(excluded.path, history.path),
            telegram_file_id = COALESCE(excluded.telegram_file_id, history.telegram_file_id),
            telegram_msg_id = COALESCE(excluded.telegram_msg_id, history.telegram_msg_id)",
        rusqlite::params![
            e.id, e.source, e.path, e.telegram_file_id, e.telegram_msg_id, e.title, e.format,
            e.current_page, e.total_pages, e.chapter, e.percent, e.last_read, e.status
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn add_bookmark(db_path: &Path, b: Bookmark) -> Result<(), String> {
    let conn = db::open(db_path)?;
    // v0.3.26: không tạo dòng trùng cùng sách+chương+trang con/mốc cuộn
    // (hồi danh sách hỏng, bấm test nhiều lần sinh Trang 546 x3).
    conn.execute(
        "DELETE FROM bookmarks WHERE book_id = ?1 AND page = ?2
           AND COALESCE(sub, -1) = COALESCE(?3, -1)
           AND COALESCE(CAST(ROUND(frac * 20) AS INTEGER), -1)
               = COALESCE(CAST(ROUND(?4 * 20) AS INTEGER), -1)",
        rusqlite::params![b.book_id, b.page, b.sub, b.frac],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO bookmarks (book_id, page, chapter, note, created_at, sub, frac)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![b.book_id, b.page, b.chapter, b.note, b.created_at, b.sub, b.frac],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Bookmark đã lưu của 1 cuốn, mới nhất trước.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct BookmarkOut {
    pub id: i64,
    pub book_id: String,
    pub page: i64,
    pub chapter: Option<String>,
    pub note: Option<String>,
    pub created_at: i64,
    pub sub: Option<i64>,
    pub frac: Option<f64>,
}

pub fn list_bookmarks(db_path: &Path, book_id: &str) -> Result<Vec<BookmarkOut>, String> {
    let conn = db::open(db_path)?;
    // v0.3.26: gộp trùng cũ tự động, giữ dòng cũ nhất, chỉ cuốn này.
    // Idempotent: chạy lại không đổi gì thêm.
    let _ = conn.execute(
        "DELETE FROM bookmarks WHERE book_id = ?1 AND id NOT IN (
           SELECT MIN(id) FROM bookmarks WHERE book_id = ?1
           GROUP BY page, COALESCE(sub, -1),
                    COALESCE(CAST(ROUND(frac * 20) AS INTEGER), -1))",
        rusqlite::params![book_id],
    );
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, page, chapter, note, created_at, sub, frac
             FROM bookmarks WHERE book_id = ?1
             ORDER BY page ASC, COALESCE(sub, 0) ASC, created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![book_id], |r| {
            Ok(BookmarkOut {
                id: r.get(0)?,
                book_id: r.get(1)?,
                page: r.get(2)?,
                chapter: r.get(3)?,
                note: r.get(4)?,
                created_at: r.get(5)?,
                sub: r.get(6)?,
                frac: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// v0.3.26: xóa toàn bộ đánh dấu của đúng 1 cuốn.
pub fn delete_all_bookmarks(db_path: &Path, book_id: &str) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "DELETE FROM bookmarks WHERE book_id = ?1",
        rusqlite::params![book_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_bookmark(db_path: &Path, id: i64) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute("DELETE FROM bookmarks WHERE id = ?1", rusqlite::params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Số cuốn có ít nhất 1 bookmark (v0.3.0, badge "Đã đánh dấu" ở sidebar).
pub fn bookmarks_book_count(db_path: &Path) -> Result<i64, String> {
    let conn = db::open(db_path)?;
    conn.query_row(
        "SELECT COUNT(DISTINCT book_id) FROM bookmarks",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map_err(|e| e.to_string())
}

// ---------- highlights (gạch chân chữ, EPUB/MOBI) ----------

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Highlight {
    pub id: i64,
    pub book_id: String,
    pub page: i64,
    pub chapter: Option<String>,
    pub color: String,
    pub text: String,
    pub note: Option<String>,
    pub start_off: i64,
    pub end_off: i64,
    pub created_at: i64,
}

#[derive(Debug, Deserialize)]
pub struct HighlightNew {
    pub book_id: String,
    pub page: i64,
    pub chapter: Option<String>,
    pub color: String,
    pub text: String,
    pub note: Option<String>,
    pub start_off: i64,
    pub end_off: i64,
    pub created_at: i64,
}

pub fn add_highlight(db_path: &Path, h: HighlightNew) -> Result<i64, String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "INSERT INTO highlights
            (book_id, page, chapter, color, text, note, start_off, end_off, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        rusqlite::params![
            h.book_id, h.page, h.chapter, h.color, h.text, h.note, h.start_off, h.end_off,
            h.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

pub fn list_highlights(db_path: &Path, book_id: &str) -> Result<Vec<Highlight>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, page, chapter, color, text, note, start_off, end_off, created_at
             FROM highlights WHERE book_id = ?1 ORDER BY page ASC, start_off ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![book_id], |r| {
            Ok(Highlight {
                id: r.get(0)?,
                book_id: r.get(1)?,
                page: r.get(2)?,
                chapter: r.get(3)?,
                color: r.get(4)?,
                text: r.get(5)?,
                note: r.get(6)?,
                start_off: r.get(7)?,
                end_off: r.get(8)?,
                created_at: r.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn delete_highlight(db_path: &Path, id: i64) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute("DELETE FROM highlights WHERE id = ?1", rusqlite::params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- cài đặt riêng từng cuốn (JSON: zoom/fit/crop/2-trang) ----------

/// Lưu JSON settings vào cột history.settings (DB cũ không có cột này
/// thì db::init đã ALTER thêm; nếu vẫn lỗi thì bỏ qua lặng lẽ để không
/// chặn việc đọc sách).
pub fn save_settings(db_path: &Path, book_id: &str, settings: &str) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "UPDATE history SET settings = ?2 WHERE id = ?1",
        rusqlite::params![book_id, settings],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn load_settings(db_path: &Path, book_id: &str) -> Result<Option<String>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare("SELECT settings FROM history WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(rusqlite::params![book_id])
        .map_err(|e| e.to_string())?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let s: Option<String> = row.get(0).map_err(|e| e.to_string())?;
        Ok(s)
    } else {
        Ok(None)
    }
}

/// v0.3.20: cài đặt riêng từng cuốn trong bảng book_settings, khóa theo
/// đường dẫn chuẩn hóa. Lưu kiểu upsert — không phụ thuộc dòng lịch sử đã
/// tồn tại hay chưa (trước đây UPDATE history, dòng chưa tạo là lưu hụt).
#[derive(Debug, Serialize)]
pub struct StoredSettings {
    pub key: String,
    pub settings: String,
}

pub fn save_book_settings(
    db_path: &Path,
    key: &str,
    settings: &str,
    updated_at: i64,
) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "INSERT INTO book_settings (key, settings, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
            settings = excluded.settings,
            updated_at = excluded.updated_at",
        rusqlite::params![key, settings, updated_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_book_settings(db_path: &Path) -> Result<Vec<StoredSettings>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare("SELECT key, settings FROM book_settings")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(StoredSettings {
                key: r.get(0)?,
                settings: r.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// Cài đặt cũ còn trong history.settings (trước v0.3.20), kèm đường dẫn để
/// frontend khớp theo đường dẫn chuẩn hóa + kế thừa cùng thư mục.
pub fn list_legacy_settings(db_path: &Path) -> Result<Vec<StoredSettings>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT path, settings FROM history
             WHERE settings IS NOT NULL AND settings != ''
               AND path IS NOT NULL AND path != ''",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(StoredSettings {
                key: r.get(0)?,
                settings: r.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// File local bị đổi tên / dời chỗ: chỉ lại đường dẫn mới, giữ nguyên lịch sử.
pub fn relink(db_path: &Path, old_id: &str, new_path: &str) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "UPDATE history SET path = ?2 WHERE id = ?1",
        rusqlite::params![old_id, new_path],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete(db_path: &Path, id: &str) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute("DELETE FROM history WHERE id = ?1", rusqlite::params![id])
        .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM bookmarks WHERE book_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM highlights WHERE book_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM reading_sessions WHERE book_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- P2: thống kê đọc ----------

/// 1 phiên đọc, frontend ghi khi đóng sách (xem App.tsx).
#[derive(Debug, Deserialize)]
pub struct StatsSession {
    pub book_id: String,
    pub started_at: i64,
    pub ended_at: i64,
    pub seconds: i64,
    pub pages_read: i64,
    pub finished: i64, // 0 | 1
}

/// Tổng toàn app. `days` là các số ngày riêng biệt đã đọc (ngày UTC =
/// started_at / 86_400_000); frontend tự tính streak từ danh sách này
/// (hàm thuần, test được bằng Node) thay vì Rust tính sẵn.
/// `per_day` (v0.3.0): tổng theo từng ngày, 14 ngày gần nhất, mới nhất
/// trước — phục vụ biểu đồ tuần + so sánh tuần trước của màn Thống kê.
#[derive(Debug, Serialize)]
pub struct StatsSummary {
    pub total_seconds: i64,
    pub total_pages: i64,
    pub total_sessions: i64,
    pub books_finished: i64,
    pub days: Vec<i64>,
    pub per_day: Vec<StatsDay>,
}

/// Tổng đọc của 1 ngày (ngày UTC = started_at / 86_400_000).
#[derive(Debug, Serialize)]
pub struct StatsDay {
    pub day: i64,
    pub seconds: i64,
    pub pages: i64,
}

/// 1 dòng thống kê theo từng cuốn (kể cả cuốn chưa có phiên nào: 0 hết).
#[derive(Debug, Serialize)]
pub struct StatsPerBook {
    pub book_id: String,
    pub title: String,
    pub seconds: i64,
    pub pages: i64,
    pub sessions: i64,
    pub finished: i64, // 0 | 1 — đã từng đọc hết cuốn này chưa
    pub last_read: i64,
}

pub fn record_session(db_path: &Path, s: StatsSession) -> Result<(), String> {
    let conn = db::open(db_path)?;
    conn.execute(
        "INSERT INTO reading_sessions
            (book_id, started_at, ended_at, seconds, pages_read, finished)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            s.book_id, s.started_at, s.ended_at, s.seconds, s.pages_read, s.finished
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn stats_summary(db_path: &Path) -> Result<StatsSummary, String> {
    let conn = db::open(db_path)?;
    let (total_seconds, total_pages, total_sessions, books_finished): (i64, i64, i64, i64) =
        conn.query_row(
            "SELECT COALESCE(SUM(seconds), 0), COALESCE(SUM(pages_read), 0),
                    COUNT(*), COUNT(DISTINCT CASE WHEN finished = 1 THEN book_id END)
             FROM reading_sessions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT CAST(started_at / 86400000 AS INTEGER) AS day
             FROM reading_sessions ORDER BY day DESC",
        )
        .map_err(|e| e.to_string())?;
    let days = stmt
        .query_map([], |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    // Tổng theo từng ngày, 14 ngày gần nhất (v0.3.0, cho biểu đồ tuần).
    let mut stmt2 = conn
        .prepare(
            "SELECT CAST(started_at / 86400000 AS INTEGER) AS day,
                    COALESCE(SUM(seconds), 0), COALESCE(SUM(pages_read), 0)
             FROM reading_sessions
             GROUP BY day ORDER BY day DESC LIMIT 14",
        )
        .map_err(|e| e.to_string())?;
    let per_day = stmt2
        .query_map([], |r| {
            Ok(StatsDay {
                day: r.get(0)?,
                seconds: r.get(1)?,
                pages: r.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(StatsSummary {
        total_seconds,
        total_pages,
        total_sessions,
        books_finished,
        days,
        per_day,
    })
}

pub fn stats_per_book(db_path: &Path) -> Result<Vec<StatsPerBook>, String> {
    let conn = db::open(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT h.id, h.title,
                    COALESCE(SUM(s.seconds), 0), COALESCE(SUM(s.pages_read), 0),
                    COUNT(s.id), COALESCE(MAX(s.finished), 0), h.last_read
             FROM history h
             LEFT JOIN reading_sessions s ON s.book_id = h.id
             GROUP BY h.id ORDER BY h.last_read DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(StatsPerBook {
                book_id: r.get(0)?,
                title: r.get(1)?,
                seconds: r.get(2)?,
                pages: r.get(3)?,
                sessions: r.get(4)?,
                finished: r.get(5)?,
                last_read: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}
