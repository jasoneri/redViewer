//! CBZ (ZIP) chapter support.
//!
//! A CBZ produced by the upstream pipeline (see `utils/meta/__init__.py:create_cbz`)
//! is a *flat* archive: page images plus a `ComicInfo.xml`, all stored with
//! `compress_type=8` (deflate), no subdirectories. `ComicInfo.xml` sorts last among the
//! entries and must be excluded explicitly, otherwise it becomes a phantom final page.
//!
//! Entries are read on demand rather than extracted wholesale. `ZipArchive::new` parses
//! the central directory once into a shared `IndexMap`, `index_for_name` is an O(1)
//! lookup, and `by_index` then performs exactly one `seek` to the entry's data offset.
//! Extracting everything up front would cost all the latency and disk churn of a full
//! unpack for pages the reader may never reach.

use super::client::{download_to_file, encode_path_segment, DavNode, WebDavError};
use std::io::{BufReader, Read, Seek, Write};
use std::path::{Path, PathBuf};

/// Name of the metadata entry inside a CBZ. Matched case-insensitively.
const COMIC_INFO: &str = "comicinfo.xml";

/// Image extensions considered pages. Anything else in the archive is ignored rather
/// than treated as a page, so stray `Thumbs.db` or `.nfo` entries cannot desync the
/// page count.
const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "jxl"];

fn is_image(name: &str) -> bool {
    match name.rsplit_once('.') {
        Some((_, ext)) => IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// Metadata read out of `ComicInfo.xml`.
///
/// Note that `ComicInfo.xml` has **no XML namespace** — it is a plain ComicRack-schema
/// document, so it cannot be parsed with the `{DAV:}` namespace assumptions used for
/// PROPFIND responses.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ComicInfo {
    pub series: Option<String>,
    pub number: Option<String>,
    pub title: Option<String>,
    pub writer: Option<String>,
    pub page_count: Option<u32>,
}

/// One page inside a CBZ.
#[derive(Debug, Clone, serde::Serialize)]
pub struct CbzPage {
    pub name: String,
    /// Uncompressed size, as reported by the central directory.
    pub size: u64,
}

/// Result of opening a CBZ.
#[derive(Debug, Clone, serde::Serialize)]
pub struct CbzIndex {
    pub pages: Vec<CbzPage>,
    pub comic_info: Option<ComicInfo>,
    /// Local directory the pages were extracted into.
    pub dir: String,
}

/// Read `ComicInfo.xml` out of an archive, if present.
fn read_comic_info<R: Read + Seek>(archive: &mut zip::ZipArchive<R>) -> Option<ComicInfo> {
    let index = archive
        .file_names()
        .enumerate()
        .find(|(_, name)| {
            name.as_ref()
                .map(|n| n.to_ascii_lowercase() == COMIC_INFO)
                .unwrap_or(false)
        })
        .map(|(index, _)| index)?;
    let mut entry = archive.by_index(index).ok()?;
    // A malicious or broken archive could declare an enormous size; the metadata file is
    // small by definition, so cap the read rather than trusting the header.
    const MAX_COMIC_INFO: u64 = 1 << 20;
    let mut text = String::new();
    entry
        .by_ref()
        .take(MAX_COMIC_INFO)
        .read_to_string(&mut text)
        .ok()?;

    Some(parse_comic_info(&text))
}

fn parse_comic_info(xml: &str) -> ComicInfo {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut info = ComicInfo::default();
    let mut current: Option<String> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(ref element)) => {
                let qualified = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                let local = qualified
                    .rsplit_once(':')
                    .map(|(_, l)| l.to_string())
                    .unwrap_or(qualified);
                current = Some(local.to_ascii_lowercase());
            }
            Ok(Event::Text(ref text)) => {
                let Some(tag) = current.as_deref() else { continue };
                let value = text
                    .decode()
                    .map(|cow| cow.into_owned())
                    .unwrap_or_default();
                let value = value.trim();
                if value.is_empty() {
                    continue;
                }
                let slot = match tag {
                    "series" => Some(&mut info.series),
                    "number" => Some(&mut info.number),
                    "title" => Some(&mut info.title),
                    "writer" => Some(&mut info.writer),
                    _ => None,
                };
                if let Some(slot) = slot {
                    if slot.is_none() {
                        *slot = Some(value.to_string());
                    }
                } else if tag == "pagecount" {
                    info.page_count = value.parse().ok();
                }
            }
            Ok(Event::End(_)) => current = None,
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    info
}

/// ZIP local-file-header signature: a real CBZ starts with `PK\x03\x04`.
const ZIP_MAGIC: [u8; 4] = [0x50, 0x4b, 0x03, 0x04];

