mod applog;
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
    tauri::Builder::default()
        // Android WebView 拦掉 window.open；打开 APK 下载地址必须走 intent。
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            use tauri::Manager;
            // 落盘日志必须最先初始化：后面的任何 setup 失败、命令 panic 都要有记录。
            // 目录解析失败绝不能「就不记了」——真机上出现过 rv.log 整个缺席（只有 java.log），
            // 所以这里是一串兜底，并把每一步的失败原因写进 boot.txt 供下次取证。
            let kotlin_dir = app_log_dir(app.handle());
            let mut attempts: Vec<String> = Vec::new();
            let mut chosen: Option<std::path::PathBuf> = None;
            for (source, candidate) in [
                ("kotlin:AppLogBridge.logDir", kotlin_dir.clone()),
                ("tauri:app_log_dir", app.path().app_log_dir().map_err(|err| err.to_string())),
                (
                    "tauri:app_data_dir/logs",
                    app.path().app_data_dir().map(|dir| dir.join("logs")).map_err(|err| err.to_string()),
                ),
            ] {
                match candidate {
                    Ok(dir) => {
                        attempts.push(format!("{source} -> {}", dir.display()));
                        if chosen.is_none() {
                            chosen = Some(dir);
                        }
                    }
                    Err(err) => attempts.push(format!("{source} -> ERR {err}")),
                }
            }
            let dir = chosen.unwrap_or_else(|| {
                let fallback = std::env::temp_dir().join("rv-logs");
                attempts.push(format!("temp fallback -> {}", fallback.display()));
                fallback
            });
            let report = format!(
                "applog boot\nwhen: {}\nchosen: {}\n{}",
                applog::now_text(),
                dir.display(),
                attempts.join("\n")
            );
            // boot.txt 先写（不依赖 logger 是否注册成功），这是「rv.log 缺席」的唯一线索。
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(dir.join("boot.txt"), &report);
            applog::init(dir.clone());
            // 若 Kotlin 目录与最终使用的目录不同，两边各留一份 boot.txt，避免只有一份在
            // 分享快照覆盖不到的目录里。
            if let Ok(other) = kotlin_dir {
                if other != dir {
                    let _ = std::fs::create_dir_all(&other);
                    let _ = std::fs::write(other.join("boot.txt"), &report);
                }
            }
            log::info!("applog 目录解析：\n{}", report);

            // An interrupted download leaves `.part` files behind; they are never served
            // and would otherwise accumulate silently.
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
            webdav_verify,
            set_reader_orientation,
            download_and_install_update,
            fetch_update_feed,
            reader_system_bars,
            app_log_append,
            app_log_tail,
            app_log_clear,
            app_log_export,
            app_log_status
        ])
        .build(tauri::generate_context!())
        .expect("error while building redViewer mobile")
        .run(|_app, event| {
            // 正常退出要留标记，否则下次启动无法区分「崩溃」和「用户关掉」。
            if let tauri::RunEvent::Exit = event {
                applog::mark_clean_exit();
            }
        });
}

/// Android 上把日志放在 `getExternalFilesDir/logs`：无需 root、无需 debuggable 即可
/// `adb pull`，也是 FileProvider 分享的取源目录。
#[cfg(target_os = "android")]
fn app_log_dir(_app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use jni::objects::{JObject, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|err| format!("JavaVM: {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("attach: {err}"))?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };

    let class = find_app_class(&mut env, &activity, "AppLogBridge", "jsoneri/redviewer/mobile/AppLogBridge")?;
    let class_ref = env
        .new_global_ref(&class)
        .map_err(|err| format!("global ref: {err}"))?;
    let value = env
        .call_static_method(
            &class_ref,
            "logDir",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&activity)],
        )
        .map_err(|err| format!("AppLogBridge.logDir: {err}"))?
        .l()
        .map_err(|err| format!("logDir 返回值不是对象: {err}"))?;
    let path: String = env
        .get_string(&value.into())
        .map_err(|err| format!("读取 logDir 字符串: {err}"))?
        .into();
    Ok(std::path::PathBuf::from(path))
}

