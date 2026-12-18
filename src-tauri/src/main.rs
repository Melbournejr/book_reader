#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, State};
use zip::ZipArchive;

mod db;
mod epub;
mod history;

use history::{
    Bookmark, BookmarkOut, Highlight, HighlightNew, HistoryEntry, HistorySave, StatsPerBook,
    StatsSession, StatsSummary,
};

// ---------- types ----------

#[derive(Debug, Serialize)]
pub struct BookMeta {
    pub path: String,
    pub name: String,
    pub format: String, // cbz | cbr | epub | pdf | mobi | azw3
    pub size: u64,
    pub modified: i64,
    pub id: String, // "local:<sha256(path)>"
}

#[derive(Debug, Serialize)]
pub struct CbzPage {
    pub name: String,
    pub index: usize,
    pub total: usize,
    pub data_url: String,
}

const MOBI_SLICE_CACHE_MAX_ENTRIES: usize = 32;
const MOBI_SLICE_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;

pub struct MobiSliceEntry {
    pub key: (String, u64, u64),
    pub bytes: Vec<u8>,
    pub mime: &'static str,
}

/// Cache LRU nhỏ (tối đa 32 lát / 32 MB) cho lát ảnh MOBI gần đây để lật trang
/// và nhiều lát CurlLeaf cùng đọc 1 ảnh không phải mở file + đọc đĩa lặp lại.
#[derive(Default)]
pub struct MobiSliceCache {
    pub entries: VecDeque<MobiSliceEntry>,
    pub total_bytes: usize,
}

impl MobiSliceCache {
    pub fn get(&mut self, path: &str, offset: u64, length: u64) -> Option<(Vec<u8>, &'static str)> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.key.1 == offset && e.key.2 == length && e.key.0 == path)?;
        let entry = self.entries.remove(pos)?;
        let res = (entry.bytes.clone(), entry.mime);
        self.entries.push_back(entry);
        Some(res)
    }

    pub fn insert(
        &mut self,
        path: String,
        offset: u64,
        length: u64,
        bytes: Vec<u8>,
        mime: &'static str,
    ) {
        if bytes.len() > MOBI_SLICE_CACHE_MAX_BYTES / 2 {
            return;
        }
        if let Some(pos) = self
            .entries
            .iter()
            .position(|e| e.key.1 == offset && e.key.2 == length && e.key.0 == path)
        {
            if let Some(old) = self.entries.remove(pos) {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes.len());
            }
        }
        while self.entries.len() >= MOBI_SLICE_CACHE_MAX_ENTRIES
            || self.total_bytes + bytes.len() > MOBI_SLICE_CACHE_MAX_BYTES
        {
            let Some(evicted) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes.len());
        }
        self.total_bytes += bytes.len();
        self.entries.push_back(MobiSliceEntry {
            key: (path, offset, length),
            bytes,
            mime,
        });
    }
}

pub struct AppState {
    pub db_path: Mutex<PathBuf>,
    /// Cache chỉ mục CBZ theo đường dẫn (xem cbz_entries): đọc 1 lần rồi
    /// dùng lại cho mọi trang, tránh quét lại cả file mỗi lần lật trang.
    pub cbz_cache: Mutex<HashMap<String, CbzIndexCache>>,
    /// Cache LRU các lát ảnh MOBI vừa đọc gần đây (theo path + offset + length).
    pub mobi_slice_cache: Mutex<MobiSliceCache>,
    /// Giữ mở handle file MOBI gần nhất để tránh `File::open` lặp lại mỗi ảnh.
    pub mobi_file: Mutex<Option<(String, File)>>,
    /// Giữ mở ZIP của EPUB gần nhất (path, size, mtime, archive) — v0.3.25.
    pub epub_zip: Mutex<Option<(String, u64, u64, ZipArchive<File>)>>,
}