/// Open a CBZ, refusing placeholders and other non-ZIP payloads before extraction.
///
/// A 5500 B `cbz-payload` placeholder once reached `ZipArchive::new` and surfaced as a
/// generic "bad WebDAV response"; checking the signature first gives the UI a distinct,
/// actionable `invalidCbz` failure and keeps the placeholder out of the offline shelf.
fn open_cbz_archive(path: &Path) -> Result<zip::ZipArchive<BufReader<std::fs::File>>, WebDavError> {
    let mut file = std::fs::File::open(path).map_err(|err| WebDavError::Io {
        detail: err.to_string(),
    })?;
    let mut magic = [0_u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| WebDavError::InvalidCbz {
            detail: "缺少 ZIP 文件头".into(),
        })?;
    if magic != ZIP_MAGIC {
        return Err(WebDavError::InvalidCbz {
            detail: "缺少 ZIP 文件头".into(),
        });
    }
    file.seek(std::io::SeekFrom::Start(0))
        .map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;

    // BufReader is mandatory: without it every `by_index` seek would syscall per read.
    zip::ZipArchive::new(BufReader::new(file)).map_err(|err| WebDavError::InvalidCbz {
        detail: format!("ZIP 无法打开: {}", err),
    })
}

/// Open a `.cbz`, returning its page list and metadata.
pub fn index_cbz(path: &Path) -> Result<CbzIndex, WebDavError> {
    let mut archive = open_cbz_archive(path)?;

    let comic_info = read_comic_info(&mut archive);

    // Enumerate the central directory once. `file_names()` yields names only; sizes come
    // from a single `by_index_raw` per candidate, which reads the already-parsed central
    // directory and does not touch the entry data.
    let names: Vec<String> = archive
        .file_names()
        .filter_map(|name| name.ok().map(|n| n.into_owned()))
        .collect();

    let mut pages: Vec<CbzPage> = Vec::new();
    for name in names {
        if !is_image(&name) {
            continue;
        }
        let size = archive
            .index_for_name(&name)
            .and_then(|index| archive.by_index_raw(index).ok().map(|entry| entry.size()))
            .unwrap_or(0);
        pages.push(CbzPage { name, size });
    }

    // Lexicographic by entry name, matching the producer's naming (`001.jpg`, ...).
    // This is an inference, not a contract: the upstream layout makes no ordering claim.
    pages.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(CbzIndex {
        pages,
        comic_info,
        dir: String::new(),
    })
}

/// Extract every page of a CBZ into `dir`, returning the page list in order.
///
/// Largest single page this client will unpack.
///
/// A page image is at most a few megabytes even at high scan resolution and 16-bit depth;
/// 128 MB is far beyond any legitimate page. The bound exists because the declared
/// uncompressed size comes from the archive's own central directory and is therefore
/// attacker-controlled: a crafted CBZ that declares (or expands to) a huge page would
/// otherwise fill the device's storage, and storage exhaustion on Android also breaks
/// unrelated apps.
const MAX_PAGE_BYTES: u64 = 128 * 1024 * 1024;