#[cfg(not(target_os = "android"))]
fn app_log_dir(_app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Err(String::from("非 Android 平台没有 AppLogBridge"))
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

    // 单次 WebDAV 二进制读取上限：WebView 侧主要用来取封面/单页图，256 MiB 已是
    // 远超合法用例的天花板；流式累计超了就中止，避免一次性 `bytes().await` 把内存吃满。
    const MAX_WEBDAV_GET_BYTES: u64 = 256 * 1024 * 1024;
    let mut body: Vec<u8> = Vec::new();
    let mut downloaded: u64 = 0;
    {
        use futures_util::StreamExt;
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|err| format!("读取响应失败: {}", err))?;
            downloaded = downloaded
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| String::from("响应字节数溢出"))?;
            if downloaded > MAX_WEBDAV_GET_BYTES {
                return Err(format!(
                    "响应超过大小上限（{} MB），已中止",
                    MAX_WEBDAV_GET_BYTES / (1024 * 1024)
                ));
            }
            body.extend_from_slice(&chunk);
        }
    }

    #[cfg(target_os = "android")]
    log::info!("📦 webdav_get 完成: {} bytes", downloaded);

    Ok(tauri::ipc::Response::new(body))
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
    // 路径含 `..` 直接拒绝：canonicalize 会把 `<app_data>/../../victim` 折叠成 victim，
    // 之后 starts_with 才否决就来不及了；组件级前缀也挡不住绝对路径跳转。
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(String::from(webdav::WebDavError::Io {
            detail: "路径含非法上级跳转".into(),
        }));
    }
    // 先 canonicalize 再比对前缀：starts_with 是组件级判定，软链/符号链接能把
    // 看起来在 app_data 下的路径指到外部，canonicalize 后才是真身。
    let app_data = app_data.canonicalize().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: format!("应用私有目录不可解析: {err}"),
        })
    })?;
    let candidate = candidate.canonicalize().map_err(|err| {
        String::from(webdav::WebDavError::Io {
            detail: format!("目录不存在或不可解析: {err}"),
        })
    })?;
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

#[cfg(target_os = "android")]
/// The Kotlin object that owns the orientation call, in `android-custom/OrientationController.kt`.
const ORIENTATION_CONTROLLER_CLASS: &str = "jsoneri/redviewer/mobile/OrientationController";
#[cfg(target_os = "android")]
/// JNI signature of `OrientationController.apply(activity: Activity, mode: Int): Int`.
const ORIENTATION_APPLY_SIGNATURE: &str = "(Landroid/app/Activity;I)I";

/// Lock the reader to one orientation and report the orientation the window actually got.
///
/// Neither Tauri/tao nor the Android WebView exposes orientation locking (evidence in
/// `R1-ORIENTATION-DECISION.md`), so the request travels one level down: this command hands
/// off to the `OrientationController` Kotlin object, which calls
/// `Activity.setRequestedOrientation` and reads `Activity.requestedOrientation` back.
///
/// The read-back is why the return type is `Result<i32, _>`. On Android 16 (API 36) with a
/// smallest width of at least 600dp, orientation requests are ignored *silently*: the setter
/// does nothing and the getter keeps reporting the old value. Handing the actual value to the
/// front end is what lets it show a "this device does not support locking" hint instead of
/// presenting a lock that never took effect.
/// Upper bound for waiting on a main-thread JNI result. The closures we schedule only
/// touch the window / system bar / a log file — if the main looper cannot run one of
/// them within seconds, the process is wedged anyway; an unbounded `recv()` would pin
/// a tokio worker forever and leave the JS promise (and any UI spinner) unsettled.
#[cfg(target_os = "android")]
const MAIN_THREAD_RESULT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

#[tauri::command]
async fn set_reader_orientation(app: tauri::AppHandle, mode: String) -> Result<i32, String> {
    #[cfg(target_os = "android")]
    {
        let requested = orientation_mode_value(&mode);
        log::info!("set_reader_orientation 收到 {mode:?} → 常量 {requested}");

        // `Activity.setRequestedOrientation` touches the window, so it must run on the Android
        // main thread, while this command runs on Tauri's async runtime. `run_on_main_thread`
        // only schedules the closure, so the result comes back over a channel. Waiting is safe:
        // the closure runs on the main thread, not on the runtime worker that is blocked here.
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            // A send error only means the caller gave up waiting; nothing to recover.
            let _ = sender.send(apply_reader_orientation(requested));
        })
        .map_err(|err| format!("无法调度 Android 主线程: {err}"))?;

        let result = receiver
            .recv_timeout(MAIN_THREAD_RESULT_TIMEOUT)
            .map_err(|err| format!("Android 主线程未在超时内返回方向结果: {err}"))?;
        if let Err(err) = &result {
            log::error!("set_reader_orientation 失败: {err}");
        }
        result
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, &mode);
        Err(String::from("屏幕方向锁定仅在 Android 上可用"))
    }
}

