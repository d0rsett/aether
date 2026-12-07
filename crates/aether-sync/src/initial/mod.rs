//! Durable, explicit initial transfer. HTTP and credential storage remain in the host.
mod download;
mod upload;
use crate::{Binding, Error, Result, Store};
use aether_core::{files::revision, inventory::Stamp, vault::Vault};
use aether_protocol::*;
use base64::{engine::general_purpose::STANDARD, Engine};
pub use download::Prepared;
use rusqlite::{params, OptionalExtension};
use std::path::Path;

pub trait Remote {
    fn snapshot(&self, id: &SnapshotId) -> Result<Snapshot>;
    fn page(&self, id: &SnapshotId, offset: u32) -> Result<SnapshotPage>;
    fn content(&self, id: &SnapshotId, file: &FileId) -> Result<Vec<u8>>;
    fn release(&self, id: &SnapshotId) -> Result<()>;
    fn journal(&self, request: &JournalRequest) -> Result<JournalPage>;
    fn revision(&self, file: &FileId, revision: &Revision) -> Result<Vec<u8>>;
    fn blob(&self, id: &UploadId, hash: &Sha256, bytes: &[u8]) -> Result<()>;
    fn operation(&self, body: &str) -> Result<OperationResult>;
    fn check(&self) -> Result<()>;
}
fn scalar<T: TryFrom<String>>(s: impl Into<String>) -> Result<T> {
    T::try_from(s.into()).map_err(|_| Error::Invalid)
}
fn json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|_| Error::Invalid)
}
fn fields(state: &FileState) -> Result<(&RelativePath, &Sha256, u32)> {
    match state {
        FileState::Live {
            path,
            sha256,
            byte_length,
            ..
        } => Ok((path, sha256, *byte_length)),
        _ => Err(Error::Invalid),
    }
}
fn verified(state: &FileState, bytes: &[u8]) -> Result<()> {
    let (_, hash, length) = fields(state)?;
    if bytes.len() != length as usize || length > MAX_FILE_BYTES || revision(bytes) != hash.as_str()
    {
        return Err(Error::Invalid);
    }
    Ok(())
}
#[derive(Debug, Clone)]
pub struct CachedFile {
    pub state: FileState,
    pub bytes: Option<Vec<u8>>,
}
impl Store {
    pub fn capture_initial(&mut self, vault: &Vault) -> Result<String> {
        let inventory = vault.transfer_inventory()?;
        let files = inventory
            .values()
            .filter(|v| matches!(v, Stamp::File { .. }))
            .count();
        if files > 16384 {
            return Err(Error::Invalid);
        }
        let id = crate::identifier()?;
        let tx = self.db.transaction()?;
        tx.execute("INSERT INTO initial_transfers(id,source_path,folder_identity,direction,namespace_version) VALUES(?1,?2,?3,'upload',2)",params![id,vault.info().id,vault.directory_identity()?])?;
        let mut total = 0u64;
        let mut position = 0;
        for (path, stamp) in inventory {
            if stamp == Stamp::Directory {
                let state = DirectoryState {
                    path: scalar(&path)?,
                    revision: scalar("1")?,
                    deleted: false,
                };
                tx.execute(
                    "INSERT INTO initial_directories VALUES(?1,?2,?3)",
                    params![id, path, json(&state)?],
                )?;
                continue;
            }
            let Stamp::File {
                sha256,
                bytes: byte_length,
            } = stamp
            else {
                continue;
            };
            total = total.checked_add(byte_length).ok_or(Error::Invalid)?;
            if byte_length > u64::from(MAX_FILE_BYTES) || total > 512 * 1024 * 1024 {
                return Err(Error::Invalid);
            }
            let state = FileState::Live {
                file_id: scalar(format!("fil_{}", crate::identifier()?))?,
                path: scalar(path)?,
                revision: scalar("1")?,
                sha256: scalar(sha256)?,
                byte_length: byte_length as u32,
            };
            let (path, _, _) = fields(&state)?;
            let bytes = vault.read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES))?;
            verified(&state, &bytes)?;
            tx.execute(
                "INSERT INTO initial_files VALUES(?1,?2,?3,?4,?5)",
                params![id, position, state.file_id().as_str(), json(&state)?, bytes],
            )?;
            position += 1;
        }
        tx.commit()?;
        Ok(id)
    }

    pub fn initial_states(&self, id: &str) -> Result<Vec<FileState>> {
        let mut query = self.db.prepare(
            "SELECT state_json FROM initial_files WHERE transfer_id=?1 ORDER BY position",
        )?;
        let rows = query.query_map([id], |r| r.get::<_, String>(0))?;
        rows.map(|row| decode(&row?)).collect()
    }
    pub fn initial_directory_states(&self, id: &str) -> Result<Vec<DirectoryState>> {
        self.db
            .prepare("SELECT json FROM initial_directories WHERE transfer_id=?1 ORDER BY path")?
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|r| decode(&r?))
            .collect()
    }
    pub fn initial_bytes(&self, id: &str, file: &FileId) -> Result<Option<Vec<u8>>> {
        Ok(self.db.query_row(
            "SELECT bytes FROM initial_files WHERE transfer_id=?1 AND file_id=?2",
            params![id, file.as_str()],
            |r| r.get(0),
        )?)
    }
    pub fn initial_files(&self, id: &str) -> Result<Vec<CachedFile>> {
        self.initial_states(id)?
            .into_iter()
            .map(|state| {
                let bytes = self.initial_bytes(id, state.file_id())?;
                Ok(CachedFile { state, bytes })
            })
            .collect()
    }
    pub fn initial_count(&self, id: &str) -> Result<u32> {
        Ok(self
            .initial_states(id)?
            .iter()
            .filter(|state| matches!(state, FileState::Live { .. }))
            .count() as u32)
    }
    pub fn initial_cursor(&self, id: &str) -> Result<Option<Cursor>> {
        let value: Option<String> = self.db.query_row(
            "SELECT cursor_json FROM initial_transfers WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        value.map(|s| decode(&s)).transpose()
    }
    pub fn binding_cursor(&self, binding: &Binding) -> Result<Option<Cursor>> {
        self.require(binding)?;
        let value: Option<String> = self
            .db
            .query_row(
                "SELECT cursor_json FROM binding_cursors WHERE binding_id=?1",
                [&binding.id],
                |r| r.get(0),
            )
            .optional()?;
        value.map(|s| decode(&s)).transpose()
    }
    fn transfer_binding(&self, id: &str, binding: &Binding, direction: &str) -> Result<()> {
        self.require(binding)?;
        let allowed:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM initial_transfers WHERE id=?1 AND source_path=?2 AND folder_identity=?3 AND direction=?4 AND(binding_id IS NULL OR binding_id=?5))",params![id,binding.local_path,binding.folder_identity,direction,binding.id],|r|r.get(0))?;
        if !allowed {
            return Err(Error::Binding);
        }
        self.db.execute(
            "UPDATE initial_transfers SET binding_id=?2 WHERE id=?1",
            params![id, binding.id],
        )?;
        Ok(())
    }
}