/// Chỉ mục CBZ đã sắp xếp tự nhiên: (chỉ số trong ZIP, tên file).
/// Khóa theo (kích thước, thời gian sửa) — file đổi thì đọc lại.
pub struct CbzIndexCache {
    pub size: u64,
    pub modified: u64,
    pub entries: Vec<(usize, String)>,
}

const IMAGE_EXTS: [&str; 6] = ["jpg", "jpeg", "png", "webp", "gif", "avif"];
const BOOK_EXTS: [&str; 7] = ["cbz", "zip", "cbr", "rar", "epub", "pdf", "mobi"];
// azw3 xử lý như mobi
const BOOK_EXTS2: [&str; 1] = ["azw3"];

fn ext_of(p: &Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
}

fn local_id(path: &str) -> String {
    // v0.3.20: băm đường dẫn ĐÃ CHUẨN HÓA (thống nhất dấu gạch, hoa/thường,
    // bỏ gạch cuối) — mở cùng một cuốn từ kệ/thư mục/lịch sử/chọn file đều
    // ra cùng một id. Trước đây băm chuỗi nguyên văn nên lệch dấu gạch là
    // thành "cuốn khác", mất cài đặt + tách lịch sử. DB cũ được db::init
    // di trú id theo cùng chuẩn này.
    db::local_id_for_path(path)
}

fn is_book(p: &Path) -> bool {
    let e = ext_of(p);
    BOOK_EXTS.contains(&e.as_str()) || BOOK_EXTS2.contains(&e.as_str())
}

fn book_format(p: &Path) -> String {
    match ext_of(p).as_str() {
        "zip" => "cbz".to_string(), // ZIP chứa ảnh = CBZ
        "rar" => "cbr".to_string(),
        "azw3" => "mobi".to_string(),
        other => other.to_string(),
    }
}

// ---------- dialog ----------

