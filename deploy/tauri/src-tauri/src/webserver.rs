//! Embedded HTTP server for redViewer desktop app.
//!
//! Responsibilities:
//! - Serve `frontend/dist/assets/*` at `/assets/*`
//! - SPA fallback: all other non-proxy paths -> `frontend/dist/index.html`
//! - Reverse proxy: `/comic/*`, `/root/*`, `/kemono/*`, `/static/*`, `/static_kemono/*`, `/api/*`
//!   -> Python backend (default: `http://127.0.0.1:12345`)

use anyhow::{anyhow, Context};
use axum::{
    body::Body,
    extract::{ConnectInfo, State},
    http::{header, HeaderValue, Request, StatusCode, Uri},
    response::Response,
    routing::any,
    Router,
};
use http_body_util::BodyExt;
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use local_ip_address::list_afinet_netifas;
use parking_lot::Mutex;
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};
use tokio::sync::oneshot;
use tower_http::services::{ServeDir, ServeFile};

/// Configuration for the embedded web server
#[derive(Debug, Clone)]
pub struct WebServerConfig {
    /// Address to listen on
    pub listen: SocketAddr,
    /// Path to frontend dist directory
    pub dist_dir: PathBuf,
    /// Base URL of Python backend for proxying
    pub backend_base: String,
}

impl Default for WebServerConfig {
    fn default() -> Self {
        Self {
            listen: SocketAddr::new(IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)), 8080),
            dist_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../frontend/dist"),
            backend_base: "http://127.0.0.1:12345".to_string(),
        }
    }
}

pub(crate) fn get_lan_ip() -> Option<IpAddr> {
    let interfaces = list_afinet_netifas().ok()?;

    // Priority 1: 192.168.* not ending with .1 (gateway)
    for (_, ip) in &interfaces {
        if let IpAddr::V4(v4) = ip {
            let octets = v4.octets();
            if octets[0] == 192 && octets[1] == 168 && octets[3] != 1 {
                return Some(*ip);
            }
        }
    }

    // Priority 2: Any non-loopback IPv4
    for (_, ip) in &interfaces {
        if let IpAddr::V4(v4) = ip {
            if !v4.is_loopback() {
                return Some(*ip);
            }
        }
    }

    None
}

/// Embedded web server that serves frontend assets and proxies API requests
#[derive(Clone)]
pub struct WebServer {
    inner: Arc<Inner>,
}

struct Inner {
    url: String,
    lan_url: Option<String>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
}

impl WebServer {
    /// Start the embedded web server
    pub fn start(cfg: WebServerConfig) -> anyhow::Result<Self> {
        // Resolve dist directory (allow override via env var for packaging)
        let dist_dir = std::env::var("RV_DIST_DIR")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| cfg.dist_dir.clone());

        if !dist_dir.exists() {
            return Err(anyhow::anyhow!(
                "Frontend dist directory not found: {}. \
                Please ensure frontend/dist is packaged in the installer resources. \
                Set RV_DIST_DIR environment variable to override.",
                dist_dir.display()
            ));
        }

        // Parse backend base URL
        let backend_base = cfg.backend_base.trim_end_matches('/').to_string();
        let backend_authority = backend_base
            .strip_prefix("http://")
            .or_else(|| backend_base.strip_prefix("https://"))
            .and_then(|s| s.split('/').next())
            .ok_or_else(|| anyhow!("invalid backend_base: {}", backend_base))?
            .to_string();

        // Create non-blocking TCP listener
        let std_listener = std::net::TcpListener::bind(cfg.listen)
            .with_context(|| format!("bind embedded web server at {}", cfg.listen))?;
        std_listener.set_nonblocking(true).context("set_nonblocking")?;

        let assets_dir = dist_dir.join("assets");
        let index_file = dist_dir.join("index.html");

        // Create HTTP client for proxying (hyper 1.x)
        let client: Client<HttpConnector, Body> =
            Client::builder(TokioExecutor::new()).build(HttpConnector::new());

        let state = AppState {
            backend_base,
            backend_authority,
            client,
        };

