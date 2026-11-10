mod webdav;

/// Pass the configured proxy through to the HTTP client.
///
/// An empty string means "connect directly", so callers do not have to distinguish "no
/// proxy set" from "proxy set to nothing".
fn proxy_arg(proxy: &str) -> Option<&str> {
    let trimmed = proxy.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Test-only re-exports so the integration tests in `tests/` can drive the WebDAV layer
/// directly, without going through the Tauri command boundary (which needs a running app).
#[doc(hidden)]
pub mod webdav_test_support {
    pub use crate::webdav::cbz::{fetch_cbz, CbzIndex};
    pub use crate::webdav::client::{
        build_client, download_page_with_retry, encode_path_segment, fetch_dir, path_of, propfind,
        DavNode, FetchSummary, WebDavError,
    };
    pub use crate::webdav::disk::{chapter_dir, cbz_dir, root_id};

    /// Issue a PROPFIND with no `Depth` header at all.
    ///
    /// RFC 4918 says a server should then treat it as `Depth: infinity`. The fixture server
    /// refuses that, which is how the always-send-Depth requirement is asserted.
    pub async fn propfind_without_depth(
        client: &reqwest::Client,
        url: &str,
        user: &str,
        pass: &str,
    ) -> Result<Vec<DavNode>, WebDavError> {
        crate::webdav::client::propfind_with_depth_header(client, url, user, pass, None).await
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "android")]
    {
        android_logger::init_once(
            android_logger::Config::default()
                .with_max_level(log::LevelFilter::Debug)
                .with_tag("RustRedViewer"),
        );
    }

    tauri::Builder::default()
        .setup(|app| {
            // An interrupted download leaves `.part` files behind; they are never served
            // and would otherwise accumulate silently.
            use tauri::Manager;
            if let Ok(dir) = app.path().app_data_dir() {
                let root = webdav::disk::cache_root(&dir);
                if root.exists() {
                    webdav::disk::sweep_part_files(&root);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            discover_backend,
            get_local_ip,
            save_image_to_gallery,
            webdav_get,
            webdav_propfind,
            webdav_fetch_dir,
            webdav_fetch_cbz,
            webdav_cache_paths,
            webdav_list_cached_pages,
            webdav_load_password,
            webdav_save_password,
            webdav_cache_summary,
            webdav_remove_chapter,
            webdav_verify
        ])
        .run(tauri::generate_context!())
        .expect("error while running redViewer mobile");
}

#[tauri::command]
fn discover_backend(_app: tauri::AppHandle) -> Result<String, String> {
    use std::io::ErrorKind;
    use std::net::UdpSocket;
    use std::time::{Duration, Instant};

    #[cfg(target_os = "android")]
    log::info!("🔍 discover_backend 被调用");

    const DISCOVERY_PORT: u16 = 12345;
    const DISCOVER_PAYLOAD: &[u8] = br#"{"type":"discover","app":"redViewer"}"#;

    // MulticastLock is already acquired in MainActivity.onCreate()
    // No need to acquire it again here to avoid binder conflicts

    let result = (|| -> Result<String, String> {
        #[cfg(target_os = "android")]
        log::info!("🔌 创建 UDP socket...");

        let socket = UdpSocket::bind("0.0.0.0:0").map_err(|err| {
            #[cfg(target_os = "android")]
            log::error!("❌ bind 失败: {}", err);
            err.to_string()
        })?;

        #[cfg(target_os = "android")]
        log::info!("✅ socket bind 成功");

        socket.set_broadcast(true).map_err(|err| {
            #[cfg(target_os = "android")]
            log::error!("❌ set_broadcast 失败: {}", err);
            err.to_string()
        })?;

        #[cfg(target_os = "android")]
        log::info!("✅ broadcast 已启用");

        socket
            .set_read_timeout(Some(Duration::from_millis(350)))
            .map_err(|err| err.to_string())?;

        #[cfg(target_os = "android")]
        log::info!("📤 发送 UDP 广播到 255.255.255.255:{}", DISCOVERY_PORT);

        socket
            .send_to(DISCOVER_PAYLOAD, ("255.255.255.255", DISCOVERY_PORT))
            .map_err(|err| {
                #[cfg(target_os = "android")]
                log::error!("❌ send_to 失败: {}", err);
                err.to_string()
            })?;

        #[cfg(target_os = "android")]
        log::info!("✅ UDP 广播已发送，等待响应...");

        let deadline = Instant::now() + Duration::from_millis(2200);
        let mut buf = [0_u8; 1024];
        while Instant::now() < deadline {
            match socket.recv_from(&mut buf) {
                Ok((len, addr)) => {
                    let text = String::from_utf8_lossy(&buf[..len]);
                    #[cfg(target_os = "android")]
                    log::info!("📥 收到响应来自 {}: {}", addr, text);

                    if text.contains(r#""type":"announce""#) && text.contains(r#""app":"redViewer""#) {
                        let url = format!("http://{}:{}", addr.ip(), DISCOVERY_PORT);
                        #[cfg(target_os = "android")]
                        log::info!("🎉 发现后端: {}", url);
                        return Ok(url);
                    }
                }
                Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(err) => {
                    #[cfg(target_os = "android")]
                    log::error!("❌ recv_from 错误: {}", err);
                    return Err(err.to_string());
                }
            }
        }

        #[cfg(target_os = "android")]
        log::warn!("⏰ 超时：未发现局域网后端");
        Err("未发现局域网后端".into())
    })();

    // MulticastLock will be released in MainActivity.onDestroy()
    // No manual release needed here

    result
}

#[tauri::command]
fn get_local_ip() -> Result<String, String> {
    use std::net::UdpSocket;

    let socket = UdpSocket::bind("0.0.0.0:0").map_err(|err| err.to_string())?;
    socket
        .connect("8.8.8.8:80")
        .map_err(|err| err.to_string())?;
    let addr = socket.local_addr().map_err(|err| err.to_string())?;
    Ok(addr.ip().to_string())
}

/// WebDAV requests run here instead of in the WebView so that CORS and CSP never apply,
/// and the body is returned through `tauri::ipc::Response` (raw bytes) rather than a
/// bare `Vec<u8>` which would be serialized into a JSON number array.
///
/// Errors carry an `HTTP <code>` string so the consumer can classify them.
#[tauri::command]
async fn webdav_get(
    url: String,
    user: String,
    pass: String,
    proxy: String,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(target_os = "android")]
    log::info!("🌐 webdav_get: {}", url);

    let client = webdav::client::build_client(proxy_arg(&proxy)).map_err(String::from)?;

    let mut request = client.get(&url);
    if !user.is_empty() {
        request = request.basic_auth(&user, Some(&pass));
    }

    let response = request.send().await.map_err(|err| format!("请求失败: {}", err))?;

    let status = response.status();
    if !status.is_success() {
        #[cfg(target_os = "android")]
        log::warn!("⚠️ webdav_get 失败: {} {}", status.as_u16(), url);
        return Err(format!("HTTP {}", status.as_u16()));
    }

    let bytes = response.bytes().await.map_err(|err| format!("读取响应失败: {}", err))?;

    #[cfg(target_os = "android")]
    log::info!("📦 webdav_get 完成: {} bytes", bytes.len());

    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

/// List one level of a WebDAV tree.
#[tauri::command]
async fn webdav_propfind(
    url: String,
    user: String,
    pass: String,
    proxy: String,
    depth: u8,
) -> Result<Vec<webdav::DavNode>, String> {
    let client = webdav::client::build_client(proxy_arg(&proxy)).map_err(String::from)?;
    webdav::client::propfind(&client, &url, &user, &pass, depth)
        .await
        .map_err(String::from)
}

/// Read-only connection check: confirm the configured root resolves to a collection.
#[tauri::command]
async fn webdav_verify(
    url: String,
    user: String,
    pass: String,
    proxy: String,
) -> Result<webdav::client::VerifiedRoot, String> {
    let client = webdav::client::build_client(proxy_arg(&proxy)).map_err(String::from)?;
    let nodes = webdav::client::propfind(&client, &url, &user, &pass, 0)
        .await
        .map_err(String::from)?;

    let root = nodes
        .into_iter()
        .find(|node| node.is_dir)
        .ok_or_else(|| {
            String::from(
                r#"{"kind":"badResponse","detail":"目标不是目录"}"#,
            )
        })?;

    Ok(webdav::client::VerifiedRoot {
        href: root.href,
        name: root.name,
    })
}

/// Download every page of one chapter directory into app-private storage.
///
/// When the listing contains a `.cbz` instead of loose pages, it is delegated to
/// [`webdav_fetch_cbz`]; the two shapes are otherwise indistinguishable to the caller.
#[tauri::command]
async fn webdav_fetch_dir(
    app: tauri::AppHandle,
    url: String,
    user: String,
    pass: String,
    proxy: String,
    root_id: String,
    book: String,
    chapter: String,
    on_event: tauri::ipc::Channel<webdav::FetchEvent>,
) -> Result<webdav::FetchSummary, String> {
    use tauri::Manager;

    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|err| String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        }))?;

    let client = webdav::client::build_client(proxy_arg(&proxy)).map_err(String::from)?;
    let nodes = webdav::client::propfind(&client, &url, &user, &pass, 1)
        .await
        .map_err(String::from)?;

    // The multistatus echoes the requested collection itself; only its children are pages.
    let base_path = webdav::client::comparable_path(&url);
    let children: Vec<webdav::DavNode> = nodes
        .into_iter()
        .filter(|node| webdav::client::comparable_path(&node.href) != base_path)
        .collect();

    let dest = webdav::disk::chapter_dir(&app_data, &root_id, &book, &chapter);
    let skip = webdav::disk::existing_pages(&dest);

    // A chapter published as a single archive. Detect it from the same listing that would
    // otherwise be read as loose pages, so the front end does not need to know the shape
    // in advance.
    if let Some(archive) = webdav::cbz::find_cbz(&children) {
        let cbz = webdav_fetch_cbz_inner(
            &client,
            &url,
            &archive.name,
            &user,
            &pass,
            &app_data,
            &root_id,
            &book,
            &chapter,
            on_event,
        )
        .await?;

        return Ok(webdav::FetchSummary {
            downloaded: cbz.pages.len(),
            skipped: 0,
            failed: Vec::new(),
        });
    }

    let files: Vec<webdav::DavNode> = children.into_iter().filter(|node| !node.is_dir).collect();

    webdav::client::fetch_dir(&client, &url, &user, &pass, &dest, files, skip, |event| {
        let _ = on_event.send(event);
    })
    .await
    .map_err(String::from)
}

