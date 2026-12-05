//! HTTP transport, PROPFIND, and 207 parsing.

use futures_util::StreamExt;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE,
};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

use super::disk;

/// `Depth` is not one of reqwest's named header constants, so it is built from its
/// well-known field name (RFC 4918 §10.2).
fn depth_header() -> HeaderName {
    HeaderName::from_static("depth")
}

/// Errors are surfaced to the front end as a `code` so the UI can write copy that is
/// actionable rather than quoting protocol vocabulary.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WebDavError {
    /// Wrong credentials: a 401, or OpenList's `403 Invalid credentials`. Terminal:
    /// retrying with the same credentials is pointless.
    Unauthorized,
    /// A genuine 403: the account exists but may not read this tree. OpenList
    /// needs its own "Webdav 读取" switch turned on. A 403 whose body says
    /// `Invalid credentials` is classified as [`WebDavError::Unauthorized`] instead.
    Forbidden,
    /// 404. Terminal under a standard tree: it means the configured path is wrong.
    /// (This is deliberately *not* the old "waiting for publish" retryable case.)
    NotFound,
    /// Transport failed, or the server did not answer.
    Unreachable { detail: String },
    /// A 5xx. Retryable with backoff.
    ServerError { status: u16 },
    /// Any other non-success status.
    Http { status: u16 },
    /// The response was well-formed HTTP but not parseable as a 207 multistatus.
    BadResponse { detail: String },
    /// A downloaded `.cbz` is not a ZIP archive (e.g. an upload placeholder).
    /// Terminal: replaying the same bytes cannot make it a valid archive.
    InvalidCbz { detail: String },
    /// Local filesystem failure.
    Io { detail: String },
    /// The platform credential store could not be opened or used. This happens
    /// before any HTTP request is made, so retrying the request cannot fix it and
    /// reporting it as `unreachable` would send the user to check their network.
    Credential { detail: String },
}

impl WebDavError {
    fn from_status(status: StatusCode) -> Self {
        match status.as_u16() {
            401 => Self::Unauthorized,
            403 => Self::Forbidden,
            404 | 410 => Self::NotFound,
            500..=599 => Self::ServerError {
                status: status.as_u16(),
            },
            other => Self::Http { status: other },
        }
    }

    /// OpenList answers wrong WebDAV credentials with `403 Invalid credentials` rather
    /// than `401`. Classifying on the body keeps a real permission failure from being
    /// reported as wrong credentials — the mirror image of the bug this fixes.
    pub(crate) fn from_forbidden_body(body: &str) -> Self {
        if body.to_ascii_lowercase().contains("invalid credentials") {
            Self::Unauthorized
        } else {
            Self::Forbidden
        }
    }

    pub fn unreachable(err: &reqwest::Error) -> Self {
        if err.is_timeout() {
            return Self::Unreachable {
                detail: "请求超时".into(),
            };
        }
        Self::Unreachable {
            detail: err.to_string(),
        }
    }
}

