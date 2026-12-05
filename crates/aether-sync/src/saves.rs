//! Explicit local-save recovery. Captured bytes are private profile data, never a draft write.
use crate::{Binding, Error, Result, Store};
use aether_core::{files::revision, vault::Vault};
use aether_protocol::{FileId, FileState, MAX_FILE_BYTES};
use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub revision: String,
    pub sync_warning: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedChange {
    pub id: String,
    pub file_id: FileId,
    pub path: String,
    pub before_hash: String,
    pub after_hash: String,
    pub bytes: Vec<u8>,
    pub state: String,
    pub operation_id: Option<String>,
}

impl Store {
    pub fn unsubmitted_saves(&self, binding: &Binding) -> Result<u64> {
        self.require(binding)?;
        let count:i64=self.db.query_row("SELECT count(*) FROM local_saves s WHERE binding_id=?1 AND state IN ('prepared','saved','uncertain') AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.save_id=s.id) AND NOT EXISTS(SELECT 1 FROM queue q WHERE q.binding_id=s.binding_id AND q.operation_id='op_'||s.id)",[&binding.id],|r|r.get(0))?;
        u64::try_from(count).map_err(|_| Error::Invalid)
    }
    /// Probe the established binding schema without migration or write access. Missing
    /// profile data and unrelated vaults retain the ordinary local-only write path.
    pub fn tracks_note(database: &Path, vault: &Vault, path: &str) -> Result<bool> {
        match std::fs::metadata(database) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
            Ok(_) => {}
        }
        let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let mut query=db.prepare("SELECT b.json FROM bases b JOIN bindings v ON v.id=b.binding_id WHERE v.local_path=?1 AND v.folder_identity=?2 AND v.connected=1")?;
        let rows = query.query_map(params![vault.info().id, vault.directory_identity()?], |r| {
            r.get::<_, String>(0)
        })?;
        for row in rows {
            let base: crate::records::Base =
                serde_json::from_str(&row?).map_err(|_| Error::Invalid)?;
            if matches!(base.file,FileState::Live{path:ref candidate,..} if candidate.as_str()==path)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    /// Persist before replacing the original. No network request or original write occurs here.
    /// Notes without a server identity keep the ordinary local-only save path.
    pub fn prepare_local_save(
        &mut self,
        vault: &Vault,
        path: &str,
        bytes: &[u8],
        expected: &str,
    ) -> Result<Option<String>> {
        let current = vault.read_note(path)?;
        if current.revision != expected {
            return Err(aether_core::Error::Conflict.into());
        }
        let Some(binding) = self.binding(vault)? else {
            return Ok(None);
        };
        self.recover_local_saves(vault, &binding)?;
        let candidates = self
            .bases(&binding)?
            .into_iter()
            .filter_map(|base| match base.file {
                FileState::Live {
                    file_id,
                    path: candidate,
                    ..
                } if candidate.as_str() == path => Some(file_id),
                _ => None,
            })
            .collect::<Vec<_>>();
        let file_id = match candidates.as_slice() {
            [] => return Ok(None),
            [file_id] => file_id,
            _ => return Err(Error::Binding),
        };
        if bytes.len() > MAX_FILE_BYTES as usize {
            return Err(Error::Invalid);
        }
        if revision(bytes) == expected {
            return Ok(None);
        }
        let id = crate::identifier()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(&binding)?;
        let base = self.note_base(&binding, path)?;
        if matches!(&base.file, FileState::Live{sha256,..} if sha256.as_str()==current.revision) {
            crate::notes::baseline::retain(&self.db, &binding, &base, current.content.as_bytes())?;
        }
        self.db.execute(
            "INSERT INTO local_saves(id,binding_id,file_id,path,before_hash,after_hash,bytes,state) VALUES(?1,?2,?3,?4,?5,?6,?7,'prepared')",
            params![id,binding.id,file_id.as_str(),path,expected,revision(bytes),bytes],
        )?;
        if let Some(run) = crate::reconcile::mapping_hold(&self.db, &binding, file_id)? {
            crate::reconcile::hold_file(&self.db, &binding, &run, file_id)?;
        }
        tx.commit()?;
        Ok(Some(id))
    }

    pub fn finish_local_save(&self, id: &str, hash: &str) -> Result<()> {
        let changed = self.db.execute(
            "UPDATE local_saves SET state='saved' WHERE id=?1 AND after_hash=?2 AND state IN ('prepared','saved')",
            params![id,hash],
        )?;
        if changed != 1 {
            return Err(Error::Invalid);
        }
        Ok(())
    }

    /// Recovery observes originals; it never completes a write implicitly. An ambiguous
    /// external edit retains the explicit save bytes for conflict handling instead.
    pub fn recover_local_saves(&self, vault: &Vault, binding: &Binding) -> Result<()> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        // A conflict choice commits its selected server baseline and supersedes
        // older operations as one resolution. Generic save recovery cannot
        // promote that intent before complete_local_resolution performs it.
        let mut query = self.db.prepare("SELECT id,path,before_hash,after_hash FROM local_saves s WHERE binding_id=?1 AND state='prepared' AND NOT EXISTS(SELECT 1 FROM local_resolutions r WHERE r.job_id=s.id AND r.state='prepared') ORDER BY rowid")?;
        let pending = query
            .query_map([&binding.id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(query);
        for (id, path, before, after) in pending {
            let current = vault.read_note(&path).ok().map(|note| note.revision);
            let state = match current.as_deref() {
                Some(hash) if hash == after => "saved",
                // Matching the old bytes also permits write-then-external-restore.
                Some(hash) if hash == before => "uncertain",
                _ => "uncertain",
            };
            self.db.execute(
                "UPDATE local_saves SET state=?2 WHERE id=?1 AND state='prepared'",
                params![id, state],
            )?;
        }
        Ok(())
    }

    pub fn local_saves(&self, binding: &Binding) -> Result<Vec<SavedChange>> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT id,file_id,path,before_hash,after_hash,bytes,state,operation_id FROM local_saves WHERE binding_id=?1 AND state IN ('saved','uncertain') ORDER BY rowid")?;
        let rows = query.query_map([&binding.id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Vec<u8>>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
            ))
        })?;
        rows.map(|row| {
            let (id, file_id, path, before_hash, after_hash, bytes, state, operation_id) = row?;
            if revision(&bytes) != after_hash {
                return Err(Error::Invalid);
            }
            Ok(SavedChange {
                id,
                file_id: file_id.try_into().map_err(|_| Error::Invalid)?,
                path,
                before_hash,
                after_hash,
                bytes,
                state,
                operation_id,
            })
        })
        .collect()
    }

    /// The caller serializes local writes through the existing active-vault guard.
    pub fn save_note(
        &mut self,
        vault: &Vault,
        path: &str,
        content: &str,
        expected: &str,
    ) -> Result<SaveOutcome> {
        let intent = self.prepare_local_save(vault, path, content.as_bytes(), expected)?;
        #[cfg(feature = "e2e")]
        if intent.is_some() {
            crate::checkpoint::reach("save_prepared")?;
        }
        let hash = vault.save_note(path, content, expected)?;
        #[cfg(feature = "e2e")]
        if intent.is_some() {
            crate::checkpoint::reach("save_written")?;
        }
        let sync_warning =
            intent.is_some_and(|intent| self.finish_local_save(&intent, &hash).is_err());
        Ok(SaveOutcome {
            revision: hash,
            sync_warning,
        })
    }
}