#[tauri::command]
fn pick_file_app(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .add_filter("Sách / truyện", &["cbz", "zip", "cbr", "epub", "pdf", "mobi", "azw3"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn pick_folder_app(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
}

// ---------- metadata / list ----------

#[tauri::command]
fn file_metadata(path: String) -> Result<BookMeta, String> {
    let p = Path::new(&path);
    let m = std::fs::metadata(p).map_err(|e| e.to_string())?;
    let modified = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok(BookMeta {
        id: local_id(&path),
        name: p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        format: book_format(p),
        size: m.len(),
        modified,
        path,
    })
}

/// Liệt kê sách trong 1 thư mục (đệ quy, tối đa 2000 file).
/// CHỈ đọc metadata — KHÔNG copy file nào.
#[tauri::command]
fn list_books(folder: String) -> Result<Vec<BookMeta>, String> {
    let mut out = Vec::new();
    let mut stack = vec![PathBuf::from(folder)];
    let mut seen = HashSet::new();
    while let Some(dir) = stack.pop() {
        let rd = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
            } else if is_book(&p) && seen.insert(p.clone()) {
                if let Ok(meta) = file_metadata(p.to_string_lossy().to_string()) {
                    out.push(meta);
                    if out.len() >= 2000 {
                        return Ok(out);
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// Một mục trong cây thư mục: thư mục con hoặc 1 file sách.
#[derive(Debug, Serialize)]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
    pub is_folder: bool,
    pub meta: Option<BookMeta>,
}

/// Liệt kê con TRỰC TIẾP của 1 thư mục (không đệ quy): thư mục con trước,
/// rồi tới file sách — mỗi nhóm sắp theo tên.
#[tauri::command]
fn list_folder(path: String) -> Result<Vec<FolderEntry>, String> {
    let rd = std::fs::read_dir(&path).map_err(|e| e.to_string())?;
    let mut folders: Vec<FolderEntry> = Vec::new();
    let mut books: Vec<FolderEntry> = Vec::new();
    for ent in rd.flatten() {
        let p = ent.path();
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            folders.push(FolderEntry {
                name,
                path: p.to_string_lossy().to_string(),
                is_folder: true,
                meta: None,
            });
        } else if is_book(&p) {
            if let Ok(meta) = file_metadata(p.to_string_lossy().to_string()) {
                books.push(FolderEntry {
                    name,
                    path: meta.path.clone(),
                    is_folder: false,
                    meta: Some(meta),
                });
            }
        }
    }
    folders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    books.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    folders.extend(books);
    Ok(folders)
}

// ---------- CBZ: đọc lười từng trang ----------

fn scan_cbz_entries(path: &str) -> Result<Vec<(usize, String)>, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(f).map_err(|e| e.to_string())?;
    let mut entries: Vec<(usize, String)> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| (i, f.name().to_string())))
        .filter(|(_, n)| {
            let lower = n.to_lowercase();
            IMAGE_EXTS.iter().any(|e| lower.ends_with(e))
                && !lower.contains("__macosx")
                && !lower.ends_with("comicinfo.xml")
        })
        .collect();
    entries.sort_by(|a, b| natural_cmp(&a.1, &b.1));
    Ok(entries)
}

fn read_cbz_entry(path: &str, archive_idx: usize) -> Result<Vec<u8>, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(f).map_err(|e| e.to_string())?;
    let mut entry = zip.by_index(archive_idx).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn cbz_entries(state: &AppState, path: &str) -> Result<Vec<(usize, String)>, String> {
    let m = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let size = m.len();
    let modified = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    {
        let cache = state.cbz_cache.lock().map_err(|e| e.to_string())?;
        if let Some(c) = cache.get(path) {
            if c.size == size && c.modified == modified {
                return Ok(c.entries.clone());
            }
        }
    }
    let entries = scan_cbz_entries(path)?;
    {
        let mut cache = state.cbz_cache.lock().map_err(|e| e.to_string())?;
        if cache.len() >= 12 {
            if let Some(k) = cache.keys().next().cloned() {
                cache.remove(&k);
            }
        }
        cache.insert(
            path.to_string(),
            CbzIndexCache {
                size,
                modified,
                entries: entries.clone(),
            },
        );
    }
    Ok(entries)
}

#[tauri::command]
fn cbz_index(state: State<AppState>, path: String) -> Result<Vec<String>, String> {
    Ok(cbz_entries(&state, &path)?
        .into_iter()
        .map(|(_, n)| n)
        .collect())
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut ai, mut bi) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (ai.peek(), bi.peek()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(&ac), Some(&bc)) => {
                if ac.is_ascii_digit() && bc.is_ascii_digit() {
                    let an: String = ai.by_ref().take_while(|c| c.is_ascii_digit()).collect();
                    let bn: String = bi.by_ref().take_while(|c| c.is_ascii_digit()).collect();
                    let (av, bv) = (
                        an.parse::<u64>().unwrap_or(0),
                        bn.parse::<u64>().unwrap_or(0),
                    );
                    match av.cmp(&bv) {
                        std::cmp::Ordering::Equal => continue,
                        o => return o,
                    }
                }
                match ac.cmp(&bc) {
                    std::cmp::Ordering::Equal => {
                        ai.next();
                        bi.next();
                    }
                    o => return o,
                }
            }
        }
    }
}

#[tauri::command]
fn cbz_page(state: State<AppState>, path: String, index: usize) -> Result<CbzPage, String> {
    let entries = cbz_entries(&state, &path)?;
    let total = entries.len();
    let (archive_idx, name) = entries
        .get(index)
        .ok_or("Trang không tồn tại")?
        .clone();
    drop(entries);
    let buf = read_cbz_entry(&path, archive_idx)?;
    let mime = sniff_image_mime(&buf, &name);
    Ok(CbzPage {
        data_url: format!("data:{};base64,{}", mime, B64.encode(&buf)),
        name,
        index,
        total,
    })
}