/// Download a `.cbz` chapter, unpack it, and return its page index.
///
/// `url` is the directory containing the archive; the file name is passed separately so
/// this can be reached either directly or from [`webdav_fetch_dir`]'s CBZ branch.
#[tauri::command]
async fn webdav_fetch_cbz(
    app: tauri::AppHandle,
    url: String,
    user: String,
    pass: String,
    proxy: String,
    root_id: String,
    book: String,
    chapter: String,
    file: String,
    on_event: tauri::ipc::Channel<webdav::FetchEvent>,
) -> Result<webdav::cbz::CbzIndex, String> {
    use tauri::Manager;

    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|err| String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        }))?;

    let client = webdav::client::build_client(proxy_arg(&proxy)).map_err(String::from)?;

    webdav_fetch_cbz_inner(
        &client,
        &url,
        &file,
        &user,
        &pass,
        &app_data,
        &root_id,
        &book,
        &chapter,
        on_event,
    )
    .await
}

/// Shared body of the CBZ fetch, used both by the command and by the directory command
/// when the listing turns out to hold an archive.
#[allow(clippy::too_many_arguments)]
async fn webdav_fetch_cbz_inner(
    client: &reqwest::Client,
    dir_url: &str,
    file: &str,
    user: &str,
    pass: &str,
    app_data: &std::path::Path,
    root_id: &str,
    book: &str,
    chapter: &str,
    on_event: tauri::ipc::Channel<webdav::FetchEvent>,
) -> Result<webdav::cbz::CbzIndex, String> {
    let dest = webdav::disk::cbz_dir(app_data, root_id, book, chapter);
    let archive = webdav::cbz::archive_path(&dest);

    let _ = on_event.send(webdav::FetchEvent::Started { total: 0 });

    webdav::cbz::fetch_cbz(
        client,
        dir_url,
        file,
        user,
        pass,
        &archive,
        &dest,
        |done, total, name| {
            let _ = on_event.send(webdav::FetchEvent::Page {
                done,
                total,
                name: name.to_string(),
            });
        },
    )
    .await
    .map_err(String::from)
}

