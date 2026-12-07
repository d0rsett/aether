//! Resumable, verified snapshot acquisition. Adoption is a separate local commit.
use crate::{initial::Remote, Binding, Error, Result, Store};
use aether_core::files::revision;
use aether_protocol::*;
use rusqlite::{params, OptionalExtension};

pub struct ReconciliationSnapshot {
    pub snapshot: Snapshot,
    pub files: Vec<FileState>,
    pub directories: Vec<DirectoryState>,
}
fn json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|_| Error::Invalid)
}
fn verify(state: &FileState, bytes: &[u8]) -> Result<()> {
    match state {
        FileState::Live {
            sha256,
            byte_length,
            ..
        } if bytes.len() == *byte_length as usize
            && *byte_length <= MAX_FILE_BYTES
            && revision(bytes) == sha256.as_str() =>
        {
            Ok(())
        }
        FileState::Deleted { .. } if bytes.is_empty() => Ok(()),
        _ => Err(Error::Invalid),
    }
}
fn validate_snapshot(binding: &Binding, id: &str, snapshot: &Snapshot) -> Result<()> {
    if snapshot.id.as_str() != format!("snp_{id}")
        || snapshot.vault_id != binding.vault_id
        || snapshot.file_count > 16384
        || snapshot.byte_length > 512 * 1024 * 1024
        || snapshot.expires_at <= 0
    {
        return Err(Error::Binding);
    }
    Ok(())
}
impl Store {
    /// Delete only retired, lease-expired acquisition bytes with no durable
    /// adoption/decision reference. Headers, queue and recovery versions remain.
    pub fn cleanup_reconciliation_cache(&self, binding: &Binding, now_seconds: i64) -> Result<u64> {
        self.require_saved_binding(binding)?;
        if now_seconds < 0 {
            return Err(Error::Invalid);
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let count=self.db.execute("DELETE FROM reconciliation_files WHERE run_id IN (SELECT r.id FROM reconciliation_runs r WHERE r.binding_id=?1 AND r.expired=1 AND json_extract(r.snapshot_json,'$.expiresAt')<=?2 AND NOT EXISTS(SELECT 1 FROM reconciliation_progress p WHERE p.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM reconciliation_adoptions a WHERE a.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM reconciliation_archived_notes n WHERE n.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.run_id=r.id) AND NOT EXISTS(SELECT 1 FROM namespace_jobs n WHERE n.snapshot_run=r.id))",params![binding.id,now_seconds])?;
        tx.commit()?;
        Ok(count as u64)
    }
    pub fn cleanup_reconciliation_cache_now(&self, binding: &Binding) -> Result<u64> {
        self.cleanup_reconciliation_cache(binding, crate::queue::now_ms()? / 1000)
    }
    pub fn begin_reconciliation(&self, binding: &Binding) -> Result<String> {
        self.require(binding)?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let source = json(binding)?;
        let existing: Option<String> = self.db.query_row("SELECT r.id FROM reconciliation_runs r WHERE binding_id=?1 AND source_json=?2 AND expired=0 AND applied=0 AND NOT EXISTS(SELECT 1 FROM namespace_snapshot_runs n WHERE n.run_id=r.id) ORDER BY rowid DESC LIMIT 1",params![binding.id,source],|row|row.get(0)).optional()?;
        if let Some(id) = existing {
            tx.commit()?;
            return Ok(id);
        }
        let id = crate::identifier()?;
        self.db.execute(
            "INSERT INTO reconciliation_runs(id,binding_id,source_json) VALUES(?1,?2,?3)",
            params![id, binding.id, source],
        )?;
        tx.commit()?;
        Ok(id)
    }
    pub(super) fn reconciliation_source(&self, binding: &Binding, id: &str) -> Result<()> {
        self.require(binding)?;
        let source: String = self.db.query_row("SELECT source_json FROM reconciliation_runs WHERE id=?1 AND binding_id=?2 AND expired=0", params![id,binding.id], |row|row.get(0))?;
        let adopted: Option<String> = self
            .db
            .query_row(
                "SELECT binding_json FROM reconciliation_adoptions WHERE run_id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        if decode::<Binding>(&source)? != *binding
            && adopted
                .map(|json| decode::<Binding>(&json))
                .transpose()?
                .as_ref()
                != Some(binding)
        {
            return Err(Error::Binding);
        }
        Ok(())
    }
    /// Fetching a new epoch is intentional here. No binding, base, cursor, original
    /// or queued operation is changed until a separate reconciliation decision.
    pub fn receive_reconciliation(
        &mut self,
        binding: &Binding,
        id: &str,
        remote: &impl Remote,
    ) -> Result<Snapshot> {
        self.reconciliation_source(binding, id)?;
        let result = self.receive_reconciliation_inner(binding, id, remote);
        // Expired or unverifiable material must not trap every future attempt in
        // the same run. Retire its identity, retaining all bytes for diagnosis.
        // Transient database/I/O/transport failures keep the resumable run.
        if matches!(
            result,
            Err(Error::SnapshotExpired | Error::Invalid | Error::Binding)
        ) {
            self.db
                .execute("UPDATE reconciliation_runs SET expired=1 WHERE id=?1", [id])?;
        }
        result
    }
    fn receive_reconciliation_inner(
        &mut self,
        binding: &Binding,
        id: &str,
        remote: &impl Remote,
    ) -> Result<Snapshot> {
        let (saved, cached): (Option<String>, bool) = self.db.query_row(
            "SELECT snapshot_json,cached FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let snapshot: Snapshot = if let Some(saved) = saved {
            decode(&saved)?
        } else {
            let snapshot_id: SnapshotId =
                format!("snp_{id}").try_into().map_err(|_| Error::Invalid)?;
            let snapshot = remote.snapshot(&snapshot_id)?;
            validate_snapshot(binding, id, &snapshot)?;
            remote.check()?;
            self.db.execute(
                "UPDATE reconciliation_runs SET snapshot_json=?2 WHERE id=?1",
                params![id, json(&snapshot)?],
            )?;
            snapshot
        };
        validate_snapshot(binding, id, &snapshot)?;
        if !cached {
            let total: i64 = self.db.query_row(
                "SELECT coalesce(sum(length(bytes)),0) FROM reconciliation_files WHERE run_id=?1",
                [id],
                |row| row.get(0),
            )?;
            let mut total = u64::try_from(total).map_err(|_| Error::Invalid)?;
            let mut offset: u32 = self.db.query_row(
                "SELECT count(*) FROM reconciliation_files WHERE run_id=?1",
                [id],
                |row| row.get(0),
            )?;
            let directory_offset: u32 = self.db.query_row(
                "SELECT count(*) FROM reconciliation_directories WHERE run_id=?1",
                [id],
                |r| r.get(0),
            )?;
            offset += directory_offset;
            if offset > snapshot.file_count + snapshot.directory_count
                || total > snapshot.byte_length
            {
                return Err(Error::Invalid);
            }
            // A crash after the last file must not require a live snapshot pin.
            while offset < snapshot.file_count + snapshot.directory_count {
                let page = remote.page(&snapshot.id, offset)?;
                page.validate().map_err(|_| Error::Invalid)?;
                if page.snapshot != snapshot || page.offset != offset {
                    return Err(Error::Binding);
                }
                let count = page.files.len() as u32 + page.directories.len() as u32;
                let directories = page.directories;
                for (index, state) in page.files.into_iter().enumerate() {
                    let (path, byte_length) = match &state {
                        FileState::Live {
                            path, byte_length, ..
                        } => (path, *byte_length),
                        FileState::Deleted { path, .. } => (path, 0),
                    };
                    if total + u64::from(byte_length) > snapshot.byte_length {
                        return Err(Error::Invalid);
                    }
                    let bytes = if matches!(state, FileState::Deleted { .. }) {
                        Vec::new()
                    } else {
                        remote.content(&snapshot.id, state.file_id())?
                    };
                    verify(&state, &bytes)?;
                    remote.check()?;
                    self.db.execute(
                        "INSERT INTO reconciliation_files VALUES(?1,?2,?3,?4,?5,?6)",
                        params![
                            id,
                            offset + index as u32,
                            state.file_id().as_str(),
                            path.as_str().to_lowercase(),
                            json(&state)?,
                            bytes
                        ],
                    )?;
                    total += u64::from(byte_length);
                }
                for directory in directories {
                    self.db.execute(
                        "INSERT INTO reconciliation_directories VALUES(?1,?2,?3)",
                        params![id, directory.path.as_str(), json(&directory)?],
                    )?;
                }
                offset += count;
                if !page.has_more {
                    break;
                }
            }
            self.reconciliation_snapshot(binding, id, false)?;
            remote.check()?;
            self.db.execute(
                "UPDATE reconciliation_runs SET cached=1,release_pending=1 WHERE id=?1",
                [id],
            )?;
        } else {
            self.reconciliation_snapshot(binding, id, true)?;
        }
        // A lost release is retried using the same snapshot identity. Verified
        // retained bytes remain usable even after the server pin expires.
        let pending: bool = self.db.query_row(
            "SELECT release_pending FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        if pending && remote.release(&snapshot.id).is_ok() {
            self.db.execute(
                "UPDATE reconciliation_runs SET release_pending=0 WHERE id=?1",
                [id],
            )?;
        }
        Ok(snapshot)
    }
    pub fn cached_reconciliation(
        &self,
        binding: &Binding,
        id: &str,
    ) -> Result<ReconciliationSnapshot> {
        self.reconciliation_snapshot(binding, id, true)
    }
    /// Metadata-only access after verified acquisition. Individual bytes are
    /// verified again before preparation/application, without reading the whole
    /// content cache under the active-vault guard.
    pub fn reconciliation_metadata(
        &self,
        binding: &Binding,
        id: &str,
    ) -> Result<ReconciliationSnapshot> {
        let snapshot = self.reconciliation_header(binding, id)?;
        let mut query = self.db.prepare(
            "SELECT state_json FROM reconciliation_files WHERE run_id=?1 ORDER BY position",
        )?;
        let files = query
            .query_map([id], |row| row.get::<_, String>(0))?
            .map(|row| decode::<FileState>(&row?))
            .collect::<Result<Vec<_>>>()?;
        if files.len() != snapshot.file_count as usize {
            return Err(Error::Invalid);
        }
        Ok(ReconciliationSnapshot {
            directories: self.reconciliation_directory_states(id, snapshot.directory_count)?,
            snapshot,
            files,
        })
    }
    pub fn reconciliation_directory_states(
        &self,
        id: &str,
        count: u32,
    ) -> Result<Vec<DirectoryState>> {
        let states = self
            .db
            .prepare("SELECT json FROM reconciliation_directories WHERE run_id=?1 ORDER BY path")?
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|r| decode(&r?))
            .collect::<Result<Vec<DirectoryState>>>()?;
        if states.len() != count as usize {
            return Err(Error::Invalid);
        }
        Ok(states)
    }
    pub(super) fn reconciliation_header(&self, binding: &Binding, id: &str) -> Result<Snapshot> {
        self.reconciliation_source(binding, id)?;
        let saved: String = self.db.query_row(
            "SELECT snapshot_json FROM reconciliation_runs WHERE id=?1 AND cached=1",
            [id],
            |row| row.get(0),
        )?;
        let snapshot: Snapshot = decode(&saved)?;
        validate_snapshot(binding, id, &snapshot)?;
        Ok(snapshot)
    }
    pub(super) fn reconciliation_file_state(
        &self,
        id: &str,
        file: &FileId,
    ) -> Result<Option<FileState>> {
        let state: Option<String> = self
            .db
            .query_row(
                "SELECT state_json FROM reconciliation_files WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        state.map(|json| decode(&json)).transpose()
    }
    /// Read one verified file at a time, keeping whole-vault bytes out of results.
    pub fn reconciliation_file_bytes(
        &self,
        binding: &Binding,
        id: &str,
        file: &FileId,
    ) -> Result<Vec<u8>> {
        self.reconciliation_source(binding, id)?;
        let cached: bool = self.db.query_row(
            "SELECT cached FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        if !cached {
            return Err(Error::Invalid);
        }
        let (state, bytes): (String, Vec<u8>) = self.db.query_row(
            "SELECT state_json,bytes FROM reconciliation_files WHERE run_id=?1 AND file_id=?2",
            params![id, file.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let state: FileState = decode(&state)?;
        if state.file_id() != file {
            return Err(Error::Invalid);
        }
        verify(&state, &bytes)?;
        Ok(bytes)
    }
    fn reconciliation_snapshot(
        &self,
        binding: &Binding,
        id: &str,
        require_cached: bool,
    ) -> Result<ReconciliationSnapshot> {
        self.reconciliation_source(binding, id)?;
        let (snapshot, cached): (String, bool) = self.db.query_row(
            "SELECT snapshot_json,cached FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if require_cached && !cached {
            return Err(Error::Invalid);
        }
        let snapshot: Snapshot = decode(&snapshot)?;
        validate_snapshot(binding, id, &snapshot)?;
        let mut query = self.db.prepare("SELECT position,state_json,bytes,file_id,path_key FROM reconciliation_files WHERE run_id=?1 ORDER BY position")?;
        let rows = query.query_map([id], |row| {
            Ok((
                row.get::<_, u32>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        let mut files = Vec::new();
        let mut total = 0u64;
        for (index, row) in rows.enumerate() {
            let (position, state, bytes, file_id, path_key) = row?;
            let state: FileState = decode(&state)?;
            if position as usize != index {
                return Err(Error::Invalid);
            }
            verify(&state, &bytes)?;
            if !match &state {
                FileState::Live {
                    file_id: actual,
                    path,
                    ..
                }
                | FileState::Deleted {
                    file_id: actual,
                    path,
                    ..
                } => actual.as_str() == file_id && path.as_str().to_lowercase() == path_key,
            } {
                return Err(Error::Invalid);
            }
            total += bytes.len() as u64;
            if total > snapshot.byte_length || index >= snapshot.file_count as usize {
                return Err(Error::Invalid);
            }
            files.push(state);
        }
        if files.len() != snapshot.file_count as usize || total != snapshot.byte_length {
            return Err(Error::Invalid);
        }
        Ok(ReconciliationSnapshot {
            directories: self.reconciliation_directory_states(id, snapshot.directory_count)?,
            snapshot,
            files,
        })
    }
}