impl From<WebDavError> for String {
    fn from(value: WebDavError) -> Self {
        // The front end parses this JSON; a bare string would lose the classification.
        serde_json::to_string(&value).unwrap_or_else(|_| r#"{"kind":"io"}"#.to_string())
    }
}

/// Classify a failed HTTP response.
///
/// Only a 403 needs its body read: OpenList uses `403 Invalid credentials` for wrong
/// credentials, while an ordinary 403 (the "Webdav 读取" switch off, or a Depth-less
/// PROPFIND refused by the fixture) is a real permission failure. The body is the only
/// way to tell them apart; if it cannot be read, degrade to a plain `Forbidden` rather
/// than guessing "wrong credentials" and sending the user to retype a correct value.
async fn error_from_response(response: reqwest::Response, status: StatusCode) -> WebDavError {
    if status == StatusCode::FORBIDDEN {
        let body = response.text().await.unwrap_or_default();
        return WebDavError::from_forbidden_body(&body);
    }
    WebDavError::from_status(status)
}

/// Build the one shared HTTP client.
///
/// # Why compression is disabled twice over
///
/// OpenList's Quark driver, when the client advertises `gzip`, returns a gzipped body
/// but omits `Content-Encoding` while leaving `Content-Length` at the *uncompressed*
/// size. That is a framing error, and it reproduces every time.
///
/// Two independent defences are needed:
///
/// 1. `.no_gzip()` and friends — documented to "exist even if the optional gzip feature
///    is not enabled", so they hold regardless of how reqwest's features get merged.
/// 2. An explicit `Accept-Encoding: identity` default header — reqwest only injects its
///    own `Accept-Encoding` when the request "headers do not already contain an
///    Accept-Encoding and Range", so setting it makes that condition permanently false.
///
/// Today no compression crate is in our dependency tree, so (1) is structurally
/// redundant; but `flate2` (via `png`) and `brotli` (via `tauri-codegen`/`tauri-utils`)
/// are already present, and `tauri` itself depends on `reqwest`, so Cargo feature
/// unification could silently re-enable it later.
///
/// No `timeout()` is set: reqwest documents it as a *total* deadline for the whole
/// request, which would abort legitimately slow large downloads. `read_timeout` bounds
/// the gap between reads instead.
pub fn build_client(proxy: Option<&str>) -> Result<reqwest::Client, WebDavError> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));

    let mut builder = reqwest::Client::builder()
        .default_headers(headers)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(6);

    // A proxy is required to reach hosts that are only routable through one, which is the
    // normal case for a mirror or a self-hosted server behind a tunnel. `reqwest` rejects a
    // malformed URL here, so an unparseable value surfaces as a configuration error rather
    // than a silent direct connection that would fail later with a confusing timeout.
    if let Some(proxy) = proxy.map(str::trim).filter(|value| !value.is_empty()) {
        let normalized = normalize_proxy_url(proxy);
        builder = builder.proxy(reqwest::Proxy::all(&normalized).map_err(|err| {
            WebDavError::BadResponse {
                detail: format!("代理地址无法解析：{}", err),
            }
        })?);
    }

    builder.build().map_err(|err| WebDavError::Unreachable {
        detail: err.to_string(),
    })
}

/// Accept the bare `host:port` form the CGS proxy field uses, as well as a full URL.
///
/// The rest of the app stores proxies as `127.0.0.1:7890` with no scheme, so accepting that
/// shape here keeps one habit for the user rather than two.
pub fn normalize_proxy_url(proxy: &str) -> String {
    let trimmed = proxy.trim();
    if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{}", trimmed)
    }
}

fn authorize(
    request: reqwest::RequestBuilder,
    user: &str,
    pass: &str,
) -> reqwest::RequestBuilder {
    if user.is_empty() {
        request
    } else {
        request.basic_auth(user, Some(pass))
    }
}

/// One entry in a `207 Multi-Status` response.
///
/// Serialised straight across the Tauri IPC boundary, where the front end reads
/// `isDir` / `contentType`. The `rename_all` is part of that contract, not cosmetic:
/// without it every node arrives with `is_dir` and the UI sees every directory as a
/// file (an empty book list).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DavNode {
    /// Path as sent by the server, percent-decoded. Used for display and for building
    /// child URLs; always resolved to an absolute path against the request URL.
    pub href: String,
    /// Last path segment, percent-decoded.
    pub name: String,
    pub is_dir: bool,
    /// `None` when the server did not report `getcontentlength`.
    pub size: Option<u64>,
    pub modified: Option<String>,
    pub content_type: Option<String>,
    pub etag: Option<String>,
}

/// Minimal property set: what the browser needs to tell directories from files and to
/// show sizes, and nothing more.
///
/// This must not begin with a newline. The raw-string form would start with `\n`, and a
/// leading blank line inside a request body makes some servers (including Python's
/// `http.server`, and by extension several embedded DAV implementations) fail to parse the
/// request at all, answering 400 before WebDAV is even reached.
const PROPFIND_BODY: &str = concat!(
    r#"<?xml version="1.0" encoding="utf-8"?>"#,
    r#"<D:propfind xmlns:D="DAV:"><D:prop>"#,
    "<D:displayname/><D:getcontentlength/><D:getlastmodified/>",
    "<D:resourcetype/><D:getcontenttype/><D:getetag/>",
    "</D:prop></D:propfind>",
);

/// `PROPFIND` at `depth` (only 0 or 1 are ever used).
///
/// A `Depth` header is always sent. RFC 4918 requires clients to submit one, and a
/// server that receives none "SHOULD treat a request without a Depth header as if a
/// `Depth: infinity` header was included" — which would silently walk the entire tree.
/// Servers must support `0` and `1`; `infinity` is only a SHOULD and may be refused
/// outright with 403 `propfind-finite-depth`.
pub async fn propfind(
    client: &reqwest::Client,
    url: &str,
    user: &str,
    pass: &str,
    depth: u8,
) -> Result<Vec<DavNode>, WebDavError> {
    propfind_with_depth_header(client, url, user, pass, Some(depth)).await
}