/// Absolute local directory holding a chapter's pages, plus the id used to key it.
///
/// The front end needs both the on-disk location (to build `convertFileSrc` URLs for the
/// reader) and the `root_id` (to address later requests). Deriving them here keeps the
/// layout in one place, so the sanitising and hashing rules are the Rust ones.
#[tauri::command]
fn webdav_cache_paths(
    app: tauri::AppHandle,
    endpoint: String,
    book: String,
    chapter: String,
) -> Result<webdav::disk::CachePaths, String> {
    use tauri::Manager;

    let app_data = app.path().app_data_dir().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        })
    })?;

    // The endpoint already contains any subdirectory, so it is the whole server identity.
    let root_id = webdav::disk::root_id(&endpoint);
    Ok(webdav::disk::CachePaths {
        root_id: root_id.clone(),
        dir: webdav::disk::chapter_dir(&app_data, &root_id, &book, &chapter)
            .to_string_lossy()
            .into_owned(),
        cbz_dir: webdav::disk::cbz_dir(&app_data, &root_id, &book, &chapter)
            .to_string_lossy()
            .into_owned(),
    })
}

/// Read the stored WebDAV password from the platform secret store.
///
/// Returns an empty string when nothing is stored, which is the first-run state.
#[tauri::command]
fn webdav_load_password() -> Result<String, String> {
    webdav::secret::load_password()
}

/// Store the WebDAV password in the platform secret store. An empty value clears it.
///
/// The value is never logged, never echoed into an error, and never returned to the
/// caller beyond the empty-string acknowledgement.
#[tauri::command]
fn webdav_save_password(password: String) -> Result<(), String> {
    if password.len() > 4096 {
        return Err(String::from(webdav::WebDavError::Io {
            detail: "密码过长".into(),
        }));
    }
    webdav::secret::save_password(&password)
}

