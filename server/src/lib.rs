#[cfg(test)]
mod acceptance;
pub mod access;
pub mod auth;
pub mod backup;
pub mod config;
pub mod http;
pub mod layout;
pub mod migrations;
pub mod operations;
pub mod runtime;
pub mod storage;
mod transport;
pub mod writes;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Configuration(String),
    #[error("I/O operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("Metadata operation failed: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("Invalid configuration or metadata: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Vault validation failed: {0}")]
    Core(#[from] aether_core::Error),
    #[error("Operation rejected: {0:?}")]
    Protocol(aether_protocol::ProtocolError),
    #[error("A durable operation needs recovery before storage can be served")]
    RecoveryRequired,
    #[error("Another server or administrative command holds the data directory lock")]
    Locked,
    #[error("Owner already exists; initialization cannot replace it")]
    AlreadyInitialized,
    #[error("Initialize the owner with the local init command before serving")]
    OwnerRequired,
    #[error("Storage is blocked; stop the server, run check, restore the recorded files from backup, then run recover")]
    IntegrityBlocked,
    #[error("The navigation catalog changed; restart pagination")]
    CatalogChanged,
    #[error("The initial-transfer snapshot expired; start a new snapshot")]
    SnapshotExpired,
    #[error("Incompatible or modified metadata schema; restore a compatible backup")]
    Schema,
    #[error("Password must contain 12 or more characters, at most 1024 bytes, without control characters")]
    PasswordPolicy,
    #[error("Password hashing or verification failed")]
    PasswordHash,
    #[error("System random source failed")]
    Random,
    #[error("Internal server task failed")]
    Task,
}
pub type Result<T> = std::result::Result<T, Error>;