#[tauri::command]
fn read_range(path: String, offset: u64, length: u64) -> Result<String, String> {
    if length == 0 {
        return Ok(String::new());
    }
    let mut f = File::open(&path).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(length.min(16 * 1024 * 1024) as usize);
    f.take(length).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(B64.encode(&buf))
}

// ---------- EPUB: chỉ đọc trong RAM ----------

#[tauri::command]
fn epub_toc(path: String) -> Result<Vec<epub::Chapter>, String> {
    epub::toc(&path)
}

/// Đọc entry EPUB qua archive giữ mở trong AppState (khóa path+size+mtime,
/// file đổi thì mở lại). Không có state thì đọc thẳng như cũ.
fn read_epub_entry(
    state: Option<&AppState>,
    path: &str,
    name: &str,
) -> Result<Vec<u8>, String> {
    let Some(st) = state else {
        return epub::read_entry(path, name);
    };
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let size = meta.len();
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut guard = st.epub_zip.lock().unwrap();
    let fresh = matches!(
        guard.as_ref(),
        Some((p, s, m, _)) if p == path && *s == size && *m == modified
    );
    if !fresh {
        let f = File::open(path).map_err(|e| e.to_string())?;
        let zip = ZipArchive::new(f).map_err(|e| e.to_string())?;
        *guard = Some((path.to_string(), size, modified, zip));
    }
    let (_, _, _, zip) = guard.as_mut().unwrap();
    epub::read_entry_from(zip, name)
}

#[tauri::command]
fn epub_chapter(
    state: State<AppState>,
    path: String,
    href: String,
) -> Result<String, String> {
    let bytes = read_epub_entry(Some(&state), &path, &href)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

// ---------- history (SQLite, xem history.rs) ----------

#[tauri::command]
fn history_list(state: State<AppState>) -> Result<Vec<HistoryEntry>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::list(&p)
}

#[tauri::command]
fn history_save(state: State<AppState>, entry: HistorySave) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::save(&p, entry)
}

#[tauri::command]
fn history_bookmark(state: State<AppState>, b: Bookmark) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::add_bookmark(&p, b)
}

#[tauri::command]
fn bookmarks_list(state: State<AppState>, book_id: String) -> Result<Vec<BookmarkOut>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::list_bookmarks(&p, &book_id)
}

#[tauri::command]
fn bookmark_delete(state: State<AppState>, id: i64) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::delete_bookmark(&p, id)
}

#[tauri::command]
fn bookmarks_delete_all(state: State<AppState>, book_id: String) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::delete_all_bookmarks(&p, &book_id)
}

#[tauri::command]
fn bookmarks_book_count(state: State<AppState>) -> Result<i64, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::bookmarks_book_count(&p)
}

#[tauri::command]
fn highlight_add(state: State<AppState>, h: HighlightNew) -> Result<i64, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::add_highlight(&p, h)
}

#[tauri::command]
fn highlights_list(state: State<AppState>, book_id: String) -> Result<Vec<Highlight>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::list_highlights(&p, &book_id)
}

#[tauri::command]
fn highlight_delete(state: State<AppState>, id: i64) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::delete_highlight(&p, id)
}

#[tauri::command]
fn history_settings_get(state: State<AppState>, book_id: String) -> Result<Option<String>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::load_settings(&p, &book_id)
}

#[tauri::command]
fn history_settings_save(
    state: State<AppState>,
    book_id: String,
    settings: String,
) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::save_settings(&p, &book_id, &settings)
}

// v0.3.20: cài đặt riêng từng cuốn khóa theo đường dẫn chuẩn hóa (bảng
// book_settings), lưu upsert không phụ thuộc dòng lịch sử.
#[tauri::command]
fn book_settings_save(
    state: State<AppState>,
    key: String,
    settings: String,
) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    history::save_book_settings(&p, &key, &settings, now)
}

#[tauri::command]
fn book_settings_list(
    state: State<AppState>,
) -> Result<Vec<history::StoredSettings>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::list_book_settings(&p)
}

