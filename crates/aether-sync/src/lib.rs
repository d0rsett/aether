//! Durable exchange state. HTTP, credentials and Tauri belong to the desktop host.
pub mod attachments;
#[cfg(feature = "e2e")]
mod checkpoint;
mod connection;
pub mod initial;
pub mod namespace;
pub mod notes;
mod outgoing;
pub mod queue;
pub mod reconcile;
pub mod records;
pub mod saves;
#[cfg(test)]
mod storage_tests;
mod store;
use aether_protocol::{DeviceId, Epoch, OwnerId, VaultId};
use serde::{Deserialize, Serialize};
pub use store::Store;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Invalid synchronization state")]
    Invalid,
    #[error("This folder already has an exchange binding")]
    Bound,
    #[error("Exchange binding does not match this folder")]
    Binding,
    #[error("Unsupported exchange database version")]
    Schema,
    #[error("Synchronization database failure")]
    Database(#[from] rusqlite::Error),
    #[error("Synchronization storage failure")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Core(#[from] aether_core::Error),
    #[error("{0}")]
    Remote(String),
    #[error("Exchange transport failure: {kind:?}")]
    Transport {
        kind: queue::FailureKind,
        retry_after_ms: Option<u64>,
    },
    #[error("The initial snapshot expired")]
    SnapshotExpired,
    #[error("A full reconciliation is required")]
    ReconciliationRequired,
}
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub id: String,
    pub local_path: String,
    pub folder_identity: String,
    pub server: String,
    pub owner_id: OwnerId,
    pub device_id: DeviceId,
    pub vault_id: VaultId,
    pub epoch: Epoch,
    pub name: String,
    pub connected: bool,
}

pub fn identifier() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::Invalid)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