/// PROPFIND with an explicit or deliberately absent `Depth` header.
///
/// `None` exists only so a test can prove the server-side consequence of omitting it; the
/// app never calls it that way.
pub(crate) async fn propfind_with_depth_header(
    client: &reqwest::Client,
    url: &str,
    user: &str,
    pass: &str,
    depth: Option<u8>,
) -> Result<Vec<DavNode>, WebDavError> {
    let method = Method::from_bytes(b"PROPFIND").expect("PROPFIND is a valid method token");

    let mut request = client
        .request(method, url)
        .header(CONTENT_TYPE, "application/xml; charset=utf-8")
        // Content-Length must be set by hand. `PROPFIND` is not one of the methods reqwest
        // recognises as body-bearing, so it classifies the body as "ambiguous" and omits
        // the length. A server then cannot tell where the body ends on a keep-alive
        // connection, and the next request on that socket is parsed as a continuation of
        // this one — observed as the server reading our XML followed by the next request
        // line as a single malformed request, answering 400 and losing that page.
        .header(CONTENT_LENGTH, PROPFIND_BODY.len())
        .body(PROPFIND_BODY);

    if let Some(depth) = depth {
        request = request.header(depth_header(), depth.to_string());
    }

    let response = authorize(request, user, pass)
        .send()
        .await
        .map_err(|err| WebDavError::unreachable(&err))?;

    let status = response.status();
    // 207 is the only success status for a multistatus response.
    if status != StatusCode::MULTI_STATUS {
        return Err(error_from_response(response, status).await);
    }

    let body = response
        .text()
        .await
        .map_err(|err| WebDavError::unreachable(&err))?;

    parse_multistatus(&body, url)
}

/// Test-only handle on the 207 parser, so the edge-case table can be asserted directly.
#[cfg(test)]
pub(crate) fn parse_multistatus_for_test(
    body: &str,
    request_url: &str,
) -> Result<Vec<DavNode>, WebDavError> {
    parse_multistatus(body, request_url)
}

