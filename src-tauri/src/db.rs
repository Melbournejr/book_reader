use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::path::Path;

/// Chuẩn hóa đường dẫn làm khóa danh tính sách (v0.3.20): thống nhất dấu
/// gạch chéo, gộp gạch lặp, bỏ gạch cuối, không phân biệt hoa/thường.
/// Khớp normBookPath phía frontend.
pub fn canonical_path_key(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut last_slash = false;
    for ch in path.trim().chars() {
        let c = if ch == '\\' { '/' } else { ch };
        if c == '/' {
            if last_slash {
                continue;
            }
            last_slash = true;
        } else {
            last_slash = false;
        }
        out.push(c);
    }
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out.to_lowercase()
}

/// id sách local từ đường dẫn đã chuẩn hóa.
pub fn local_id_for_path(path: &str) -> String {
    let mut h = Sha256::new();
    h.update(canonical_path_key(path).as_bytes());
    format!("local:{:x}", h.finalize())
}

/// Khởi tạo SQLite local. File DB nằm trong thư mục dữ liệu của app
/// (Windows: %APPDATA%\vn.thien.doc-sach\), chỉ chứa metadata + vị trí đọc.
pub fn init(path: &Path) -> Result<(), String> {
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS history (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,          -- 'local' | 'telegram'
            path TEXT,                      -- đường dẫn local, null nếu nguồn Telegram
            telegram_file_id TEXT,          -- file_id Telegram, null nếu local
            telegram_msg_id INTEGER,
            title TEXT NOT NULL,
            format TEXT NOT NULL,           -- cbz | epub | pdf | mobi
            current_page INTEGER NOT NULL DEFAULT 0,
            total_pages INTEGER NOT NULL DEFAULT 0,
            chapter TEXT,
            percent REAL NOT NULL DEFAULT 0,
            last_read INTEGER NOT NULL,     -- epoch ms
            status TEXT NOT NULL DEFAULT 'reading' -- reading | done
        );
        CREATE TABLE IF NOT EXISTS bookmarks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            book_id TEXT NOT NULL,
            page INTEGER NOT NULL,
            chapter TEXT,
            note TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS highlights (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            book_id TEXT NOT NULL,
            page INTEGER NOT NULL,       -- chỉ số chương/trang (EPUB/MOBI)
            chapter TEXT,                -- tên chương lúc gạch, để hiển thị
            color TEXT NOT NULL DEFAULT 'yellow',
            text TEXT NOT NULL,          -- đoạn chữ đã gạch
            note TEXT,                   -- ghi chú kèm theo (tùy chọn)
            start_off INTEGER NOT NULL DEFAULT 0, -- vị trí bắt đầu trong text chương
            end_off INTEGER NOT NULL DEFAULT 0,   -- vị trí kết thúc trong text chương
            created_at INTEGER NOT NULL
        );
        -- P2: thống kê đọc — mỗi dòng là 1 phiên đọc (mở sách -> đóng sách).
        -- Ghi khi đóng sách: giây đọc, số trang lật được, có đọc hết sách không.
        -- Không có cột ngày riêng: ngày tính từ started_at (epoch ms).
        CREATE TABLE IF NOT EXISTS reading_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            book_id TEXT NOT NULL,
            started_at INTEGER NOT NULL, -- epoch ms lúc mở sách
            ended_at INTEGER NOT NULL,   -- epoch ms lúc đóng sách
            seconds INTEGER NOT NULL DEFAULT 0,
            pages_read INTEGER NOT NULL DEFAULT 0,
            finished INTEGER NOT NULL DEFAULT 0 -- 1 = phiên này đọc tới trang cuối
        );
        CREATE INDEX IF NOT EXISTS idx_history_last_read ON history(last_read DESC);
        CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id);
        CREATE INDEX IF NOT EXISTS idx_highlights_book ON highlights(book_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_book ON reading_sessions(book_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_started ON reading_sessions(started_at);
        -- v0.3.20: cài đặt riêng từng cuốn khóa theo đường dẫn chuẩn hóa,
        -- tách khỏi history (trước đây nằm trong history.settings khóa theo
        -- id nguyên văn, mở khác lối là mất, dòng chưa tạo là lưu hụt).
        CREATE TABLE IF NOT EXISTS book_settings (
            key TEXT PRIMARY KEY,          -- normBookPath(path) | 'tg:<file_id>'
            settings TEXT NOT NULL,        -- JSON ReaderSettings
            updated_at INTEGER NOT NULL DEFAULT 0
        );",
    )
    .map_err(|e| e.to_string())?;
    // Cột settings (JSON: zoom/fit/crop/2-trang...) thêm sau cho DB đã tạo
    // từ bản trước — ALTER lỗi nếu cột đã có thì bỏ qua, không chặn app.
    let _ = conn.execute("ALTER TABLE history ADD COLUMN settings TEXT", rusqlite::params![]);
    // v0.3.26: đánh dấu đúng trang con — sub (chế độ lật) / frac (cuộn).
    // Dòng cũ NULL = đầu chương. ALTER lỗi nếu cột đã có thì bỏ qua.
    let _ = conn.execute("ALTER TABLE bookmarks ADD COLUMN sub INTEGER", rusqlite::params![]);
    let _ = conn.execute("ALTER TABLE bookmarks ADD COLUMN frac REAL", rusqlite::params![]);
    migrate_canonical_ids(&conn);
    Ok(())
}

