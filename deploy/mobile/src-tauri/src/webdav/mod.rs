//! Standard WebDAV (RFC 4918) read client for rv-app.
//!
//! Every WebDAV request runs here rather than in the WebView, so CORS and CSP never
//! apply (WebDAV servers do not send CORS headers). Page bytes are written to the app
//! private data dir and read back through `convertFileSrc`, so they never cross the
//! IPC boundary.
//!
//! # Android storage
//!
//! Only `app_data_dir()` / `app_cache_dir()` are used. Those map to `activity.dataDir`
//! and `activity.cacheDir` (private internal storage). `home_dir()` maps to
//! `Environment.getExternalStorageDirectory()` = `/sdcard`, and `cache_dir()` maps to
//! the *external* cache dir; both are deliberately avoided.

pub mod cbz;
pub mod client;
pub mod disk;
pub mod secret;

#[cfg(test)]
mod tests;

pub use client::{DavNode, FetchEvent, FetchSummary, WebDavError};