/// Page files present in one chapter directory, already in page order.
///
/// Needed because a chapter downloaded once must be re-openable offline without asking
/// the server anything, and the local listing is the only record of what arrived. CBZ
/// pages carry a numeric prefix from extraction, so plain lexicographic order is already
/// page order.
#[tauri::command]
fn webdav_list_cached_pages(app: tauri::AppHandle, dir: String) -> Result<Vec<String>, String> {
    use tauri::Manager;

    let app_data = app.path().app_data_dir().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        })
    })?;

    let candidate = std::path::PathBuf::from(&dir);
    // This path comes from the front end, so it must not become a way to enumerate
    // arbitrary directories on the device.
    if !candidate.starts_with(&app_data) {
        return Err(String::from(webdav::WebDavError::Io {
            detail: "路径不在应用私有目录内".into(),
        }));
    }

    let mut names: Vec<String> = webdav::disk::existing_pages(&candidate)
        .into_keys()
        .collect();
    names.sort();
    Ok(names)
}

/// Bytes currently occupied by the WebDAV cache, for the offline shelf summary.
#[tauri::command]
fn webdav_cache_summary(app: tauri::AppHandle) -> Result<u64, String> {
    use tauri::Manager;

    let app_data = app.path().app_data_dir().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        })
    })?;

    Ok(webdav::disk::cache_bytes(&webdav::disk::cache_root(
        &app_data,
    )))
}

/// Drop one downloaded chapter from the local cache.
#[tauri::command]
fn webdav_remove_chapter(
    app: tauri::AppHandle,
    root_id: String,
    book: String,
    chapter: String,
) -> Result<(), String> {
    use tauri::Manager;

    let app_data = app.path().app_data_dir().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        })
    })?;

    let dir = webdav::disk::chapter_dir(&app_data, &root_id, &book, &chapter);
    webdav::disk::remove_dir_if_exists(&dir).map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: err.to_string(),
        })
    })
}

#[tauri::command]
async fn save_image_to_gallery(url: String, filename: String) -> Result<bool, String> {
    // Both variables are consumed only by the Android and iOS branches below; on the
    // desktop target this command is a stub, so the names are explicitly ignored there.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let _ = (&url, &filename);

    let image_data = if url.starts_with("http://") || url.starts_with("https://") {
        #[cfg(target_os = "android")]
        log::info!("📥 Downloading image from URL: {}", url);

        let response = reqwest::blocking::get(&url).map_err(|err| {
            #[cfg(target_os = "android")]
            log::error!("❌ Download failed: {}", err);
            format!("下载失败: {}", err)
        })?;

        response.bytes().map_err(|err| {
            #[cfg(target_os = "android")]
            log::error!("❌ Read bytes failed: {}", err);
            format!("读取数据失败: {}", err)
        })?
    } else if url.starts_with("blob:") || url.starts_with("data:") {
        #[cfg(target_os = "android")]
        log::error!("❌ Blob/Data URL not supported yet");
        return Err("暂不支持 blob/data URL".into());
    } else {
        #[cfg(target_os = "android")]
        log::error!("❌ Invalid URL scheme: {}", url);
        return Err("无效的图片 URL".into());
    };

    #[cfg(target_os = "android")]
    {
        log::info!("📦 Downloaded {} bytes, saving to gallery...", image_data.len());
        save_to_android_gallery(&image_data, &filename)
    }

    #[cfg(target_os = "ios")]
    {
        save_to_ios_photos(&image_data, &filename)
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = &image_data;
        log::warn!("⚠️ Platform not supported");
        Err("当前平台不支持保存到相册".into())
    }
}

#[cfg(target_os = "android")]
fn save_to_android_gallery(image_data: &[u8], filename: &str) -> Result<bool, String> {
    use std::fs;
    use std::path::PathBuf;

    let pictures_dir = PathBuf::from("/sdcard/Pictures/RedViewer");
    
    if !pictures_dir.exists() {
        fs::create_dir_all(&pictures_dir).map_err(|err| {
            log::error!("❌ Create directory failed: {}", err);
            format!("创建目录失败: {}", err)
        })?;
    }

    let file_path = pictures_dir.join(filename);
    
    fs::write(&file_path, image_data).map_err(|err| {
        log::error!("❌ Write file failed: {}", err);
        format!("写入文件失败: {}", err)
    })?;

    log::info!("✅ Image saved to: {:?}", file_path);

    Ok(true)
}

#[cfg(target_os = "ios")]
fn save_to_ios_photos(_image_data: &[u8], _filename: &str) -> Result<bool, String> {
    Err("iOS 平台保存功能暂未实现".into())
}
