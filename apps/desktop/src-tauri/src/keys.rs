//! Connection keys, held together as one JSON map of connectionId to secret: in one Keychain item on a
//! Mac, and on Windows in a file that only this person's Windows account can decrypt.

use std::collections::BTreeMap;

use mf_supervisor::AppError;
use serde::{Deserialize, Serialize};

/// Backward-compatible Keychain/DPAPI entry: legacy plain string or secret bound to a normalized URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
enum StoredKey {
    Legacy(String),
    Bound {
        secret: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
}

impl StoredKey {
    fn secret(&self) -> &str {
        match self {
            StoredKey::Legacy(s) => s,
            StoredKey::Bound { secret, .. } => secret,
        }
    }
    fn url(&self) -> Option<&str> {
        match self {
            StoredKey::Legacy(_) => None,
            StoredKey::Bound { url, .. } => url.as_deref(),
        }
    }
}

pub struct KeyStore {
    vault: vault::Vault,
}

impl KeyStore {
    pub fn new(service: impl Into<String>) -> Self {
        KeyStore {
            vault: vault::Vault::new(service.into()),
        }
    }

    fn read_entries(&self) -> Result<BTreeMap<String, StoredKey>, AppError> {
        match self.vault.read()? {
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| AppError::new("internal", format!("{}: the saved keys are unreadable", vault::NAME))),
            None => Ok(BTreeMap::new()),
        }
    }

    fn write_entries(&self, entries: &BTreeMap<String, StoredKey>) -> Result<(), AppError> {
        if entries.is_empty() {
            return self.vault.delete();
        }
        let bytes = serde_json::to_vec(entries).map_err(|e| AppError::new("internal", e.to_string()))?;
        self.vault.write(&bytes)
    }

    pub fn all(&self) -> Result<BTreeMap<String, String>, AppError> {
        Ok(self
            .read_entries()?
            .into_iter()
            .map(|(k, v)| (k, v.secret().to_string()))
            .collect())
    }

    pub fn url(&self, connection_id: &str) -> Option<String> {
        self.read_entries().ok()?.get(connection_id)?.url().map(str::to_string)
    }

    /// Not safe to call concurrently; the supervisor's secrets lock serialises it.
    pub fn set(&self, connection_id: &str, key: Option<&str>) -> Result<(), AppError> {
        let mut entries = self.read_entries()?;
        match key {
            Some(key) => {
                let prev_url = entries.get(connection_id).and_then(|e| e.url()).map(str::to_string);
                entries.insert(
                    connection_id.to_string(),
                    StoredKey::Bound {
                        secret: key.to_string(),
                        url: prev_url,
                    },
                );
            }
            None => {
                entries.remove(connection_id);
            }
        }
        self.write_entries(&entries)
    }

    /// Binds an already-stored secret to the normalized connection URL inside the OS vault.
    pub fn bind_url(&self, connection_id: &str, url: &str) -> Result<(), AppError> {
        let mut entries = self.read_entries()?;
        if let Some(entry) = entries.get_mut(connection_id) {
            if entry.url() == Some(url) {
                return Ok(());
            }
            let secret = entry.secret().to_string();
            *entry = StoredKey::Bound {
                secret,
                url: Some(url.to_string()),
            };
            self.write_entries(&entries)?;
        }
        Ok(())
    }
}

/// `e` is a system error, which never contains what was stored.
fn failed(what: &str, e: impl std::fmt::Display) -> AppError {
    AppError::new("internal", format!("{}: could not {what} ({e})", vault::NAME))
}

#[cfg(target_os = "macos")]
mod vault {
    use mf_supervisor::AppError;
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    use super::failed;

    pub const NAME: &str = "Keychain";
    const ACCOUNT: &str = "connection-keys";
    const ERR_ITEM_NOT_FOUND: i32 = -25300;

    pub struct Vault(String);