/// Parse a `207 Multi-Status` body.
///
/// Real servers vary in ways that forbid string matching:
///
/// - The namespace prefix is arbitrary (`D:`, `d:`, `lp1:`), so elements are matched on
///   the `{DAV:}` namespace, not on a prefix.
/// - `href` is percent-encoded; it is decoded for display and comparison but must be
///   re-encoded when used in a request.
/// - `href` may be relative (no leading `/`), so it is resolved against the *request*
///   URL rather than assumed to be rooted.
/// - A `response` may carry several `propstat` blocks, and non-200 ones (404 for
///   properties the server does not support) must be skipped without failing the entry.
/// - Directory-ness comes from `resourcetype` containing a `<collection/>`, not from a
///   trailing slash on `href`.
fn parse_multistatus(body: &str, request_url: &str) -> Result<Vec<DavNode>, WebDavError> {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let mut reader = Reader::from_str(body);
    reader.config_mut().trim_text(true);

    let mut nodes = Vec::new();

    // Per-`response` accumulators.
    let mut href: Option<String> = None;
    let mut is_dir = false;
    let mut size: Option<u64> = None;
    let mut modified: Option<String> = None;
    let mut content_type: Option<String> = None;
    let mut etag: Option<String> = None;

    // State machine. `propstat_ok` starts true so that a server which omits <status>
    // entirely (some do, when everything succeeded) still yields values.
    let mut in_response = false;
    let mut propstat_ok = true;
    let mut current_tag: Option<String> = None;

    loop {
        let event = reader.read_event().map_err(|err| WebDavError::BadResponse {
            detail: format!("XML 解析失败: {}", err),
        })?;

        match event {
            Event::Start(ref element) | Event::Empty(ref element) => {
                let is_empty = matches!(event, Event::Empty(_));
                let name = local_name(element.name().as_ref());

                match name.as_str() {
                    "response" => {
                        in_response = true;
                        href = None;
                        is_dir = false;
                        size = None;
                        modified = None;
                        content_type = None;
                        etag = None;
                        // A response with no propstat at all is judged on its own merits.
                        propstat_ok = true;
                        current_tag = None;
                    }
                    "propstat" => {
                        // Assume usable until a <status> says otherwise. Buffalo/older
                        // servers omit the status when everything is 200.
                        propstat_ok = true;
                        current_tag = None;
                    }
                    // <D:collection/> is self-closing, so it only ever arrives as `Empty`.
                    // Recognising it under `Start` alone would mark every directory as a
                    // file.
                    "collection" => is_dir = true,
                    "href" | "getcontentlength" | "getlastmodified" | "getcontenttype"
                    | "getetag" | "status" | "displayname" => {
                        current_tag = Some(name);
                    }
                    _ => {}
                }

                // A self-closing element carries no text, so its tag must not stay pending:
                // leaving it queued would mis-attribute the next sibling's text to it.
                if is_empty {
                    current_tag = None;
                }
            }
            Event::Text(ref text) => {
                let Some(tag) = current_tag.as_deref() else {
                    continue;
                };
                let value = text
                    .decode()
                    .map(|cow| cow.into_owned())
                    .unwrap_or_else(|_| String::from_utf8_lossy(text.as_ref()).into_owned());

                if tag == "status" {
                    // e.g. "HTTP/1.1 200 OK". A non-200 propstat describes properties the
                    // server does not support (commonly 404); its values must be ignored
                    // without failing the whole entry.
                    propstat_ok = value.contains(" 200 ") || value.contains(" 200\t");
                    current_tag = None;
                    continue;
                }

                if !propstat_ok {
                    // Text from an untrusted propstat: drop it, and clear the pending tag
                    // so it cannot leak into the next element.
                    current_tag = None;
                    continue;
                }

                match tag {
                    "href" => href = Some(value),
                    "getcontentlength" => size = value.trim().parse::<u64>().ok(),
                    "getlastmodified" => modified = Some(value),
                    "getcontenttype" => content_type = Some(value),
                    "getetag" => etag = Some(value),
                    // displayname is intentionally ignored: it may be empty, and the URL
                    // segment is the authority for naming.
                    _ => {}
                }
                current_tag = None;
            }
            Event::End(ref element) => {
                let name = local_name(element.name().as_ref());
                if name == "response" && in_response {
                    in_response = false;
                    if let Some(raw_href) = href.take() {
                        let absolute = resolve_href(&raw_href, request_url);
                        // A multistatus normally echoes the requested collection itself.
                        // It is a legitimate node (Depth: 1 needs it to describe the
                        // directory), so it is kept; callers filter by comparing hrefs.
                        let name = last_segment(&absolute);
                        if !name.is_empty() {
                            nodes.push(DavNode {
                                href: absolute,
                                name,
                                is_dir,
                                size: if is_dir { None } else { size },
                                modified: modified.take(),
                                content_type: content_type.take(),
                                etag: etag.take(),
                            });
                        }
                    }
                }
                current_tag = None;
            }
            Event::Eof => break,
            _ => {}
        }
    }

    Ok(nodes)
}

/// Strip any namespace prefix from a qualified name. quick-xml gives us `D:href` or
/// `lp1:response`; the prefix itself is arbitrary and meaningless.
fn local_name(qualified: &[u8]) -> String {
    let text = String::from_utf8_lossy(qualified);
    match text.rsplit_once(':') {
        Some((_, local)) => local.to_string(),
        None => text.into_owned(),
    }
}

/// Percent-decode a path segment or full path, interpreting the bytes as UTF-8.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Resolve an `href` from a 207 body into an absolute path.
///
/// Servers may answer with a rooted path (`/dav/a/b/`), an absolute URL, or a relative
/// reference (`relative-oops.txt`). Assuming a leading slash would build a wrong path:
/// the observed relative form resolves *inside the requested collection*, not at the
/// server root.
///
/// The base is the request URL as given, with its trailing slash normalised. Plain
/// RFC 3986 resolution would drop the last segment of a slash-less request path, which
/// for `PROPFIND /demo` would yield `/relative-oops.txt`; WebDAV servers mean
/// `/demo/relative-oops.txt`. Trailing-slash normalisation is therefore applied first.
fn resolve_href(href: &str, request_url: &str) -> String {
    let decoded = percent_decode(href.trim());

    // Absolute URL: strip scheme+authority and keep the path.
    if let Some(rest) = decoded
        .strip_prefix("http://")
        .or_else(|| decoded.strip_prefix("https://"))
    {
        return match rest.find('/') {
            Some(slash) => rest[slash..].to_string(),
            None => "/".to_string(),
        };
    }

    if decoded.starts_with('/') {
        return decoded;
    }

    // Relative: join onto the requested collection, treated as a directory.
    let mut base = path_of(request_url);
    if !base.ends_with('/') {
        base.push('/');
    }

    format!("{}{}", base, decoded)
}