#[tauri::command]
fn history_settings_legacy(
    state: State<AppState>,
) -> Result<Vec<history::StoredSettings>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::list_legacy_settings(&p)
}

/// v0.3.20: cờ chiều đọc file tự khai trong metadata, nếu có.
/// EPUB: thuộc tính page-progression-direction trong OPF (rtl/ltr).
/// CBZ: ComicInfo.xml <Manga>YesAndRightToLeft</Manga>.
/// Không có cờ -> None (frontend kế thừa cùng thư mục hoặc hỏi 1 lần).
#[tauri::command]
fn book_direction_hint(path: String, format: String) -> Option<bool> {
    let f = File::open(&path).ok()?;
    let mut zip = ZipArchive::new(f).ok()?;
    match format.to_lowercase().as_str() {
        "cbz" | "zip" => {
            let mut entry = zip.by_name("ComicInfo.xml").ok()?;
            let mut text = String::new();
            entry.read_to_string(&mut text).ok()?;
            if text.contains("YesAndRightToLeft") {
                Some(true)
            } else if text.contains("<Manga>") {
                Some(false)
            } else {
                None
            }
        }
        "epub" => {
            let mut container = String::new();
            zip.by_name("META-INF/container.xml")
                .ok()?
                .read_to_string(&mut container)
                .ok()?;
            let opf_path = container
                .split("full-path=\"")
                .nth(1)?
                .split('"')
                .next()?
                .to_string();
            let mut opf = String::new();
            zip.by_name(&opf_path).ok()?.read_to_string(&mut opf).ok()?;
            if opf.contains("page-progression-direction=\"rtl\"")
                || opf.contains("page-progression-direction='rtl'")
            {
                Some(true)
            } else if opf.contains("page-progression-direction=\"ltr\"")
                || opf.contains("page-progression-direction='ltr'")
            {
                Some(false)
            } else {
                None
            }
        }
        _ => None,
    }
}

#[tauri::command]
fn history_relink(
    state: State<AppState>,
    old_id: String,
    new_path: String,
) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::relink(&p, &old_id, &new_path)
}

#[tauri::command]
fn history_delete(state: State<AppState>, id: String) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::delete(&p, &id)
}

// ---------- P2: thống kê đọc ----------

#[tauri::command]
fn stats_session(state: State<AppState>, s: StatsSession) -> Result<(), String> {
    let p = state.db_path.lock().unwrap().clone();
    history::record_session(&p, s)
}

#[tauri::command]
fn stats_summary(state: State<AppState>) -> Result<StatsSummary, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::stats_summary(&p)
}

#[tauri::command]
fn stats_per_book(state: State<AppState>) -> Result<Vec<StatsPerBook>, String> {
    let p = state.db_path.lock().unwrap().clone();
    history::stats_per_book(&p)
}

// ---------- P2: OPDS — ghi file sách đã tải về ----------

#[tauri::command]
fn write_file_bytes(path: String, b64: String) -> Result<u64, String> {
    let bytes = B64.decode(&b64).map_err(|e| e.to_string())?;
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(bytes.len() as u64)
}

// ---------- custom protocol mio-page (CBZ / MOBI / EPUB) ----------

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn sniff_image_mime(bytes: &[u8], name_hint: &str) -> &'static str {
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return "image/jpeg";
    }
    if bytes.len() >= 4
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4e
        && bytes[3] == 0x47
    {
        return "image/png";
    }
    if bytes.len() >= 3 && &bytes[0..3] == b"GIF" {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    match ext_of(Path::new(name_hint)).as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        _ => "image/jpeg",
    }
}

