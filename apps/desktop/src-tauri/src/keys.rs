//! Connection keys, held in one macOS Keychain item as a JSON map of
//! connectionId to secret. One item means they can be listed without a second index.

use std::collections::BTreeMap;

use mf_supervisor::AppError;
use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

const ACCOUNT: &str = "connection-keys";
const ERR_ITEM_NOT_FOUND: i32 = -25300;

pub struct KeyStore {
    service: String,
}

fn failed(what: &str, e: security_framework::base::Error) -> AppError {
    // The OSStatus text never contains the item's contents.
    AppError::new("internal", format!("Keychain: could not {what} ({e})"))
}

impl KeyStore {
    pub fn new(service: impl Into<String>) -> Self {
        KeyStore {
            service: service.into(),
        }
    }

    pub fn all(&self) -> Result<BTreeMap<String, String>, AppError> {
        match get_generic_password(&self.service, ACCOUNT) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| AppError::new("internal", "Keychain: the saved keys are unreadable")),
            Err(e) if e.code() == ERR_ITEM_NOT_FOUND => Ok(BTreeMap::new()),
            Err(e) => Err(failed("read the saved keys", e)),
        }
    }

    /// Not safe to call concurrently; the supervisor's secrets lock serialises it.
    pub fn set(&self, connection_id: &str, key: Option<&str>) -> Result<(), AppError> {
        let mut keys = self.all()?;
        match key {
            Some(key) => keys.insert(connection_id.to_string(), key.to_string()),
            None => keys.remove(connection_id),
        };
        if keys.is_empty() {
            return match delete_generic_password(&self.service, ACCOUNT) {
                Err(e) if e.code() != ERR_ITEM_NOT_FOUND => Err(failed("delete the key", e)),
                _ => Ok(()),
            };
        }
        let bytes = serde_json::to_vec(&keys).map_err(|e| AppError::new("internal", e.to_string()))?;
        set_generic_password(&self.service, ACCOUNT, &bytes).map_err(|e| failed("save the key", e))
    }
}

/// Where keys are kept. A trait so that tests never touch the Keychain.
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
    fn validates_ids_and_keys_without_echoing_them() {
        assert_eq!(validate("c1", Some("  abc \n".into())).unwrap().as_deref(), Some("abc"));
        assert_eq!(validate("c1", None).unwrap(), None);
        assert!(validate("", None).is_err());
        assert!(validate("c1", Some("   ".into())).is_err());
        let err = validate("c1", Some("secret\nvalue".into())).unwrap_err();
        assert!(!err.message.contains("secret"));
        // The core takes printable ASCII without spaces, so nothing else may reach the Keychain.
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

    /// Touches the login Keychain under a throwaway service, so it is opt-in:
    /// `cargo test -p meatfirewall -- --ignored`
    #[test]
    #[ignore]
    fn keychain_round_trip() {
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