    impl Vault {
        pub fn new(service: String) -> Self {
            Vault(service)
        }
        pub fn read(&self) -> Result<Option<Vec<u8>>, AppError> {
            match get_generic_password(&self.0, ACCOUNT) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(e) if e.code() == ERR_ITEM_NOT_FOUND => Ok(None),
                Err(e) => Err(failed("read the saved keys", e)),
            }
        }
        pub fn write(&self, bytes: &[u8]) -> Result<(), AppError> {
            set_generic_password(&self.0, ACCOUNT, bytes).map_err(|e| failed("save the key", e))
        }
        pub fn delete(&self) -> Result<(), AppError> {
            match delete_generic_password(&self.0, ACCOUNT) {
                Err(e) if e.code() != ERR_ITEM_NOT_FOUND => Err(failed("delete the key", e)),
                _ => Ok(()),
            }
        }
    }
}

/// Not the Credential Manager: that takes 2560 bytes at most, and one key alone may be longer.
#[cfg(windows)]
mod vault {
    use std::io::{Error, ErrorKind};
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::{fs, slice};

    use mf_supervisor::AppError;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    use super::failed;

    pub const NAME: &str = "Saved keys";

    pub struct Vault(PathBuf);

    impl Vault {
        pub fn new(service: String) -> Self {
            let folder = std::env::var_os("LOCALAPPDATA").unwrap_or_default();
            Vault(PathBuf::from(folder).join(service).join("connection-keys.bin"))
        }
        pub fn read(&self) -> Result<Option<Vec<u8>>, AppError> {
            let sealed = match fs::read(&self.0) {
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                read => read.map_err(|e| failed("read the saved keys", e))?,
            };
            convert(&sealed, false)
                .map(Some)
                .map_err(|e| failed("read the saved keys", e))
        }
        pub fn write(&self, bytes: &[u8]) -> Result<(), AppError> {
            let save = || {
                let sealed = convert(bytes, true)?;
                if let Some(folder) = self.0.parent() {
                    fs::create_dir_all(folder)?;
                }
                // Whole or not at all: a half-written file would lose every key.
                let new = self.0.with_extension("new");
                fs::write(&new, sealed)?;
                fs::rename(&new, &self.0)
            };
            save().map_err(|e: Error| failed("save the key", e))
        }
        pub fn delete(&self) -> Result<(), AppError> {
            match fs::remove_file(&self.0) {
                Err(e) if e.kind() != ErrorKind::NotFound => Err(failed("delete the key", e)),
                _ => Ok(()),
            }
        }
    }

    /// Encrypts for this Windows account, or decrypts what it encrypted.
    fn convert(data: &[u8], seal: bool) -> Result<Vec<u8>, Error> {
        let length = u32::try_from(data.len()).map_err(|_| Error::from(ErrorKind::InvalidInput))?;
        let input = CRYPT_INTEGER_BLOB {
            cbData: length,
            pbData: data.as_ptr().cast_mut(),
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        };
        // SAFETY: `input` points at `data`, which outlives the call and is only read. On success Windows
        // sets `output` to a buffer of its own, which is copied and then freed exactly once.
        unsafe {
            let done = if seal {
                CryptProtectData(
                    &input,
                    null(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            };
            if done == 0 {
                return Err(Error::last_os_error());
            }
            let copy = slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData.cast());
            Ok(copy)
        }
    }
}

/// Where keys are kept. A trait so that tests never touch the real one.
pub trait Keys {
    fn all(&self) -> Result<BTreeMap<String, String>, AppError>;
    fn set(&self, connection_id: &str, key: Option<&str>) -> Result<(), AppError>;
}

impl Keys for KeyStore {
    fn all(&self) -> Result<BTreeMap<String, String>, AppError> {
        KeyStore::all(self)
    }
    fn set(&self, connection_id: &str, key: Option<&str>) -> Result<(), AppError> {
        KeyStore::set(self, connection_id, key)
    }
}

/// Saves or clears a key, and returns what puts the store back as it was.
pub fn save<'a, K: Keys>(
    keys: &'a K,
    connection_id: &'a str,
    key: Option<&str>,
) -> Result<impl FnOnce() -> Result<(), AppError> + 'a, AppError> {
    let previous = keys.all()?.remove(connection_id);
    keys.set(connection_id, key)?;
    Ok(move || keys.set(connection_id, previous.as_deref()))
}

