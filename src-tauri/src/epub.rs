//! EPUB: giải nén trong RAM, không bao giờ ghi file ra đĩa.
//! Chỉ dùng parser chuỗi đơn giản (container.xml + content.opf + toc.ncx
//! + nav.xhtml EPUB3) để tránh thêm dependency XML nặng.

use serde::Serialize;
use std::fs::File;
use std::io::Read;
use zip::ZipArchive;

#[derive(Debug, Serialize, Clone)]
pub struct Chapter {
    pub title: String,
    pub href: String,
}

pub fn read_entry(path: &str, name: &str) -> Result<Vec<u8>, String> {
    read_zip_entry(path, name)
}

fn decode_href(s: &str) -> String {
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

fn normalize_zip_path(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn read_zip_entry(path: &str, name: &str) -> Result<Vec<u8>, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    let mut zip = ZipArchive::new(f).map_err(|e| e.to_string())?;
    read_entry_from(&mut zip, name)
}

/// Đọc 1 entry từ archive đã mở sẵn (v0.3.25: main.rs giữ mở ZIP của
/// EPUB đang đọc, khỏi mở file + đọc central directory lại mỗi chương/ảnh
/// — sách 740 chương càng về cuối càng chậm vì central directory lớn).
pub fn read_entry_from(zip: &mut ZipArchive<File>, name: &str) -> Result<Vec<u8>, String> {
    let norm = normalize_zip_path(name);
    let decoded = normalize_zip_path(&decode_href(name));
    let mut buf = Vec::new();
    if let Ok(mut entry) = zip.by_name(&norm) {
        entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        return Ok(buf);
    }
    if decoded != norm {
        if let Ok(mut entry) = zip.by_name(&decoded) {
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            return Ok(buf);
        }
    }
    let mut entry = zip.by_name(name).map_err(|e| e.to_string())?;
    entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn attr(text: &str, name: &str) -> Option<String> {
    // Tìm name="..." trong 1 thẻ XML (đủ dùng cho opf/ncx của EPUB thật).
    let pat = format!("{}=\"", name);
    let i = text.find(&pat)? + pat.len();
    let j = text[i..].find('"')?;
    Some(text[i..i + j].to_string())
}

fn text_between(text: &str, open: &str, close: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find(open) {
        let start = i + open.len();
        let Some(j) = rest[start..].find(close) else {
            break;
        };
        out.push(rest[start..start + j].trim().to_string());
        rest = &rest[start + j + close.len()..];
    }
    out
}

/// Bỏ thẻ HTML lồng nhau + giải mã entity thường gặp trong nhãn mục lục
/// nav.xhtml (vd `<span>Chương 1</span> &amp; mở đầu` -> `Chương 1 & mở đầu`).
fn clean_label(raw: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in raw.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    let out = out
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Mục lục EPUB3: manifest item có properties chứa "nav" -> nav.xhtml,
/// lấy các <a href> trong <nav epub:type="toc"> (không có thì cả file).
/// href giải theo thư mục chứa file nav (nav nằm cạnh opf thì trùng
/// cách giải theo base của NCX). Trùng file (khác anchor) chỉ giữ mục đầu
/// vì mô hình chương của app là theo file.
fn nav_toc(path: &str, opf: &str, base: &str) -> Vec<Chapter> {
    let nav_href = opf.split("<item ").skip(1).find_map(|s| {
        let tag = s.split('>').next().unwrap_or(s);
        let props = attr(tag, "properties")?;
        if props.split_whitespace().any(|t| t == "nav") {
            attr(tag, "href")
        } else {
            None
        }
    });
    let Some(nav_href) = nav_href else {
        return Vec::new();
    };
    let nav_path = if base.is_empty() {
        nav_href.clone()
    } else {
        format!("{}/{}", base, nav_href)
    };
    let Ok(bytes) = read_zip_entry(path, &nav_path) else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&bytes).into_owned();
    // Chỉ lấy vùng nav mục lục nếu đánh dấu epub:type="toc", tránh lẫn
    // nav landmarks/page-list.
    let scope: &str = match text.find("epub:type=\"toc\"") {
        Some(i) => {
            let end = text[i..].find("</nav>").map(|j| i + j).unwrap_or(text.len());
            &text[i..end]
        }
        None => &text,
    };
    let nav_dir = nav_path
        .rsplit_once('/')
        .map(|(d, _)| d.to_string())
        .unwrap_or_default();
    let mut chapters: Vec<Chapter> = Vec::new();
    let mut rest = scope;
    while let Some(i) = rest.find("<a ") {
        rest = &rest[i + 3..];
        let Some(gt) = rest.find('>') else { break };
        let tag = &rest[..gt];
        let after = &rest[gt + 1..];
        let Some(close) = after.find("</a>") else { break };
        let label = clean_label(&after[..close]);
        rest = &after[close + 4..];
        let Some(href) = attr(tag, "href") else {
            continue;
        };
        let clean = href.split('#').next().unwrap_or(&href).trim().to_string();
        if clean.is_empty()
            || clean.starts_with("http://")
            || clean.starts_with("https://")
            || clean.starts_with("mailto:")
        {
            continue;
        }
        let full = if nav_dir.is_empty() {
            normalize_zip_path(&clean)
        } else {
            normalize_zip_path(&format!("{}/{}", nav_dir, clean))
        };
        if chapters.iter().any(|c: &Chapter| c.href == full) {
            continue;
        }
        chapters.push(Chapter {
            title: if label.is_empty() {
                format!("Chương {}", chapters.len() + 1)
            } else {
                label
            },
            href: full,
        });
    }
    chapters
}

pub fn toc(path: &str) -> Result<Vec<Chapter>, String> {
    let container = String::from_utf8_lossy(&read_zip_entry(path, "META-INF/container.xml")?).into_owned();
    let opf_path = attr(&container, "full-path").unwrap_or_else(|| "OEBPS/content.opf".to_string());
    let base = opf_path.rsplit_once('/').map(|(b, _)| b.to_string()).unwrap_or_default();
    let opf = String::from_utf8_lossy(&read_zip_entry(path, &opf_path)?).into_owned();

    // Ưu tiên toc.ncx (mục lục chuẩn), rồi nav.xhtml EPUB3 (v0.3.23 —
    // sách EPUB3 không có NCX trước đây rơi xuống spine, mất tên chương),
    // cuối cùng mới là danh sách spine trong opf.
    let mut chapters: Vec<Chapter> = Vec::new();
    if let Some(ncx) = opf
        .split("media-type=\"application/x-dtbncx+xml\"")
        .nth(1)
        .and_then(|s| attr(s, "href"))
    {
        let ncx_path = if base.is_empty() { ncx.clone() } else { format!("{}/{}", base, ncx) };
        if let Ok(ncx_bytes) = read_zip_entry(path, &ncx_path) {
            let ncx_text = String::from_utf8_lossy(&ncx_bytes).into_owned();
            let labels = text_between(&ncx_text, "<text>", "</text>");
            let hrefs: Vec<String> = ncx_text
                .split("<content")
                .skip(1)
                .filter_map(|s| attr(s, "src"))
                .collect();
            for (i, href) in hrefs.iter().enumerate() {
                let clean = href.split('#').next().unwrap_or(href).to_string();
                chapters.push(Chapter {
                    title: labels.get(i).cloned().unwrap_or_else(|| format!("Chương {}", i + 1)),
                    href: if base.is_empty() { clean } else { format!("{}/{}", base, clean) },
                });
            }
            if !chapters.is_empty() {
                return Ok(chapters);
            }
        }
    }

    let nav = nav_toc(path, &opf, &base);
    if !nav.is_empty() {
        return Ok(nav);
    }

    // Fallback: manifest + spine.
    let manifest: Vec<(String, String)> = opf
        .split("<item ")
        .skip(1)
        .filter_map(|s| {
            let id = attr(s, "id")?;
            let href = attr(s, "href")?;
            Some((id, href))
        })
        .collect();
    let spine: Vec<String> = opf
        .split("<itemref ")
        .skip(1)
        .filter_map(|s| attr(s, "idref"))
        .collect();
    for (i, idref) in spine.iter().enumerate() {
        if let Some((_, href)) = manifest.iter().find(|(id, _)| id == idref) {
            let clean = href.split('#').next().unwrap_or(href).to_string();
            chapters.push(Chapter {
                title: format!("Chương {}", i + 1),
                href: if base.is_empty() { clean } else { format!("{}/{}", base, clean) },
            });
        }
    }
    Ok(chapters)
}

pub fn chapter_html(path: &str, href: &str) -> Result<String, String> {
    let bytes = read_zip_entry(path, href)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