/// Map a stored setting value onto the `ActivityInfo.SCREEN_ORIENTATION_*` constant that
/// `Activity.setRequestedOrientation` expects.
///
/// `lock-portrait` / `lock-landscape` use `SENSOR_PORTRAIT` (7) / `SENSOR_LANDSCAPE` (6)
/// rather than plain `PORTRAIT` (1) / `LANDSCAPE` (0), so a locked reader still works when the
/// device is held upside down. The numbers are the ones `javap -constants` reports for
/// `android-36` (see `R1-ORIENTATION-DECISION.md` §3). An unrecognised value degrades to
/// `UNSPECIFIED` (-1), which is the `follow` behaviour.
#[cfg(target_os = "android")]
fn orientation_mode_value(mode: &str) -> i32 {
    match mode {
        "lock-portrait" => 7,
        "lock-landscape" => 6,
        "follow" => -1,
        other => {
            log::warn!("未知的阅读方向档位 {other:?}，按 follow 处理");
            -1
        }
    }
}

/// Call `OrientationController.apply` and return the orientation it read back.
///
/// Must run on the Android main thread. `ndk-context` is initialised by tao's Android glue
/// before `run()` is reached, so the `JavaVM` handle is already available.
#[cfg(target_os = "android")]
fn apply_reader_orientation(mode: i32) -> Result<i32, String> {
    use jni::objects::{JObject, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|err| format!("获取 JavaVM 失败: {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("附加当前线程到 JVM 失败: {err}"))?;

    // `ndk-context` documents this handle as the `Context` the app was started with, which for
    // a Tauri app is the `Activity`. It is checked rather than assumed: the JVM would only
    // complain further in, after the request had already been recorded as attempted.
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };
    let is_activity = env
        .is_instance_of(&activity, "android/app/Activity")
        .map_err(|err| format!("判断 Android 上下文类型失败: {err}"))?;
    if !is_activity {
        return Err(String::from("Android 上下文不是 Activity，无法锁定屏幕方向"));
    }

    let class = find_app_class(
        &mut env,
        &activity,
        "OrientationController",
        ORIENTATION_CONTROLLER_CLASS,
    )?;

    // Pass a global reference so `call_static_method` does not resolve the class by name a
    // second time, through the same loader that may have just missed it.
    let class_ref = env
        .new_global_ref(&class)
        .map_err(|err| format!("创建类全局引用失败: {err}"))?;
    let applied = env
        .call_static_method(
            &class_ref,
            "apply",
            ORIENTATION_APPLY_SIGNATURE,
            &[JValue::Object(&activity), JValue::Int(mode)],
        )
        .and_then(|value| value.i())
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("调用 OrientationController.apply 失败: {err}")
        })?;

    log::info!("阅读方向 {mode} → 回读 {applied}");
    Ok(applied)
}

// ===== 应用内升级：下载 APK → 拉起系统安装器 =====

#[cfg(target_os = "android")]
/// The Kotlin object that owns the install hand-off, in `android-custom/ApkInstaller.kt`.
const APK_INSTALLER_CLASS: &str = "jsoneri/redviewer/mobile/ApkInstaller";

/// 主线程上「查未知来源权限 + 拉安装器」的上限。安装只是 `startActivity`，正常在毫秒级
/// 返回；超过这个时间说明主 looper 已被别的东西卡住，继续 `recv()` 只会把 JS 的 promise
/// 和下载进度一起挂死。
#[cfg(target_os = "android")]
const APK_INSTALLER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// 进度事件的节流粒度：244 KiB 级的 APK 若按每个 chunk emit，WebView 侧的事件队列会先崩。
#[cfg(target_os = "android")]
const DOWNLOAD_PROGRESS_STEP_BYTES: u64 = 256 * 1024;

/// 一个真实 APK 不可能小于 1 MiB。比这更小的一律当「下到了错误页/重定向页」处理。
#[cfg(target_os = "android")]
const MIN_APK_BYTES: u64 = 1024 * 1024;