/// Tách `(kind, file_path, tail)` từ mọi biến thể URL của custom protocol:
/// - Windows WebView2: `http://mio-page.localhost/<kind>/<enc-path>/<tail>`
/// - macOS / Linux:    `mio-page://localhost/<kind>/<enc-path>/<tail>`
/// - Dạng ngắn cũ:     `mio-page://<kind>/<enc-path>/<tail>` (`kind` nằm ở `uri.host()`!)
fn parse_protocol_uri(uri: &http::Uri) -> Option<(String, String, String)> {
    let host = uri.host().unwrap_or("");
    let raw_path = uri.path().trim_start_matches('/');
    let combined = if !host.is_empty()
        && !host.eq_ignore_ascii_case("localhost")
        && !host.eq_ignore_ascii_case("mio-page.localhost")
    {
        format!("{}/{}", host, raw_path)
    } else {
        raw_path.to_string()
    };
    let first_slash = combined.find('/')?;
    let last_slash = combined.rfind('/')?;
    if first_slash == 0 || last_slash <= first_slash {
        return None;
    }
    let kind = combined[..first_slash].to_lowercase();
    let enc_path = &combined[first_slash + 1..last_slash];
    let tail = &combined[last_slash + 1..];
    if enc_path.is_empty() || tail.is_empty() {
        return None;
    }
    Some((kind, percent_decode(enc_path), tail.to_string()))
}

fn read_slice_from_file(f: &mut File, offset: u64, length: u64) -> std::io::Result<Vec<u8>> {
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::with_capacity(length.min(16 * 1024 * 1024) as usize);
    f.by_ref().take(length).read_to_end(&mut buf)?;
    Ok(buf)
}

