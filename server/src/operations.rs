//! Aggregate operational diagnostics. Never return names, paths, or note text.
use crate::{
    access::owner_actor,
    storage::{db_bytes, now, Store},
    writes::Actor,
    Error, Result,
};
use serde::Serialize;

/// Logical retained content, including pinned snapshots and recovery objects.
/// Metadata and filesystem allocation need a separate host disk budget.
pub const DEFAULT_CONTENT_QUOTA_BYTES: u64 = 10 * 1024 * 1024 * 1024;

impl Store {
    /// Only lease-owned temporary content is collected. History, conflicts,
    /// journal rows, operation identities and tombstones remain retained.
    pub(crate) fn maintain_temporary_content(&self) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let time = now()?;
        tx.execute("DELETE FROM initial_blobs WHERE expires_at<=?1", [time])?;
        tx.execute("DELETE FROM initial_snapshot_files WHERE snapshot_id IN (SELECT id FROM initial_snapshots WHERE expires_at<=?1)", [time])?;
        tx.execute("DELETE FROM snapshot_directories WHERE snapshot_id IN (SELECT id FROM initial_snapshots WHERE expires_at<=?1)", [time])?;
        tx.commit()?;
        Ok(())
    }

    /// Local administration only: Store holds the exclusive data-directory lock.
    /// Preserve owner identity, receipts and all vault data while revoking access.
    pub fn reset_owner_password(&self, password: &str) -> Result<()> {
        self.require_owner()?;
        let hash = crate::auth::hash_password(password)?;
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let time = now()?;
        tx.execute(
            "UPDATE owners SET password_hash=?1 WHERE singleton=1",
            [&hash],
        )?;
        tx.execute(
            "UPDATE devices SET revoked_at=coalesce(revoked_at,?1)",
            [time],
        )?;
        tx.execute(
            "UPDATE browser_sessions SET revoked_at=coalesce(revoked_at,?1)",
            [time],
        )?;
        tx.execute(
            "UPDATE login_attempts SET window_start=?1,attempts=0 WHERE singleton=1",
            [time],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn check_content_quota(
        &self,
        db: &rusqlite::Connection,
        additional: u64,
    ) -> Result<()> {
        let retained: u64 = db.query_row(
            "SELECT (SELECT coalesce(sum(byte_length),0) FROM files WHERE deleted=0)
             +(SELECT coalesce(sum(byte_length),0) FROM history_objects)
             +(SELECT coalesce(sum(byte_length),0) FROM initial_blobs)
             +(SELECT coalesce(sum(length(bytes)),0) FROM initial_snapshot_files)
             +(SELECT coalesce(sum(length(bytes)),0) FROM write_objects)",
            [],
            |row| db_bytes(row, 0),
        )?;
        if retained
            .checked_add(additional)
            .is_none_or(|total| total > self.content_quota_bytes)
        {
            return Err(Error::Protocol(
                aether_protocol::ProtocolError::QuotaExceeded {},
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationsStatus {
    pub live_file_bytes: u64,
    pub history_bytes: u64,
    pub upload_bytes: u64,
    pub snapshot_bytes: u64,
    pub metadata_disk_bytes: u64,
    pub pending_operations: u64,
    pub oldest_pending_seconds: u64,
    pub active_snapshots: u64,
    pub expired_uploads: u64,
}

impl Store {
    pub fn operations_status(&self, actor: &Actor) -> Result<OperationsStatus> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let db = self.connection()?;
        owner_actor(&db, actor)?;
        let time = now()?;
        let sum = |sql: &str| -> Result<u64> { Ok(db.query_row(sql, [], |row| db_bytes(row, 0))?) };
        let mut metadata_disk_bytes = 0u64;
        for name in ["server.sqlite", "server.sqlite-wal", "server.sqlite-shm"] {
            let path = self.layout.metadata.join(name);
            match std::fs::symlink_metadata(&path) {
                Ok(metadata) => {
                    crate::layout::check_entry(&path)?;
                    if !metadata.is_file() {
                        return Err(Error::IntegrityBlocked);
                    }
                    metadata_disk_bytes = metadata_disk_bytes
                        .checked_add(metadata.len())
                        .ok_or(Error::Schema)?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        let (pending_operations, oldest): (u64, Option<i64>) = db.query_row(
            "SELECT count(*),min(created_at) FROM operation_receipts WHERE state='prepared'",
            [],
            |row| Ok((db_bytes(row, 0)?, row.get(1)?)),
        )?;
        Ok(OperationsStatus {
            live_file_bytes: sum("SELECT coalesce(sum(byte_length),0) FROM files WHERE deleted=0")?,
            history_bytes: sum("SELECT coalesce(sum(byte_length),0) FROM history_objects")?,
            upload_bytes: sum("SELECT coalesce(sum(byte_length),0) FROM initial_blobs")?,
            snapshot_bytes: sum(
                "SELECT coalesce(sum(length(bytes)),0) FROM initial_snapshot_files",
            )?,
            metadata_disk_bytes,
            pending_operations,
            oldest_pending_seconds: oldest
                .map(|created| time.saturating_sub(created).max(0) as u64)
                .unwrap_or(0),
            active_snapshots: db.query_row(
                "SELECT count(*) FROM initial_snapshots WHERE expires_at>?1",
                [time],
                |row| db_bytes(row, 0),
            )?,
            expired_uploads: db.query_row(
                "SELECT count(*) FROM initial_blobs WHERE expires_at<=?1",
                [time],
                |row| db_bytes(row, 0),
            )?,
        })
    }
}