/// 应用内升级下载的 APK 上限：256 MiB 远大于 rv-app 当前 release 的几十 MB 量级，
/// 但能挡住恶意/错误的更新源把设备存储灌爆。流式累计超过即中止。
#[cfg(target_os = "android")]
const MAX_APK_BYTES: u64 = 256 * 1024 * 1024;

/// `update-download-progress` / `update-download-finished` 的事件负载。
///
/// `total` 为 0 表示服务端没给 `Content-Length`（chunked）：前端据此改显示「已下 MB」，
/// 否则会拿 0 当分母算出永远停在 0% 的进度。
#[cfg(target_os = "android")]
#[derive(Clone, serde::Serialize)]
struct UpdateDownloadProgress {
    downloaded: u64,
    total: u64,
}

/// 应用内升级：流式下载 APK 到缓存目录，校验通过后交给 Kotlin 侧拉起系统安装器。
///
/// 返回值是前端要区分处理的两种状态：
/// - `"installing"`：安装器已拉起；
/// - `"needs_permission"`：缺「安装未知应用」权限，已打开设置页，用户授权后需重试。
///
/// 下载错误一律走 `Err`（含 HTTP 非 2xx、内容不是 APK）：前端把 Err 文案直接展示给用户，
/// 所以这里每个分支都写成可读的中文，而不是 `err.to_string()` 的英文原文。
/// 拉取更新 feed 的原始 JSON。
///
/// WebView 里直接 `fetch` GitHub Release 资产会踩 CORS：`github.com` 的 302 跳转到
/// `release-assets.githubusercontent.com` 时响应不带 `access-control-allow-origin`，
/// 浏览器侧报 `TypeError: Failed to fetch`（服务器日志却能看到请求）。走 Rust 的
/// reqwest 没有同源限制，与桌面端 plugin-updater 的行为一致，生产环境同样适用。
#[tauri::command]
async fn fetch_update_feed(url: String) -> Result<String, String> {
    if !is_allowed_update_url(&url) {
        return Err(String::from("更新源地址不受信任（仅允许 https 或本机回环地址）"));
    }
    log::info!("[update] 拉取 feed {url}");
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|err| format!("创建 HTTP 客户端失败: {err}"))?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("请求更新源失败: {err}"))?;
    if !response.status().is_success() {
        return Err(format!("更新源返回 HTTP {}", response.status()));
    }
    response
        .text()
        .await
        .map_err(|err| format!("读取更新源失败: {err}"))
}

fn is_allowed_update_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with("https://")
        || trimmed.starts_with("http://127.0.0.1:")
        || trimmed.starts_with("http://127.0.0.1/")
        || trimmed.starts_with("http://localhost:")
        || trimmed.starts_with("http://localhost/")
}