/// Cap on the total unpacked size of one chapter, guarding the many-pages case that the
/// per-page bound alone does not cover.
const MAX_CHAPTER_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Unpack one `.cbz` into `dir`, returning its page index.
///
/// The archive is opened once; each page is located by the index computed during
/// [`index_cbz`]'s ordering, so no per-page name lookup happens.
pub fn extract_cbz(path: &Path, dir: &Path, on_page: &mut impl FnMut(usize, usize, &str)) -> Result<CbzIndex, WebDavError> {
    let mut index = index_cbz(path)?;
    std::fs::create_dir_all(dir).map_err(|err| WebDavError::Io {
        detail: err.to_string(),
    })?;

    let mut archive = open_cbz_archive(path)?;

    let total = index.pages.len();
    // 不再 filter_map：archive 里没找到的页必须报错，否则 indices 会比 pages 短，
    // 后面 `index.pages[position]` 就会错位，读出的页与文件名/序号对不上。
    let mut indices: Vec<usize> = Vec::with_capacity(total);
    for page in &index.pages {
        let idx = archive
            .index_for_name(&page.name)
            .ok_or_else(|| WebDavError::BadResponse {
                detail: format!("CBZ 缺少已索引的页: {}", page.name),
            })?;
        indices.push(idx);
    }

    // Reject before writing anything, so a bomb costs no disk space rather than filling
    // the device and then failing.
    let declared_total: u64 = index.pages.iter().map(|page| page.size).sum();
    if declared_total > MAX_CHAPTER_BYTES {
        return Err(WebDavError::BadResponse {
            detail: format!("压缩包解压后过大（约 {} MB）", declared_total / (1024 * 1024)),
        });
    }
    if let Some(oversized) = index.pages.iter().find(|page| page.size > MAX_PAGE_BYTES) {
        return Err(WebDavError::BadResponse {
            detail: format!("压缩包内 {} 过大，已中止", oversized.name),
        });
    }

    // The zip layout is flat, but a hostile archive could still contain a path; keep the
    // on-disk name to the final segment so extraction can never traverse upward.
    // 累计上限：单页上限挡不住「每页都合法但总量爆掉」的炸弹，且 `+=` 在 u64 上虽罕见
    // 但理论可溢出，用 checked_add 让溢出变成明确错误而不是回绕后放过。
    let mut total_written: u64 = 0;
    for (position, archive_index) in indices.iter().enumerate() {
        let mut entry = archive.by_index(*archive_index).map_err(|err| {
            WebDavError::BadResponse {
                detail: format!("CBZ 条目读取失败: {}", err),
            }
        })?;
        let safe_name = super::disk::sanitize_segment(&index.pages[position].name);
        let target = dir.join(&safe_name);

        const CHUNK: usize = 64 * 1024;
        let mut buffer = vec![0_u8; CHUNK];
        let mut out = std::fs::File::create(&target).map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;

        // The declared size is only a claim, so the bound is enforced against bytes that
        // actually come out. Without this a forged header would sidestep the check above.
        let mut written: u64 = 0;
        loop {
            let read = entry.read(&mut buffer).map_err(|err| WebDavError::BadResponse {
                detail: format!("CBZ 解压失败: {}", err),
            })?;
            if read == 0 {
                break;
            }
            written = written.checked_add(read as u64).ok_or_else(|| {
                WebDavError::BadResponse {
                    detail: format!("{} 解压字节数溢出，已中止", safe_name),
                }
            })?;
            if written > MAX_PAGE_BYTES {
                drop(out);
                let _ = std::fs::remove_file(&target);
                return Err(WebDavError::BadResponse {
                    detail: format!("{} 解压后超出上限，已中止", safe_name),
                });
            }
            total_written = total_written.checked_add(read as u64).ok_or_else(|| {
                WebDavError::BadResponse {
                    detail: "压缩包累计解压字节数溢出，已中止".into(),
                }
            })?;
            if total_written > MAX_CHAPTER_BYTES {
                drop(out);
                let _ = std::fs::remove_file(&target);
                return Err(WebDavError::BadResponse {
                    detail: "压缩包累计解压超出上限，已中止".into(),
                });
            }
            out.write_all(&buffer[..read])
                .map_err(|err| WebDavError::Io {
                    detail: err.to_string(),
                })?;
        }
        out.sync_all()
            .map_err(|err| WebDavError::Io {
                detail: err.to_string(),
            })?;

        // Rename the page to its position so the reader's file listing is in page order
        // regardless of the archive's original entry names.
        let ordinal = format!("{:04}_{}", position, safe_name);
        let ordered = dir.join(&ordinal);
        std::fs::rename(&target, &ordered).map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;

        on_page(position + 1, total, &safe_name);
    }

    index.dir = dir.to_string_lossy().into_owned();
    Ok(index)
}

/// Download a remote `.cbz` and unpack it into `dir`.
pub async fn fetch_cbz(
    client: &reqwest::Client,
    base_url: &str,
    file_name: &str,
    user: &str,
    pass: &str,
    archive_path: &Path,
    dir: &Path,
    mut on_page: impl FnMut(usize, usize, &str),
) -> Result<CbzIndex, WebDavError> {
    let url = format!(
        "{}/{}",
        base_url.trim_end_matches('/'),
        encode_path_segment(file_name)
    );

    download_to_file(client, &url, user, pass, archive_path).await?;

    let index = match extract_cbz(archive_path, dir, &mut on_page) {
        Ok(index) => index,
        Err(err) => {
            // A placeholder or truncated archive must not sit in the private cache and
            // be mistaken for a downloaded chapter on the next listing.
            let _ = std::fs::remove_file(archive_path);
            return Err(err);
        }
    };

    // The archive itself is no longer needed once unpacked; keeping it would double the
    // disk cost of every downloaded chapter.
    let _ = std::fs::remove_file(archive_path);
    Ok(index)
}

/// Pick the `.cbz` entry out of a directory listing, if any.
pub fn find_cbz(nodes: &[DavNode]) -> Option<&DavNode> {
    nodes
        .iter()
        .find(|node| !node.is_dir && node.name.to_ascii_lowercase().ends_with(".cbz"))
}

/// Path of the temporary archive beside its unpack directory.
pub fn archive_path(dir: &Path) -> PathBuf {
    dir.join("__chapter.cbz.part")
}