/// v0.3.20: di trú id lịch sử sách local sang id tính từ đường dẫn chuẩn
/// hóa. Cùng một cuốn từng bị tách thành nhiều dòng (mở từ kệ/thư mục/lịch
/// sử với chuỗi path lệch nhau) thì gộp lại: giữ dòng đọc gần nhất, chuyển
/// bookmarks/highlights/phiên đọc sang id chuẩn. Chạy mỗi lần mở app nhưng
/// chỉ đụng dòng id chưa chuẩn; lỗi thì bỏ qua, không chặn app.
fn migrate_canonical_ids(conn: &Connection) {
    let rows: Vec<(String, String, i64, Option<String>)> = {
        let mut stmt = match conn.prepare(
            "SELECT id, path, last_read, settings FROM history
             WHERE source = 'local' AND path IS NOT NULL AND path != ''",
        ) {
            Ok(s) => s,
            Err(_) => return,
        };
        let mapped = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        });
        match mapped {
            Ok(it) => it.flatten().collect(),
            Err(_) => return,
        }
    };
    for (old_id, path, last_read, old_settings) in rows {
        let new_id = local_id_for_path(&path);
        if new_id == old_id {
            continue;
        }
        // Dòng đích đã tồn tại (cuốn này từng mở bằng path chuẩn): giữ dòng
        // đọc gần nhất, xóa dòng còn lại sau khi chuyển dữ liệu phụ.
        let existing: Option<(i64, Option<String>)> = conn
            .query_row(
                "SELECT last_read, settings FROM history WHERE id = ?1",
                rusqlite::params![new_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        let _ = conn.execute("BEGIN", []);
        match existing {
            Some((existing_read, existing_settings))
                if existing_read >= last_read =>
            {
                // Giữ cài đặt cũ (chiều đọc...) nếu dòng giữ lại chưa có.
                if existing_settings.is_none() {
                    if let Some(s) = &old_settings {
                        let _ = conn.execute(
                            "UPDATE history SET settings = ?2 WHERE id = ?1",
                            rusqlite::params![new_id, s],
                        );
                    }
                }
                let _ = conn.execute(
                    "DELETE FROM history WHERE id = ?1",
                    rusqlite::params![old_id],
                );
            }
            Some((_, existing_settings)) => {
                if old_settings.is_none() {
                    if let Some(s) = &existing_settings {
                        let _ = conn.execute(
                            "UPDATE history SET settings = ?2 WHERE id = ?1",
                            rusqlite::params![old_id, s],
                        );
                    }
                }
                let _ = conn.execute(
                    "DELETE FROM history WHERE id = ?1",
                    rusqlite::params![new_id],
                );
                let _ = conn.execute(
                    "UPDATE history SET id = ?2 WHERE id = ?1",
                    rusqlite::params![old_id, new_id],
                );
            }
            None => {
                let _ = conn.execute(
                    "UPDATE history SET id = ?2 WHERE id = ?1",
                    rusqlite::params![old_id, new_id],
                );
            }
        }
        for table in ["bookmarks", "highlights", "reading_sessions"] {
            let _ = conn.execute(
                &format!("UPDATE {table} SET book_id = ?2 WHERE book_id = ?1"),
                rusqlite::params![old_id, new_id],
            );
        }
        let _ = conn.execute("COMMIT", []);
    }
}

pub fn open(path: &Path) -> Result<Connection, String> {
    Connection::open(path).map_err(|e| e.to_string())
}