#[tauri::command]
async fn download_and_install_update(
    app: tauri::AppHandle,
    url: String,
    version: String,
    expected_sha256: Option<String>,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        use futures_util::StreamExt;
        use sha2::{Digest, Sha256};
        use tauri::{Emitter, Manager};
        use tokio::io::AsyncWriteExt;

        if !is_allowed_update_url(&url) {
            return Err(String::from("安装包下载地址不受信任（仅允许 https 或本机回环地址）"));
        }
        let normalized_expected_sha = expected_sha256
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        if let Some(ref hex) = normalized_expected_sha {
            if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(String::from("更新源提供的安装包 SHA-256 校验值格式无效"));
            }
        }

        log::info!("[update] 应用内升级开始 version={version} url={url}");
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|err| format!("取应用缓存目录失败: {err}"))?;
        std::fs::create_dir_all(&cache_dir).map_err(|err| format!("创建缓存目录失败: {err}"))?;

        // 版本号来自远端 feed，只保留文件名安全字符：带 `/` 或 `:` 的 version 会让
        // `join` 变成子路径甚至绝对路径，安装时 FileProvider 也拒绝提供缓存目录之外的文件。
        let safe_version: String = version
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let apk_path = cache_dir.join(format!("rv-{safe_version}.apk"));
        // 先写 `.part`：中途失败/进程被杀时，半截文件不会顶掉上一份可用的完整包。
        let part_path = cache_dir.join(format!("rv-{safe_version}.apk.part"));

        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(30))
            .timeout(std::time::Duration::from_secs(300))
            .build()
            .map_err(|err| format!("创建 HTTP 客户端失败: {err}"))?;
        let response = client
            .get(&url)
            .send()
            .await
            .map_err(|err| format!("下载请求失败: {err}"))?;
        if !response.status().is_success() {
            let status = response.status();
            log::error!("[update] 下载失败 HTTP {status}");
            return Err(format!("下载失败: HTTP {status}"));
        }
        let total = response.content_length().unwrap_or(0);
        log::info!("[update] 响应 {}，Content-Length={total}", response.status());

        let mut stream = response.bytes_stream();
        let mut file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|err| format!("创建临时文件失败: {err}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut emitted_at: u64 = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(err) => {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    log::error!("[update] 下载中断: {err}");
                    return Err(format!("下载中断: {err}"));
                }
            };
            if let Err(err) = file.write_all(&chunk).await {
                let _ = tokio::fs::remove_file(&part_path).await;
                log::error!("[update] 写安装包失败: {err}");
                return Err(format!("写安装包失败: {err}"));
            }
            hasher.update(&chunk);
            downloaded += chunk.len() as u64;
            // 硬上限：恶意/损坏的更新源可以无限吐字节，没有上限就能吃满设备存储。
            // 用 checked_add 语义判断，超过立即中断并清理半截文件。
            if downloaded > MAX_APK_BYTES {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                log::error!("[update] APK 超过大小上限，中止下载 downloaded={downloaded}");
                return Err(format!(
                    "安装包大小超过上限（{} MB），已中止下载",
                    MAX_APK_BYTES / (1024 * 1024)
                ));
            }
            if downloaded - emitted_at >= DOWNLOAD_PROGRESS_STEP_BYTES
                || (total > 0 && downloaded >= total)
            {
                emitted_at = downloaded;
                // 事件只是 UI 反馈，发不出去不该让下载失败。
                let _ = app.emit(
                    "update-download-progress",
                    UpdateDownloadProgress { downloaded, total },
                );
            }
        }
        if let Err(err) = file.flush().await {
            let _ = tokio::fs::remove_file(&part_path).await;
            log::error!("[update] 刷新安装包缓存失败: {err}");
            return Err(format!("写入安装包失败: {err}"));
        }
        drop(file);
        log::info!("[update] 字节流结束 已下载={downloaded} 期望={total}");

        // 长度 + `PK` 头双重校验：GitHub 的 release 在文件被删/网络被劫持时会回 200 的
        // HTML 页，直接把它当 APK 交给安装器只会得到一句「解析软件包时出现问题」。
        let size = std::fs::metadata(&part_path).map(|meta| meta.len()).unwrap_or(0);
        let head = {
            use std::io::Read;
            let mut buffer = [0u8; 2];
            match std::fs::File::open(&part_path) {
                Ok(mut probe) => match probe.read_exact(&mut buffer) {
                    Ok(()) => buffer,
                    Err(_) => [0u8; 2],
                },
                Err(_) => [0u8; 2],
            }
        };
        if size < MIN_APK_BYTES || &head != b"PK" {
            let _ = std::fs::remove_file(&part_path);
            log::error!("[update] 下载内容不是 APK：size={size} head={head:?}");
            return Err(format!(
                "下载内容不是有效安装包（{size} 字节，可能拿到的是错误页）"
            ));
        }
        if let Some(expected_sha) = normalized_expected_sha {
            let actual_sha: String = hasher
                .finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            if actual_sha != expected_sha {
                let _ = std::fs::remove_file(&part_path);
                log::error!("[update] APK SHA-256 校验失败: expected={expected_sha} actual={actual_sha}");
                return Err(String::from("安装包 SHA-256 校验失败，已中止安装"));
            }
        }
        if let Err(err) = std::fs::rename(&part_path, &apk_path) {
            let _ = std::fs::remove_file(&part_path);
            log::error!("[update] 重命名安装包失败: {err}");
            return Err(format!("重命名安装包失败: {err}"));
        }
        log::info!("[update] 下载完成 {}（{size} 字节）", apk_path.display());
        let _ = app.emit(
            "update-download-finished",
            UpdateDownloadProgress { downloaded, total },
        );

        // JNI 与 `startActivity` 都必须在主线程：命令跑在 Tauri 的 async runtime 上，
        // `run_on_main_thread` 只负责调度，结果经 channel 回传（与 set_reader_orientation 同构）。
        let path_arg = apk_path.to_string_lossy().to_string();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            // 发送失败只说明调用方已经放弃等待，没有可恢复的状态。
            let _ = sender.send(install_apk_on_main_thread(&path_arg));
        })
        .map_err(|err| format!("无法调度 Android 主线程: {err}"))?;

        let outcome = receiver
            .recv_timeout(APK_INSTALLER_TIMEOUT)
            .map_err(|err| format!("Android 主线程未在超时内完成安装调度: {err}"))??;
        log::info!("[update] 安装流程返回 {outcome}");
        Ok(outcome)
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, &url, &version, &expected_sha256);
        Err(String::from("应用内安装仅在 Android 上可用"))
    }
}