/// Trims and checks what the webview sent. Errors never quote the key.
pub fn validate(connection_id: &str, key: Option<String>) -> Result<Option<String>, AppError> {
    let invalid = |m| Err(AppError::new("invalid_input", m));
    if connection_id.is_empty() || connection_id.len() > 128 || connection_id.chars().any(char::is_control) {
        return invalid("That connection id is not valid");
    }
    match key.map(|k| k.trim().to_string()) {
        // As strict as the core, which sends it in a header: printable ASCII without spaces.
        Some(k) if k.is_empty() || k.len() > 8192 || !k.chars().all(|c| c.is_ascii_graphic()) => {
            invalid("That key is not valid")
        }
        key => Ok(key),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_key_round_trips_legacy_and_bound_entries() {
        let legacy: BTreeMap<String, StoredKey> = serde_json::from_str(r#"{"c1":"sk-legacy"}"#).unwrap();
        assert_eq!(legacy["c1"].secret(), "sk-legacy");
        assert_eq!(legacy["c1"].url(), None);

        let mut map = legacy;
        map.insert(
            "c2".into(),
            StoredKey::Bound {
                secret: "sk-bound".into(),
                url: Some("https://api.example.com/v1".into()),
            },
        );
        let json = serde_json::to_string(&map).unwrap();
        let parsed: BTreeMap<String, StoredKey> = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["c1"].secret(), "sk-legacy");
        assert_eq!(parsed["c2"].secret(), "sk-bound");
        assert_eq!(parsed["c2"].url(), Some("https://api.example.com/v1"));
    }

    #[test]
    fn validates_ids_and_keys_without_echoing_them() {
        assert_eq!(validate("c1", Some("  abc \n".into())).unwrap().as_deref(), Some("abc"));
        assert_eq!(validate("c1", None).unwrap(), None);
        assert!(validate("", None).is_err());
        assert!(validate("c1", Some("   ".into())).is_err());
        let err = validate("c1", Some("secret\nvalue".into())).unwrap_err();
        assert!(!err.message.contains("secret"));
        // The core takes printable ASCII without spaces, so nothing else may be stored.
        for bad in ["two words", "clé", "a\u{a0}b", "sk-\u{2013}x"] {
            assert!(validate("c1", Some(bad.into())).is_err(), "{bad}");
        }
    }

    #[derive(Default)]
    struct FakeKeys(std::sync::Mutex<BTreeMap<String, String>>);
    impl Keys for FakeKeys {
        fn all(&self) -> Result<BTreeMap<String, String>, AppError> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, id: &str, key: Option<&str>) -> Result<(), AppError> {
            let mut keys = self.0.lock().unwrap();
            match key {
                Some(key) => keys.insert(id.into(), key.into()),
                None => keys.remove(id),
            };
            Ok(())
        }
    }

    #[test]
    fn saving_can_be_undone() {
        let keys = FakeKeys::default();
        let undo = save(&keys, "a", Some("one")).unwrap();
        undo().unwrap();
        assert!(keys.all().unwrap().is_empty());
        let _keep = save(&keys, "a", Some("one")).unwrap();
        save(&keys, "a", Some("two")).unwrap()().unwrap();
        assert_eq!(keys.all().unwrap()["a"], "one");
        save(&keys, "a", None).unwrap()().unwrap();
        assert_eq!(keys.all().unwrap()["a"], "one");
    }

    /// Touches the real store of this account, under a throwaway service, so it is opt-in:
    /// `cargo test -p meatfirewall -- --ignored`
    #[test]
    #[ignore]
    fn round_trip() {
        let store = KeyStore::new(format!("dev.meatfirewall.test.{}", std::process::id()));
        assert!(store.all().unwrap().is_empty());
        store.set("a", Some("one")).unwrap();
        store.set("b", Some("two")).unwrap();
        store.set("a", Some("three")).unwrap();
        assert_eq!(store.all().unwrap()["a"], "three");
        store.set("a", None).unwrap();
        assert_eq!(store.all().unwrap().keys().collect::<Vec<_>>(), ["b"]);
        store.set("b", None).unwrap();
        store.set("b", None).unwrap();
        assert!(store.all().unwrap().is_empty());
    }
}