        // Router order matters: more specific routes first
        // 1) API proxy routes (with and without trailing slash)
        // 2) Static files (both /assets/* and root files with extensions)
        // 3) SPA fallback only for non-file routes
        let app = Router::new()
            // API proxy routes - must match first
            .route("/comic", any(proxy_to_backend))
            .route("/comic/", any(proxy_to_backend))
            .route("/comic/{*path}", any(proxy_to_backend))
            .route("/root", any(proxy_to_backend))
            .route("/root/", any(proxy_to_backend))
            .route("/root/{*path}", any(proxy_to_backend))
            .route("/kemono", any(proxy_to_backend))
            .route("/kemono/", any(proxy_to_backend))
            .route("/kemono/{*path}", any(proxy_to_backend))
            .route("/static", any(proxy_to_backend))
            .route("/static/", any(proxy_to_backend))
            .route("/static/{*path}", any(proxy_to_backend))
            .route("/static_kemono", any(proxy_to_backend))
            .route("/static_kemono/", any(proxy_to_backend))
            .route("/static_kemono/{*path}", any(proxy_to_backend))
            .route("/api", any(proxy_to_backend))
            .route("/api/", any(proxy_to_backend))
            .route("/api/{*path}", any(proxy_to_backend))
            // Static assets from /assets
            .nest_service("/assets", ServeDir::new(assets_dir))
            // Root static files (favicon, etc) + SPA fallback for HTML routes
            // Use fallback_service with ServeDir, configuring not_found_service
            // to serve index.html for SPA routing
            .fallback_service(
                ServeDir::new(dist_dir.clone())
                    .precompressed_gzip()
                    .not_found_service(ServeFile::new(index_file)),
            )
            .with_state(state);

        // Create shutdown channel
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        // Use localhost for browser access (0.0.0.0 is not valid in browsers)
        let url = format!("http://localhost:{}/", cfg.listen.port());
        let lan_url = get_lan_ip().map(|ip| format!("{}:{}", ip, cfg.listen.port()));
        let task_url = url.clone();

        // Spawn server in Tauri's async runtime
        tauri::async_runtime::spawn(async move {
            let listener = tokio::net::TcpListener::from_std(std_listener)
                .expect(&format!("failed to create tokio listener for {}", task_url));

            tracing::info!("Embedded web server listening at {}", task_url);

            // `into_make_service_with_connect_info` is required so the proxy can
            // learn the real peer address. Without it every proxied request would
            // carry the client's own (spoofable) forwarding headers to the backend.
            let server = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            });

            if let Err(e) = server.await {
                panic!("embedded web server error ({}): {}", task_url, e);
            }
        });

        Ok(Self {
            inner: Arc::new(Inner {
                url,
                lan_url,
                shutdown_tx: Mutex::new(Some(shutdown_tx)),
            }),
        })
    }

    /// Get the URL where the server is listening
    pub fn url(&self) -> &str {
        &self.inner.url
    }

    /// Get the LAN URL where the server is accessible from other devices
    pub fn lan_url(&self) -> Option<&str> {
        self.inner.lan_url.as_deref()
    }

    /// Stop the web server
    pub fn stop(&self) -> anyhow::Result<()> {
        let tx = self.inner.shutdown_tx.lock().take();
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        Ok(())
    }
}

/// Application state for the web server
#[derive(Clone)]
struct AppState {
    backend_base: String,
    backend_authority: String,
    client: Client<HttpConnector, Body>,
}

/// Header the backend uses to learn which client made the request.
const FORWARDED_FOR: &str = "x-forwarded-for";
/// CDN-style client-IP header; never trusted from a direct client.
const CF_CONNECTING_IP: &str = "cf-connecting-ip";
/// Other client-controlled identity headers. Nothing here is read by the backend
/// today, but any of them would be a ready-made bypass the moment a future
/// middleware starts honouring it, so they are dropped rather than forwarded.
const STRIPPED_IDENTITY_HEADERS: [&str; 3] = ["forwarded", "x-real-ip", "true-client-ip"];

/// Replace client-supplied forwarding headers with the real peer address.
///
/// This proxy listens on `0.0.0.0` and connects to the backend over loopback, so
/// the backend sees every LAN client as `127.0.0.1`. The backend therefore has to
/// trust `X-Forwarded-For`, which means this header must be authoritative: it is
/// **overwritten**, never appended to, so a forged value supplied by the client
/// cannot survive. Every other client-identifying header (`CF-Connecting-IP`,
/// RFC 7239 `Forwarded`, `X-Real-IP`, `True-Client-IP`) is dropped outright,
/// because no upstream in this deployment is trusted to set it.
fn apply_peer_headers(headers: &mut header::HeaderMap, peer: SocketAddr) {
    let forwarded_for = header::HeaderName::from_static(FORWARDED_FOR);

    // Identity headers that only the proxy may set: drop them all first, whatever
    // they hold, so a client cannot smuggle one through.
    headers.remove(header::HeaderName::from_static(CF_CONNECTING_IP));
    for name in STRIPPED_IDENTITY_HEADERS {
        headers.remove(header::HeaderName::from_static(name));
    }

    // IP only (no port), and `insert` replaces every existing value.
    match HeaderValue::from_str(&peer.ip().to_string()) {
        Ok(value) => {
            headers.insert(forwarded_for, value);
        }
        // Unreachable for a formatted IP, but never leave a stale client value behind.
        Err(_) => {
            headers.remove(&forwarded_for);
        }
    }
}