/// 在主线程上完成「查权限 → 打开设置页 / 拉起安装器」。
///
/// 必须在 Android 主线程调用（`app.run_on_main_thread`）。`ndk-context` 由 tao 的 Android
/// glue 在 `run()` 之前注册，因此这里的 `JavaVM`/`Context` 一定可用；Activity 判定是照
/// `apply_reader_orientation` 的写法，宁可返回 Err 也不把 ClassCastException 抛给 Java。
#[cfg(target_os = "android")]
fn install_apk_on_main_thread(apk_path: &str) -> Result<String, String> {
    use jni::objects::{JObject, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|err| format!("获取 JavaVM 失败: {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("附加当前线程到 JVM 失败: {err}"))?;

    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };
    let is_activity = env
        .is_instance_of(&activity, "android/app/Activity")
        .map_err(|err| format!("判断 Android 上下文类型失败: {err}"))?;
    if !is_activity {
        return Err(String::from("Android 上下文不是 Activity，无法拉起安装器"));
    }

    let class = find_app_class(&mut env, &activity, "ApkInstaller", APK_INSTALLER_CLASS)?;
    let class_ref = env
        .new_global_ref(&class)
        .map_err(|err| format!("创建类全局引用失败: {err}"))?;

    let allowed = env
        .call_static_method(
            &class_ref,
            "canInstall",
            "(Landroid/content/Context;)Z",
            &[JValue::Object(&activity)],
        )
        .and_then(|value| value.z())
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("调用 ApkInstaller.canInstall 失败: {err}")
        })?;
    log::info!("[update] canRequestPackageInstalls={allowed}");

    if !allowed {
        // 设置页打不开要如实报错：前端会提示「请允许后重试」，用户却看不到任何设置页时
        // 这条提示等于死路。
        env.call_static_method(
            &class_ref,
            "openInstallSettings",
            "(Landroid/content/Context;)V",
            &[JValue::Object(&activity)],
        )
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("调用 ApkInstaller.openInstallSettings 失败: {err}")
        })?;
        return Ok(String::from("needs_permission"));
    }

    let java_path = env
        .new_string(apk_path)
        .map_err(|err| format!("构造安装包路径字符串失败: {err}"))?;
    let path_arg = JObject::from(java_path);
    env.call_static_method(
        &class_ref,
        "install",
        "(Landroid/content/Context;Ljava/lang/String;)V",
        &[JValue::Object(&activity), JValue::Object(&path_arg)],
    )
    .map_err(|err| {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        format!("调用 ApkInstaller.install 失败: {err}")
    })?;
    Ok(String::from("installing"))
}

/// 取一个 App 自己的 Kotlin 类。
///
/// `FindClass` 走的是「当前 Java 帧的 ClassLoader」；native 线程 attach 上来时没有这个上下文，
/// 因此先试 `FindClass`，再退回 Activity 自己的 `ClassLoader.loadClass`（两次都要清掉挂起的
/// 异常，否则后续 JNI 调用会连带失败）。
#[cfg(target_os = "android")]
fn find_app_class<'local>(
    env: &mut jni::JNIEnv<'local>,
    activity: &jni::objects::JObject<'local>,
    simple_name: &str,
    slashed_name: &str,
) -> Result<jni::objects::JClass<'local>, String> {
    match env.find_class(slashed_name) {
        Ok(class) => Ok(class),
        Err(find_err) => {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            load_app_class(env, activity, simple_name)
                .map_err(|err| format!("查找 {slashed_name} 失败: {err}（FindClass: {find_err}）"))
        }
    }
}