/// Extract the path component of an absolute URL (`/dav/a/b/` from
/// `http://host:8080/dav/a/b/`). Returns the input unchanged when it is already a path.
pub fn path_of(url: &str) -> String {
    let after_scheme = match url.find("://") {
        Some(index) => &url[index + 3..],
        None => return url.to_string(),
    };
    match after_scheme.find('/') {
        Some(slash) => after_scheme[slash..].to_string(),
        None => "/".to_string(),
    }
}

/// Put a request URL and a decoded 207 `href` into one comparison form.
///
/// `resolve_href()` percent-decodes hrefs, while request URLs keep percent-encoded
/// Unicode segments. Comparing those raw strings leaves a Chinese/Japanese collection
/// as its own clickable child (qa-ui ⑤ FAIL); both sides must be decoded first.
pub fn comparable_path(url_or_path: &str) -> String {
    let path = path_of(url_or_path);
    percent_decode(&path).trim_end_matches('/').to_string()
}

/// Last path segment, ignoring a trailing slash.
fn last_segment(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rsplit_once('/') {
        Some((_, last)) => last.to_string(),
        None => trimmed.to_string(),
    }
}

/// Progress event streamed to the front end during a directory fetch.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum FetchEvent {
    /// Total page count known, before any bytes move.
    Started { total: usize },
    /// One page finished.
    Page {
        done: usize,
        total: usize,
        name: String,
    },
    /// One page failed; the transfer continues.
    Failed { name: String },
}

#[derive(Debug, Clone, Serialize)]
pub struct FetchSummary {
    pub downloaded: usize,
    pub skipped: usize,
    pub failed: Vec<String>,
}

/// Fetch every page of one chapter directory into `dest`.
///
/// Concurrency is bounded by [`MAX_CONCURRENT_FETCH`]. Bounding it here rather than via
/// the connection pool is required: `pool_max_idle_per_host` defaults to `usize::MAX`
/// and, as its name says, only bounds *idle* connections, so it does not limit fan-out.
const MAX_CONCURRENT_FETCH: usize = 6;

#[allow(clippy::too_many_arguments)]
pub async fn fetch_dir(
    client: &reqwest::Client,
    url: &str,
    user: &str,
    pass: &str,
    dest: &std::path::Path,
    files: Vec<DavNode>,
    skip: HashMap<String, u64>,
    mut on_event: impl FnMut(FetchEvent),
) -> Result<FetchSummary, WebDavError> {
    let total = files.len();
    on_event(FetchEvent::Started { total });

    let mut results = futures_util::stream::iter(files.into_iter().map(|node| {
        let client = client.clone();
        let url = url.to_string();
        let user = user.to_string();
        let pass = pass.to_string();
        let dest = dest.to_path_buf();
        let skip = skip.clone();

        async move {
            // 远端名字不可信：服务端可能返回 `../x`、`/abs`、`a\b`。
            // 远端 URL 用原名（否则会 404），但本地落盘 / skip 键 / 失败回报一律用清洗后的
            // 名字，保证幂等键与磁盘一致，且攻击者无法用分隔符逃出 dest。
            let remote_name = node.name.clone();
            let name = super::disk::sanitize_segment(&remote_name);

            // Idempotence, matching the producer's semantics: same path and same size
            // means the bytes are already here.
            if let (Some(remote_size), Some(local_size)) = (node.size, skip.get(&name).copied()) {
                if remote_size == local_size {
                    return (name, Outcome::Skipped);
                }
            }

            // Re-encode the path for the request; `node.href` is decoded for display.
            let page_url = format!(
                "{}/{}",
                url.trim_end_matches('/'),
                encode_path_segment(&remote_name)
            );
            let target = dest.join(&name);

            match download_page_with_retry(&client, &page_url, &user, &pass, &target).await {
                Ok(_) => (name, Outcome::Downloaded),
                Err(_) => (name, Outcome::Failed),
            }
        }
    }))
    .buffer_unordered(MAX_CONCURRENT_FETCH);

    let mut downloaded = 0;
    let mut skipped = 0;
    let mut failed = Vec::new();
    let mut done = 0;

    while let Some((name, outcome)) = results.next().await {
        done += 1;
        match outcome {
            Outcome::Downloaded => downloaded += 1,
            Outcome::Skipped => skipped += 1,
            Outcome::Failed => {
                failed.push(name.clone());
                on_event(FetchEvent::Failed { name: name.clone() });
            }
        }
        on_event(FetchEvent::Page {
            done,
            total,
            name: name.clone(),
        });
    }

    Ok(FetchSummary {
        downloaded,
        skipped,
        failed,
    })
}