fn read_mobi_slice(
    file_path: &str,
    offset: u64,
    length: u64,
    state: Option<&AppState>,
) -> Result<(Vec<u8>, &'static str), (http::StatusCode, &'static str)> {
    if let Some(st) = state {
        if let Ok(mut cache) = st.mobi_slice_cache.lock() {
            if let Some(hit) = cache.get(file_path, offset, length) {
                return Ok(hit);
            }
        }
    }

    let buf = if let Some(st) = state {
        let mut guard = st
            .mobi_file
            .lock()
            .map_err(|_| (http::StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned"))?;
        let mut cached_read = None;
        if let Some((ref open_path, ref mut f)) = *guard {
            if open_path == file_path {
                if let Ok(b) = read_slice_from_file(f, offset, length) {
                    if !b.is_empty() {
                        cached_read = Some(b);
                    }
                }
            }
        }
        if let Some(b) = cached_read {
            b
        } else {
            let mut f = File::open(file_path)
                .map_err(|_| (http::StatusCode::NOT_FOUND, "book not found"))?;
            let b = read_slice_from_file(&mut f, offset, length)
                .map_err(|_| (http::StatusCode::NOT_FOUND, "read failed"))?;
            if b.is_empty() {
                return Err((http::StatusCode::NOT_FOUND, "read failed"));
            }
            *guard = Some((file_path.to_string(), f));
            b
        }
    } else {
        let mut f = File::open(file_path)
            .map_err(|_| (http::StatusCode::NOT_FOUND, "book not found"))?;
        let b = read_slice_from_file(&mut f, offset, length)
            .map_err(|_| (http::StatusCode::NOT_FOUND, "read failed"))?;
        if b.is_empty() {
            return Err((http::StatusCode::NOT_FOUND, "read failed"));
        }
        b
    };

    let mime = sniff_image_mime(&buf, "");
    if let Some(st) = state {
        if let Ok(mut cache) = st.mobi_slice_cache.lock() {
            cache.insert(file_path.to_string(), offset, length, buf.clone(), mime);
        }
    }
    Ok((buf, mime))
}

fn page_response(uri: &http::Uri, state: Option<&AppState>) -> http::Response<Vec<u8>> {
    let err = |status: http::StatusCode, msg: &str| {
        http::Response::builder()
            .status(status)
            .header("content-type", "text/plain; charset=utf-8")
            .header("access-control-allow-origin", "*")
            .body(msg.as_bytes().to_vec())
            .unwrap()
    };
    let Some((kind, file_path, tail)) = parse_protocol_uri(uri) else {
        return err(http::StatusCode::BAD_REQUEST, "bad page url");
    };

    let (bytes, mime) = match kind.as_str() {
        "cbz" => {
            let Ok(index) = tail.parse::<usize>() else {
                return err(http::StatusCode::BAD_REQUEST, "bad page index");
            };
            let entries = match state {
                Some(st) => cbz_entries(st, &file_path),
                None => scan_cbz_entries(&file_path),
            };
            let Ok(entries) = entries else {
                return err(http::StatusCode::NOT_FOUND, "book not found");
            };
            let Some((archive_idx, name)) = entries.get(index).cloned() else {
                return err(http::StatusCode::NOT_FOUND, "page not found");
            };
            let Ok(buf) = read_cbz_entry(&file_path, archive_idx) else {
                return err(http::StatusCode::NOT_FOUND, "page not found");
            };
            let m = sniff_image_mime(&buf, &name);
            (buf, m)
        }
        "mobi" => {
            let decoded_tail = percent_decode(&tail);
            let Some((off_s, len_s)) = decoded_tail.split_once('-') else {
                return err(http::StatusCode::BAD_REQUEST, "bad mobi slice");
            };
            let (Ok(offset), Ok(length)) = (off_s.parse::<u64>(), len_s.parse::<u64>()) else {
                return err(http::StatusCode::BAD_REQUEST, "bad mobi range");
            };
            if length == 0 || length > 64 * 1024 * 1024 {
                return err(http::StatusCode::BAD_REQUEST, "empty or oversized mobi image");
            }
            match read_mobi_slice(&file_path, offset, length, state) {
                Ok(hit) => hit,
                Err((status, msg)) => return err(status, msg),
            }
        }
        "epub" => {
            let entry_href = percent_decode(&tail);
            let Ok(buf) = read_epub_entry(state, &file_path, &entry_href) else {
                return err(http::StatusCode::NOT_FOUND, "epub asset not found");
            };
            let m = sniff_image_mime(&buf, &entry_href);
            (buf, m)
        }
        _ => return err(http::StatusCode::NOT_FOUND, "unknown page source"),
    };

    http::Response::builder()
        .status(http::StatusCode::OK)
        .header("content-type", mime)
        .header("cache-control", "public, max-age=86400")
        .header("access-control-allow-origin", "*")
        .body(bytes)
        .unwrap()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol("mio-page", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let uri = request.uri().clone();
            std::thread::spawn(move || {
                let resp = {
                    let state = app.try_state::<AppState>();
                    page_response(&uri, state.as_deref())
                };
                responder.respond(resp);
            });
        })
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .expect("không lấy được thư mục dữ liệu app");
            std::fs::create_dir_all(&dir).ok();
            let db_path = dir.join("history.sqlite3");
            db::init(&db_path).expect("không khởi tạo được SQLite");
            app.manage(AppState {
                db_path: Mutex::new(db_path),
                cbz_cache: Mutex::new(HashMap::new()),
                mobi_slice_cache: Mutex::new(MobiSliceCache::default()),
                mobi_file: Mutex::new(None),
                epub_zip: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_file_app,
            pick_folder_app,
            file_metadata,
            list_books,
            list_folder,
            cbz_index,
            cbz_page,
            read_range,
            epub_toc,
            epub_chapter,
            history_list,
            history_save,
            history_bookmark,
            bookmarks_list,
            bookmark_delete,
            bookmarks_delete_all,
            bookmarks_book_count,
            highlight_add,
            highlights_list,
            highlight_delete,
            history_settings_get,
            history_settings_save,
            book_settings_save,
            book_settings_list,
            history_settings_legacy,
            book_direction_hint,
            history_relink,
            history_delete,
            stats_session,
            stats_summary,
            stats_per_book,
            write_file_bytes
        ])
        .run(tauri::generate_context!())
        .expect("lỗi khi chạy app Tauri");
}