#[cfg(target_os = "android")]
fn load_app_class<'local>(
    env: &mut jni::JNIEnv<'local>,
    activity: &jni::objects::JObject<'local>,
    simple_name: &str,
) -> Result<jni::objects::JClass<'local>, String> {
    use jni::objects::{JClass, JValue};

    // Every JNI call below can leave a pending exception (ClassNotFoundException from
    // `loadClass`, NoSuchMethodError from `getClassLoader` under minification). These
    // helpers run on the Android main thread: returning with a pending exception throws
    // it into the Java caller and hard-crashes instead of degrading to the `Err` string
    // the TS side expects. Clear before every bail-out.
    let activity_class = env
        .call_method(activity, "getClass", "()Ljava/lang/Class;", &[])
        .and_then(|value| value.l())
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("调用 Activity.getClass 失败: {err}")
        })?;
    let loader = env
        .call_method(activity_class, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("取 Activity 的 ClassLoader 失败: {err}")
        })?;
    let name = env
        .new_string(format!("jsoneri.redviewer.mobile.{simple_name}"))
        .map_err(|err| format!("构造类名失败: {err}"))?;
    let loaded = env
        .call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .and_then(|value| value.l())
        .map_err(|err| {
            // The expected failure path under release minify: ClassNotFoundException.
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("ClassLoader.loadClass 失败: {err}")
        })?;

    // SAFETY: `ClassLoader.loadClass` returns a `java.lang.Class` instance.
    Ok(unsafe { JClass::from_raw(loaded.into_raw()) })
}

// ===== 阅读器系统栏 + 落盘日志命令 =====

#[cfg(target_os = "android")]
/// The Kotlin object that owns the system-bar call, in `android-custom/ReaderWindow.kt`.
const READER_WINDOW_CLASS: &str = "jsoneri/redviewer/mobile/ReaderWindow";
#[cfg(target_os = "android")]
/// JNI signature of `ReaderWindow.setStatusBarHidden(activity: Activity, hidden: Boolean): Int`.
const READER_WINDOW_SIGNATURE: &str = "(Landroid/app/Activity;Z)I";

/// 阅读器横屏沉浸：隐藏 / 恢复系统状态栏。
///
/// 为什么需要：rv-app 是 targetSdk 36 的 edge-to-edge 应用，Android 16 的横屏里状态栏仍然常驻，
/// 直接压在 WebView 顶部 —— `100dvh` 里被它占掉一条，读者视角就是「画面又矮了一截」。
/// 隐藏之后视口才等于屏幕；前端按返回值决定是否继续保留安全区 padding（0 = ROM 拒绝或抛异常，
/// 此时必须保留，不能硬贴边）。
///
/// 返回 1 = 控制器调用成功；0 = 失败（前端保留安全区）。
#[tauri::command]
async fn reader_system_bars(app: tauri::AppHandle, hidden: bool) -> Result<i32, String> {
    #[cfg(target_os = "android")]
    {
        // 同 `set_reader_orientation`：窗口操作只能在主线程做，结果用 channel 回传。
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = sender.send(apply_reader_system_bars(hidden));
        })
        .map_err(|err| format!("无法调度 Android 主线程: {err}"))?;

        receiver
            .recv_timeout(MAIN_THREAD_RESULT_TIMEOUT)
            .map_err(|err| format!("Android 主线程未在超时内返回系统栏结果: {err}"))?
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, hidden);
        Err(String::from("系统栏控制仅在 Android 上可用"))
    }
}

