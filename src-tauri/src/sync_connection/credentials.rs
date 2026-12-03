use aether_core::{Error, Result};
use zeroize::Zeroizing;

// Unsupported targets fail closed rather than using keyring's in-memory fallback.
fn entry(id: &str) -> Result<keyring::Entry> {
    if !cfg!(any(windows, target_os = "macos")) {
        return Err(failure());
    }
    keyring::Entry::new("app.aether.notes.sync", id).map_err(|_| failure())
}
fn failure() -> Error {
    Error::Io(
        "Системное хранилище секретов недоступно. Разрешите доступ и повторите подключение.".into(),
    )
}
pub fn put(id: &str, token: &str) -> Result<()> {
    entry(id)?.set_password(token).map_err(|_| failure())
}
pub fn get(id: &str) -> Result<Zeroizing<String>> {
    entry(id)?
        .get_password()
        .map(Zeroizing::new)
        .map_err(|_| failure())
}
pub fn maybe_get(id: &str) -> Result<Option<Zeroizing<String>>> {
    match entry(id)?.get_password() {
        Ok(value) => Ok(Some(Zeroizing::new(value))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(failure()),
    }
}
pub fn delete(id: &str) -> Result<()> {
    match entry(id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(failure()),
    }
}
