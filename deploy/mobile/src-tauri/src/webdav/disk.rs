//! On-disk layout for downloaded WebDAV content.
//!
//! ```text
//! <app_data_dir>/webdav/<root-id>/<book>/<chapter>/<page files>
//! ```
//!
//! Page bytes live here rather than in IndexedDB. The existing `PAGE_STORE` blobs a
//! whole chapter of object URLs, which is wrong for this path: a 24-page chapter at
//! ~2 MB per page pins ~48 MB while the user reads page 1, quota exhaustion shows up as
//! a write failure partway through a download, and every page turn rebuilds the whole
//! chapter's object URLs. One file per page gives a plain URL per page instead, which is
//! exactly what the cached-reader path already consumes.

use std::path::{Path, PathBuf};

/// Suffix for in-flight downloads. Files with this suffix are never served, and are
/// swept on startup.
pub const PART_SUFFIX: &str = ".part";

/// Build the `.part` path sitting beside `target`, so `rename` stays intra-filesystem.
pub fn part_path(target: &Path) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    name.push_str(PART_SUFFIX);
    target.with_file_name(name)
}

/// Root of the WebDAV cache inside the app data dir.
pub fn cache_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("webdav")
}

/// Per-server directory. Keyed on endpoint + root path so that pointing the app at a
/// second server cannot overwrite the first server's books.
pub fn server_dir(app_data_dir: &Path, root_id: &str) -> PathBuf {
    cache_root(app_data_dir).join(sanitize_segment(root_id))
}

/// Chapter directory for one book/chapter pair.
pub fn chapter_dir(
    app_data_dir: &Path,
    root_id: &str,
    book: &str,
    chapter: &str,
) -> PathBuf {
    server_dir(app_data_dir, root_id)
        .join(sanitize_segment(book))
        .join(sanitize_segment(chapter))
}

/// Directory holding the unpacked pages of one `.cbz`.
pub fn cbz_dir(app_data_dir: &Path, root_id: &str, book: &str, chapter: &str) -> PathBuf {
    chapter_dir(app_data_dir, root_id, book, chapter).join("__cbz__")
}

/// Make a remote name safe to use as a single local path component.
///
/// Remote names are untrusted input: they come from a WebDAV server that the user may not
/// control. Traversal is the dangerous case, so the name is reduced to its final path
/// component *before* anything else, which removes any `..` segments outright.
pub fn sanitize_segment(raw: &str) -> String {
    // Reduce to the final component first. `../../etc` becomes `etc`; `/a/b` becomes `b`.
    // Doing this after character substitution would leave `_.._etc`, which is safe as a
    // filename but is not what the caller meant and would show up in the UI.
    let last_component = raw
        .rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or("");

    // `.` and `..` as whole names would refer to the parent directory.
    if last_component == "." || last_component == ".." {
        return "_".to_string();
    }

    let mut out = String::with_capacity(last_component.len());
    for ch in last_component.chars() {
        match ch {
            ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => out.push('_'),
            c if (c as u32) < 0x20 => out.push('_'),
            c => out.push(c),
        }
    }

    // A leading dot would hide the file, and a trailing dot/space is invalid on Windows.
    let trimmed = out.trim().trim_matches(['.', ' ']).to_string();
    let result = if trimmed.is_empty() {
        "_".to_string()
    } else {
        trimmed
    };

    // Windows reserves these device names regardless of extension; Android is unaffected
    // but the same code runs on the desktop development target.
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
        "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let upper = result.to_ascii_uppercase();
    if RESERVED.contains(&upper.as_str()) {
        format!("_{}", result)
    } else {
        result
    }
}

/// Stable, filesystem-safe identifier for one server.
///
/// Keyed on the full endpoint, which already includes any subdirectory, so two different
/// bookshelf roots on the same host do not share a cache directory and overwrite each other.
/// FNV-1a is used rather than a crypto hash: this only needs to be stable and
/// collision-resistant across the handful of servers a user configures.
pub fn root_id(endpoint: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in endpoint.trim_end_matches('/').as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:016x}", hash)
}

/// Local locations for one chapter, handed to the front end.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachePaths {
    /// Stable id of the (endpoint, root) pair; required by every later request.
    pub root_id: String,
    /// Directory of loose page files.
    pub dir: String,
    /// Directory of pages unpacked from a `.cbz`.
    pub cbz_dir: String,
}

/// Page files already present in `dir`, as name -> size, skipping `.part` files.
pub fn existing_pages(dir: &Path) -> std::collections::HashMap<String, u64> {
    let mut map = std::collections::HashMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return map;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(PART_SUFFIX) {
            continue;
        }
        map.insert(name, meta.len());
    }
    map
}

/// Remove leftover `.part` files from an interrupted previous run.
pub fn sweep_part_files(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            sweep_part_files(&path);
        } else if path
            .file_name()
            .map(|n| n.to_string_lossy().ends_with(PART_SUFFIX))
            .unwrap_or(false)
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Total bytes currently held under the WebDAV cache root.
pub fn cache_bytes(root: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut total = 0;
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            total += cache_bytes(&entry.path());
        } else {
            total += meta.len();
        }
    }
    total
}

/// Delete one chapter's directory, e.g. from the offline shelf.
pub fn remove_dir_if_exists(dir: &Path) -> std::io::Result<()> {
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    Ok(())
}