#[cfg(target_os = "android")]
fn apply_reader_system_bars(hidden: bool) -> Result<i32, String> {
    use jni::objects::{JObject, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|err| format!("获取 JavaVM 失败: {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("附加当前线程到 JVM 失败: {err}"))?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };

    if !env
        .is_instance_of(&activity, "android/app/Activity")
        .map_err(|err| format!("判断 Android 上下文类型失败: {err}"))?
    {
        return Err(String::from("Android 上下文不是 Activity，无法控制系统栏"));
    }

    let class = find_app_class(&mut env, &activity, "ReaderWindow", READER_WINDOW_CLASS)?;
    let class_ref = env
        .new_global_ref(&class)
        .map_err(|err| format!("创建类全局引用失败: {err}"))?;
    let applied = env
        .call_static_method(
            &class_ref,
            "setStatusBarHidden",
            READER_WINDOW_SIGNATURE,
            &[JValue::Object(&activity), JValue::Bool(hidden as u8)],
        )
        .and_then(|value| value.i())
        .map_err(|err| {
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            format!("调用 ReaderWindow.setStatusBarHidden 失败: {err}")
        })?;

    log::info!("阅读器系统状态栏 hidden={hidden} → 结果 {applied}");
    Ok(applied)
}

#[derive(serde::Deserialize)]
struct AppLogEntry {
    level: String,
    message: String,
}

/// 前端日志桥接：一次 IPC 携带一批行，避免每行一次 invoke。
///
/// 文件 IO 命令必须 `async`：Tauri 在 Android 上把同步命令直接跑在 IPC 线程（= 主线程），
/// `append_from_web` 的批量写 + 轮转清理会卡 UI；async 命令由 tauri 派发到异步运行时。
#[tauri::command(async)]
fn app_log_append(entries: Vec<AppLogEntry>) {
    applog::append_from_web(entries.into_iter().map(|entry| (entry.level, entry.message)).collect());
}

/// 只读尾部：默认 400 行，上限 5000（一次读太多会卡住 WebView 的渲染线程）。
#[tauri::command(async)]
fn app_log_tail(max_lines: Option<usize>) -> String {
    applog::tail(max_lines.unwrap_or(400).clamp(1, 5000))
}

#[derive(serde::Serialize)]
struct AppLogStatus {
    dir: Option<String>,
    bytes: u64,
    files: usize,
    /// 保留策略随状态一起下发：前端不再自己写一份会漂移的数字。
    retention_days: u64,
    max_total_bytes: u64,
    max_file_bytes: u64,
    files_per_log: usize,
}

#[tauri::command(async)]
fn app_log_status() -> AppLogStatus {
    let policy = applog::policy();
    AppLogStatus {
        dir: applog::dir().map(|dir| dir.display().to_string()),
        bytes: applog::current_bytes(),
        files: applog::files().len(),
        retention_days: policy.retention_days,
        max_total_bytes: policy.max_total_bytes,
        max_file_bytes: policy.max_file_bytes,
        files_per_log: policy.files_per_log,
    }
}

#[tauri::command(async)]
fn app_log_clear() -> Result<String, String> {
    applog::clear()?;
    log::warn!("用户清空了落盘日志");
    Ok(String::from("日志已清空"))
}

/// 导出 = 拼一份快照 + 拉起系统分享。日志在 App 私有目录里，普通用户没有文件管理器路径，
/// 分享面板（微信/邮件/文件传输）是唯一不依赖 adb 的取走方式。
#[tauri::command]
async fn app_log_export(app: tauri::AppHandle) -> Result<String, String> {
    let snapshot = applog::snapshot()?;
    applog::prune_snapshots();
    let display = snapshot.display().to_string();

    #[cfg(target_os = "android")]
    {
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let target = snapshot.clone();
        app.run_on_main_thread(move || {
            let _ = sender.send(share_log(&target));
        })
        .map_err(|err| format!("无法调度 Android 主线程: {err}"))?;
        let message = receiver
            .recv_timeout(MAIN_THREAD_RESULT_TIMEOUT)
            .map_err(|err| format!("Android 主线程未在超时内返回分享结果: {err}"))??;
        log::info!("日志快照 {display} 已交给分享面板: {message}");
        Ok(message)
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = &app;
        log::info!("日志快照已生成: {display}");
        Ok(display)
    }
}

#[cfg(target_os = "android")]
fn share_log(path: &std::path::Path) -> Result<String, String> {
    use jni::objects::{JObject, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|err| format!("获取 JavaVM 失败: {err}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| format!("附加当前线程到 JVM 失败: {err}"))?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };

    let class = find_app_class(&mut env, &activity, "AppLogBridge", "jsoneri/redviewer/mobile/AppLogBridge")?;
    let class_ref = env
        .new_global_ref(&class)
        .map_err(|err| format!("创建类全局引用失败: {err}"))?;
    let target = env
        .new_string(path.display().to_string())
        .map_err(|err| format!("构造日志路径失败: {err}"))?;
    let message = env
        .call_static_method(
            &class_ref,
            "share",
            "(Landroid/app/Activity;Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&activity), JValue::Object(&target)],
        )
        .and_then(|value| value.l())
        .map_err(|err| format!("调用 AppLogBridge.share 失败: {err}"))?;
    let message: String = env
        .get_string(&message.into())
        .map_err(|err| format!("读取分享结果失败: {err}"))?
        .into();
    Ok(message)
}