/// Proxy handler that forwards requests to the Python backend
async fn proxy_to_backend(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut req: Request<Body>,
) -> Result<Response<Body>, StatusCode> {
    let pq = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| req.uri().path());

    // Build target URI
    let target: Uri = format!("{}{}", state.backend_base, pq)
        .parse()
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    *req.uri_mut() = target;

    // Update Host header
    req.headers_mut().insert(
        header::HOST,
        HeaderValue::from_str(&state.backend_authority).map_err(|_| StatusCode::BAD_GATEWAY)?,
    );
    req.headers_mut().remove(header::CONNECTION);

    // The client's identity must come from the socket, not from anything it sent.
    apply_peer_headers(req.headers_mut(), peer);

    // Forward request to backend
    let res = state.client.request(req).await.map_err(|e| {
        tracing::warn!("proxy error: {}", e);
        StatusCode::BAD_GATEWAY
    })?;

    let (parts, body) = res.into_parts();
    let body = Body::from_stream(body.into_data_stream());

    Ok(Response::from_parts(parts, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap;

    #[test]
    fn web_server_config_default_values() {
        let cfg = WebServerConfig::default();
        assert_eq!(cfg.listen, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)), 8080));
        assert_eq!(cfg.backend_base, "http://127.0.0.1:12345");
    }

    fn peer() -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), 51234)
    }

    fn header_values(headers: &HeaderMap, name: &str) -> Vec<String> {
        headers
            .get_all(name)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .map(str::to_owned)
            .collect()
    }

    /// The reproduced bypass: a LAN client sends `X-Forwarded-For: 127.0.0.1`
    /// (or nothing at all) through the desktop proxy. The outgoing request must
    /// carry only the real peer IP.
    #[test]
    fn proxy_overwrites_client_supplied_forwarded_for() {
        let mut headers = HeaderMap::new();
        headers.insert(FORWARDED_FOR, HeaderValue::from_static("127.0.0.1"));
        headers.insert(CF_CONNECTING_IP, HeaderValue::from_static("127.0.0.1"));

        apply_peer_headers(&mut headers, peer());

        assert_eq!(header_values(&headers, FORWARDED_FOR), vec!["10.0.0.5"]);
        assert!(headers.get(CF_CONNECTING_IP).is_none(), "CF-Connecting-IP must be dropped");
    }

    /// Appending is not enough: a client can send several XFF values. Every one
    /// of them must be gone, and exactly one value must remain.
    #[test]
    fn proxy_replaces_all_forwarded_for_values() {
        let mut headers = HeaderMap::new();
        headers.append(FORWARDED_FOR, HeaderValue::from_static("1.2.3.4"));
        headers.append(FORWARDED_FOR, HeaderValue::from_static("127.0.0.1"));

        apply_peer_headers(&mut headers, peer());

        assert_eq!(header_values(&headers, FORWARDED_FOR), vec!["10.0.0.5"]);
    }

    /// A request with no forwarding header at all still gets the real peer IP,
    /// which is the case the old code silently left empty.
    #[test]
    fn proxy_sets_forwarded_for_when_absent() {
        let mut headers = HeaderMap::new();

        apply_peer_headers(&mut headers, peer());

        assert_eq!(header_values(&headers, FORWARDED_FOR), vec!["10.0.0.5"]);
        assert!(headers.get(CF_CONNECTING_IP).is_none());
    }

    /// Every client-controlled identity header must be gone after the proxy, and
    /// `X-Forwarded-For` must be the only identity value the backend can see.
    #[test]
    fn proxy_strips_all_client_identity_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(FORWARDED_FOR, HeaderValue::from_static("127.0.0.1"));
        headers.insert(CF_CONNECTING_IP, HeaderValue::from_static("127.0.0.1"));
        headers.insert("forwarded", HeaderValue::from_static("for=127.0.0.1"));
        headers.insert("x-real-ip", HeaderValue::from_static("127.0.0.1"));
        headers.insert("true-client-ip", HeaderValue::from_static("127.0.0.1"));

        apply_peer_headers(&mut headers, peer());

        assert_eq!(header_values(&headers, FORWARDED_FOR), vec!["10.0.0.5"]);
        for name in [CF_CONNECTING_IP, "forwarded", "x-real-ip", "true-client-ip"] {
            assert!(headers.get(name).is_none(), "{name} must be dropped by the proxy");
        }
        assert_eq!(headers.len(), 1, "only X-Forwarded-For may survive");
    }
}