enum Outcome {
    Downloaded,
    Skipped,
    Failed,
}

/// Percent-encode one path segment (RFC 3986 `pchar` plus `/` left to the caller).
///
/// Chinese book and chapter names are the normal case here, not an edge case.
pub fn encode_path_segment(segment: &str) -> String {
    const UNRESERVED: &[u8] = b"-._~!$&'()*+,;=:@";
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        if byte.is_ascii_alphanumeric() || UNRESERVED.contains(byte) {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Download one page, replaying transient failures.
///
/// `GET` is a safe method and therefore idempotent (RFC 9110 §9.2.2), so a failed read may
/// be repeated without side effects. Only failures that can plausibly succeed on a second
/// attempt are retried: transport errors and 5xx. Every 4xx is terminal — a 401 or 403 will
/// not become correct by asking again, and under a standard tree a 404 means the configured
/// path is wrong, so retrying would only delay a fixable configuration error.
///
/// The `.part` file is reused between attempts: each attempt truncates it via
/// `File::create`, so a half-written body from an earlier try cannot be mistaken for
/// progress.
pub async fn download_page_with_retry(
    client: &reqwest::Client,
    url: &str,
    user: &str,
    pass: &str,
    target: &std::path::Path,
) -> Result<u64, WebDavError> {
    const ATTEMPTS: u32 = 3;
    const BASE_DELAY_MS: u64 = 400;

    let mut last_error = WebDavError::Unreachable {
        detail: "未发起请求".into(),
    };

    for attempt in 1..=ATTEMPTS {
        match download_to_file(client, url, user, pass, target).await {
            Ok(written) => return Ok(written),
            Err(error) => {
                let retryable = matches!(
                    error,
                    WebDavError::Unreachable { .. } | WebDavError::ServerError { .. }
                );
                last_error = error;
                if !retryable || attempt == ATTEMPTS {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(BASE_DELAY_MS * attempt as u64)).await;
            }
        }
    }

    Err(last_error)
}

/// Stream one URL to `target`, writing to a sibling `.part` file and renaming on success.
///
/// The temporary file sits in the *destination directory* because `rename` is only
/// atomic within one filesystem, and on Android the app cache and data dirs may be on
/// separate mounts.
///
/// `Content-Length` is deliberately not used to validate completeness: on the Quark
/// path it reports the uncompressed size for a compressed body, so a correct download
/// would look truncated. Content is the authority.
pub async fn download_to_file(
    client: &reqwest::Client,
    url: &str,
    user: &str,
    pass: &str,
    target: &std::path::Path,
) -> Result<u64, WebDavError> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;
    }

    let request = client.get(url);
    let response = authorize(request, user, pass)
        .send()
        .await
        .map_err(|err| WebDavError::unreachable(&err))?;

    let status = response.status();
    if !status.is_success() {
        return Err(error_from_response(response, status).await);
    }

    let temp = disk::part_path(target);
    let mut file = tokio::fs::File::create(&temp)
        .await
        .map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;

    let mut stream = response.bytes_stream();
    let mut written: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|err| WebDavError::unreachable(&err))?;
        file.write_all(&chunk).await.map_err(|err| WebDavError::Io {
            detail: err.to_string(),
        })?;
        written += chunk.len() as u64;
    }

    file.flush().await.map_err(|err| WebDavError::Io {
        detail: err.to_string(),
    })?;
    file.sync_all().await.map_err(|err| WebDavError::Io {
        detail: err.to_string(),
    })?;
    drop(file);

    if written == 0 {
        let _ = std::fs::remove_file(&temp);
        return Err(WebDavError::BadResponse {
            detail: "响应为空".into(),
        });
    }

    std::fs::rename(&temp, target).map_err(|err| WebDavError::Io {
        detail: err.to_string(),
    })?;

    Ok(written)
}

/// Credentials echoed back by PROPFIND-free connection check.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifiedRoot {
    pub href: String,
    pub name: String,
}
