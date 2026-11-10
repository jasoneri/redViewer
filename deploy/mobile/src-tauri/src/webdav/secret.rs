//! Credential storage for the WebDAV account.
//!
//! The password is kept out of `localStorage`. In a WebView that is plain text on disk and
//! readable by anything able to run script in the page; a WebDAV password is a
//! long-lived credential for a server that often holds the user's whole library, so it is
//! filed with the platform secret store instead:
//!
//! - Android: `android-native-keyring-store` (Android Keystore + SharedPreferences),
//!   installed explicitly through `keyring-core`. `keyring`'s `v1` feature has no Android
//!   backend, and its `Entry::new()` short-circuits on its own `SET_CREDENTIAL_STORE_RESULT`
//!   even when a core default store has been set, so Android must use `keyring_core::Entry`.
//! - Windows / macOS: the OS credential store (selected by `keyring`'s `v1` feature).
//! - Linux: the Secret Service.
//!
//! Only the password moves. Endpoint, account name, and root path remain ordinary
//! preferences in `localStorage`.

use super::client::WebDavError;

/// Namespace under which the WebDAV password is filed. Changing this strands existing
/// credentials, so it is treated as part of the on-disk format.
const SERVICE: &str = "rv-mobile-webdav";
const ACCOUNT: &str = "password";

// Both `keyring::Entry` and `keyring_core::Entry` expose the same three methods and both
// report `keyring_core::Error`; only their constructors differ. Aliasing them keeps the
// read/write logic below free of per-platform branches.
#[cfg(not(target_os = "android"))]
type Entry = keyring::Entry;
#[cfg(target_os = "android")]
type Entry = keyring_core::Entry;

#[cfg(not(target_os = "android"))]
use keyring::Error as KeyringError;
#[cfg(target_os = "android")]
use keyring_core::Error as KeyringError;

/// Serialise a credential-store failure as the structured JSON the front end parses.
///
/// A bare string would fall through `parseWebDavFailure` to `unreachable` and make a
/// broken KeyStore look like a broken network.
fn credential_failure(err: impl std::fmt::Display) -> String {
    String::from(WebDavError::Credential {
        detail: err.to_string(),
    })
}

#[cfg(not(target_os = "android"))]
fn entry() -> Result<Entry, String> {
    keyring::Entry::new(SERVICE, ACCOUNT).map_err(|err| credential_failure(err))
}

#[cfg(target_os = "android")]
fn entry() -> Result<Entry, String> {
    use std::sync::OnceLock;

    // `set_default_store` must run before the first `Entry::new()`, and must run only
    // once. `ndk-context` is already initialised by tao's Android glue, so no JNI setup
    // is needed here; a failure to open the Keystore is reported, never swallowed.
    static STORE: OnceLock<Result<(), String>> = OnceLock::new();
    STORE
        .get_or_init(|| {
            let store: std::sync::Arc<keyring_core::CredentialStore> =
                android_native_keyring_store::Store::new()
                    .map_err(|err| credential_failure(err))?;
            keyring_core::set_default_store(store);
            Ok(())
        })
        .as_ref()
        .map_err(|err| err.to_string())?;
    keyring_core::Entry::new(SERVICE, ACCOUNT).map_err(|err| credential_failure(err))
}

/// Read the stored password, or an empty string when none has been set yet.
///
/// "No entry" is the normal first-run state and is not an error.
pub fn load_password() -> Result<String, String> {
    match entry()?.get_password() {
        Ok(value) => Ok(value),
        Err(KeyringError::NoEntry) => Ok(String::new()),
        Err(err) => Err(credential_failure(err)),
    }
}

/// Store the password. An empty password clears the entry.
pub fn save_password(password: &str) -> Result<(), String> {
    let entry = entry()?;
    if password.is_empty() {
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(KeyringError::NoEntry) => Ok(()),
            Err(err) => Err(credential_failure(err)),
        }
    } else {
        entry
            .set_password(password)
            .map_err(|err| credential_failure(err))
    }
}
