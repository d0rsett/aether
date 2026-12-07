//! Durable per-file snapshot decisions. Unsupported operations retain evidence;
//! this module never infers a deletion or file identity from a display path.
use crate::{notes::NoteEvent, records::Base, Binding, Error, Result, Store};
use aether_core::vault::Vault;
use aether_protocol::*;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

fn json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|_| Error::Invalid)
}
fn number(file: &FileState) -> u64 {
    match file {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => {
            revision.as_str().parse().unwrap_or(0)
        }
    }
}
fn path(file: &FileState) -> &str {
    match file {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
fn markdown(path: &str) -> bool {
    let path = path.to_lowercase();
    path.ends_with(".md") || path.ends_with(".markdown")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationIssue {
    pub path: String,
    pub reason: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedNote {
    pub path: String,
    pub revision: String,
    pub applied: Vec<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationProgress {
    pub run_id: String,
    pub epoch_changed: bool,
    pub complete: bool,
    pub remaining: u64,
    pub issues: Vec<ReconciliationIssue>,
}
impl Store {
    pub fn latest_reconciliation_progress(
        &self,
        binding: &Binding,
    ) -> Result<Option<ReconciliationProgress>> {
        self.require(binding)?;
        let id:Option<String>=self.db.query_row("SELECT r.id FROM reconciliation_runs r WHERE r.binding_id=?1 AND r.expired=0 AND EXISTS(SELECT 1 FROM reconciliation_adoptions a WHERE a.run_id=r.id AND (r.source_json=?2 OR a.binding_json=?2)) ORDER BY r.rowid DESC LIMIT 1",params![binding.id,json(binding)?],|row|row.get(0)).optional()?;
        id.map(|id| self.reconciliation_progress(binding, &id))
            .transpose()
    }
    /// Also used after failed acknowledgement/progress commits. Only report an
    /// actual publication whose retained server bytes still match disk. Results
    /// contain metadata, never whole-vault note bodies.
    pub fn reconciliation_published_note(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        file: &FileId,
    ) -> Result<Option<PublishedNote>> {
        self.reconciliation_source(binding, id)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let row:Option<(String,String,String)> = self.db.query_row("SELECT n.id,n.path,n.state_json FROM reconciliation_progress p JOIN note_incoming n ON n.id=p.note_id WHERE p.run_id=?1 AND p.file_id=?2 AND n.binding_id=?3 AND n.state IN ('prepared','applied')",params![id,file.as_str(),binding.id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional()?;
        let Some((note_id, path, state)) = row else {
            return Ok(None);
        };
        let state: FileState = decode(&state)?;
        let FileState::Live {
            file_id,
            path: remote,
            sha256,
            ..
        } = state
        else {
            return Ok(None);
        };
        if file_id != *file || remote.as_str() != path {
            return Err(Error::Invalid);
        }
        let Some(observed) = vault.observe_saved_file(&path, u64::from(MAX_FILE_BYTES))? else {
            return Ok(None);
        };
        if aether_core::files::revision(&observed.bytes) != sha256.as_str() {
            return Ok(None);
        }
        Ok(Some(PublishedNote {
            path,
            revision: sha256.as_str().into(),
            applied: vec![note_id],
        }))
    }
    pub fn active_reconciliation(&self, binding: &Binding) -> Result<Option<String>> {
        self.require(binding)?;
        Ok(self.db.query_row("SELECT r.id FROM reconciliation_runs r WHERE r.binding_id=?1 AND r.applied=0 AND r.expired=0 AND (r.source_json=?2 OR EXISTS(SELECT 1 FROM reconciliation_adoptions a WHERE a.run_id=r.id AND a.binding_json=?2)) ORDER BY r.rowid DESC LIMIT 1",params![binding.id,json(binding)?],|row|row.get(0)).optional()?)
    }
    pub fn reconciliation_probe_cursor(&self, binding: &Binding) -> Result<Cursor> {
        self.require(binding)?;
        let mut cursor = self.binding_cursor(binding)?.unwrap_or(Cursor {
            epoch: binding.epoch.clone(),
            sequence: "0".to_owned().try_into().map_err(|_| Error::Invalid)?,
        });
        let mut query = self
            .db
            .prepare("SELECT cursor_json FROM note_positions WHERE binding_id=?1")?;
        for row in query.query_map([&binding.id], |row| row.get::<_, String>(0))? {
            let candidate: Cursor = decode(&row?)?;
            if candidate.epoch != binding.epoch {
                return Err(Error::ReconciliationRequired);
            }
            if candidate.sequence.number() < cursor.sequence.number() {
                cursor = candidate;
            }
        }
        Ok(cursor)
    }
    /// Freeze the file identities/bases being reconciled before any original is
    /// touched. Reopening the run never replaces this provenance with newer bases.
    pub fn prepare_reconciliation(&self, binding: &Binding, id: &str) -> Result<()> {
        self.reconciliation_source(binding, id)?;
        let structural: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM namespace_snapshot_runs WHERE run_id=?1) OR EXISTS(SELECT 1 FROM namespace_jobs WHERE binding_id=?2 AND epoch=?3 AND phase IN ('prepared','conflict','applying','rolling_back'))",
            params![id,binding.id,binding.epoch.as_str()],
            |r|r.get(0),
        )?;
        if structural {
            return Err(Error::ReconciliationRequired);
        }
        let material = self.reconciliation_metadata(binding, id)?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let started: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM reconciliation_adoptions WHERE run_id=?1)",
            [id],
            |row| row.get(0),
        )?;
        if !started {
            for base in self.bases(binding)? {
                self.db.execute("INSERT INTO reconciliation_progress(run_id,file_id,path,base_json) VALUES(?1,?2,?3,?4)",params![id,base.file.file_id().as_str(),path(&base.file),json(&base)?])?;
            }
            for file in material.files {
                let attachment = material.snapshot.cursor.epoch == binding.epoch
                    && matches!(&file,FileState::Live {path,..} if crate::attachments::attachment(path.as_str()));
                self.db.execute("INSERT OR IGNORE INTO reconciliation_progress(run_id,file_id,path,base_json,issue,done) VALUES(?1,?2,?3,?4,?5,?6)",params![id,file.file_id().as_str(),path(&file),json(&Base{file:file.clone(),epoch:material.snapshot.cursor.epoch.clone(),content:None})?,if attachment {None}else{Some("untracked_server_file")},!attachment])?;
            }
            self.db.execute(
                "INSERT INTO reconciliation_adoptions VALUES(?1,?2)",
                params![id, json(binding)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn reconciliation_pending_files(
        &self,
        binding: &Binding,
        id: &str,
    ) -> Result<Vec<(FileId, String)>> {
        self.reconciliation_source(binding, id)?;
        let mut query = self.db.prepare("SELECT file_id,path FROM reconciliation_progress WHERE run_id=?1 AND done=0 ORDER BY rowid")?;
        let mut result: Vec<(FileId, String)> = query
            .query_map([id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .map(|row| {
                let (file, path) = row?;
                Ok((file.try_into().map_err(|_| Error::Invalid)?, path))
            })
            .collect::<Result<Vec<_>>>()?;
        // Dependencies are prepared before any note can publish a link to them.
        result.sort_by_key(|(_, path)| !crate::attachments::attachment(path));
        Ok(result)
    }
    pub fn reconciliation_progress(
        &self,
        binding: &Binding,
        id: &str,
    ) -> Result<ReconciliationProgress> {
        self.reconciliation_source(binding, id)?;
        let (snapshot, complete): (String, bool) = self.db.query_row(
            "SELECT snapshot_json,applied FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let source: String = self.db.query_row(
            "SELECT source_json FROM reconciliation_runs WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        let snapshot: Snapshot = decode(&snapshot)?;
        let source: Binding = decode(&source)?;
        let remaining: i64 = self.db.query_row(
            "SELECT count(*) FROM reconciliation_progress WHERE run_id=?1 AND done=0",
            [id],
            |row| row.get(0),
        )?;
        let mut query = self.db.prepare("SELECT path,issue FROM reconciliation_progress WHERE run_id=?1 AND issue IS NOT NULL ORDER BY rowid")?;
        let issues = query
            .query_map([id], |row| {
                Ok(ReconciliationIssue {
                    path: row.get(0)?,
                    reason: row.get(1)?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(ReconciliationProgress {
            run_id: id.into(),
            epoch_changed: snapshot.cursor.epoch != source.epoch,
            complete,
            remaining: remaining.try_into().map_err(|_| Error::Invalid)?,
            issues,
        })
    }
    /// Apply one supported existing note using the same durable incoming intent
    /// as journal exchange. Host callers serialize this one-file boundary.
    pub fn reconcile_snapshot_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        file: &FileId,
        draft: Option<&str>,
    ) -> Result<Option<String>> {
        self.reconciliation_source(binding, id)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let snapshot = self.reconciliation_header(binding, id)?;
        if snapshot.cursor.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        let (saved,previous,done):(String,Option<String>,bool) = self.db.query_row("SELECT base_json,note_id,done FROM reconciliation_progress WHERE run_id=?1 AND file_id=?2",params![id,file.as_str()],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
        if done {
            return Ok(None);
        }
        let base: Base = decode(&saved)?;
        let local_path = path(&base.file);
        if let Some(previous) = previous {
            let applied = self.apply_retained_note(vault, binding, &previous, draft)?;
            self.db.execute(
                "UPDATE reconciliation_progress SET done=1 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str()],
            )?;
            return Ok(applied.then_some(previous));
        }
        let remote_state = self.reconciliation_file_state(id, file)?;
        let state = remote_state.as_ref();
        if crate::attachments::attachment(local_path) {
            if let Some(state @ FileState::Live { path, .. }) = state {
                if path.as_str() == local_path {
                    let bytes = self.reconciliation_file_bytes(binding, id, file)?;
                    self.apply_attachment_event(
                        vault,
                        binding,
                        state,
                        Some(&bytes),
                        &snapshot.cursor,
                    )?;
                    self.db.execute("UPDATE reconciliation_progress SET done=1,issue=NULL WHERE run_id=?1 AND file_id=?2",params![id,file.as_str()])?;
                    return Ok(None);
                }
            }
        }
        let issue = match state {
            None => Some("missing_server_file"),
            Some(state)
                if !markdown(local_path)
                    || !matches!(state,FileState::Live{path,..} if path.as_str()==local_path) =>
            {
                Some("unsupported_file_change")
            }
            _ => None,
        };
        // An ordinary note exchange may have stopped before its acknowledgement.
        // Its cursor can predate this snapshot even in the same epoch. Retain
        // that provenance and settle it without writing stale server bytes.
        let pending = {
            let mut query = self.db.prepare("SELECT id FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='prepared' ORDER BY rowid")?;
            let rows = query
                .query_map(params![binding.id, file.as_str()], |row| {
                    row.get::<_, String>(0)
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            rows
        };
        for pending in pending {
            let (cursor, prior): (String, String) = self.db.query_row(
                "SELECT cursor_json,state_json FROM note_incoming WHERE id=?1 AND binding_id=?2",
                params![pending, binding.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let cursor: Cursor = decode(&cursor)?;
            let prior: FileState = decode(&prior)?;
            if issue.is_none() && cursor == snapshot.cursor && Some(&prior) == state {
                continue;
            }
            if cursor.epoch != binding.epoch
                || cursor.sequence.number() > snapshot.cursor.sequence.number()
                || state.is_some_and(|state| number(&prior) > number(state))
            {
                return Err(Error::Invalid);
            }
            self.db.execute(
                "INSERT OR IGNORE INTO reconciliation_archived_notes VALUES(?1,?2)",
                params![id, pending],
            )?;
            self.supersede_retained_note(vault, binding, &pending, draft, issue.is_none())?;
        }
        if let Some(issue) = issue {
            let local = vault
                .observe_saved_file(local_path, u64::from(MAX_FILE_BYTES))?
                .map(|saved| saved.bytes);
            self.retain_superseded_intents(binding, id, file, local.as_deref())?;
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            self.require_saved_binding(binding)?;
            super::hold_file(&self.db, binding, id, file)?;
            self.db.execute(
                "UPDATE reconciliation_progress SET issue=?3,done=1 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str(), issue],
            )?;
            tx.commit()?;
            return Ok(None);
        }
        let state = state.ok_or(Error::Invalid)?;
        let actual = self.note_base(binding, local_path)?;
        let cursor = self.note_position(binding, file)?;
        if cursor.sequence.number() > snapshot.cursor.sequence.number()
            || number(&actual.file) > number(state)
        {
            self.db.execute(
                "UPDATE reconciliation_progress SET done=1 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str()],
            )?;
            return Ok(None);
        }
        // A crash between incoming retention and progress linkage is found by
        // the immutable file/cursor pair; it never duplicates a conflict version.
        let existing: Option<String> = self.db.query_row("SELECT id FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND cursor_json=?3 AND state_json=?4 ORDER BY rowid DESC LIMIT 1",params![binding.id,file.as_str(),json(&snapshot.cursor)?,json(state)?],|row|row.get(0)).optional()?;
        let retained = if let Some(existing) = existing {
            Some(existing)
        } else {
            let bytes = self.reconciliation_file_bytes(binding, id, file)?;
            self.retain_note_event(
                vault,
                binding,
                local_path,
                &NoteEvent {
                    attachments: Vec::new(),
                    file: Some(state.clone()),
                    bytes: Some(bytes),
                    cursor: snapshot.cursor.clone(),
                    through: snapshot.cursor.clone(),
                    has_more: false,
                },
                draft,
            )?
        };
        if let Some(retained) = retained {
            self.db.execute(
                "UPDATE reconciliation_progress SET note_id=?3 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str(), retained],
            )?;
            let applied = self.apply_retained_note(vault, binding, &retained, draft)?;
            self.db.execute(
                "UPDATE reconciliation_progress SET done=1 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str()],
            )?;
            Ok(applied.then_some(retained))
        } else {
            self.db.execute(
                "UPDATE reconciliation_progress SET done=1 WHERE run_id=?1 AND file_id=?2",
                params![id, file.as_str()],
            )?;
            Ok(None)
        }
    }
    pub fn finish_reconciliation(&self, binding: &Binding, id: &str) -> Result<()> {
        self.reconciliation_source(binding, id)?;
        let material = self.reconciliation_metadata(binding, id)?;
        if material.snapshot.cursor.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let prepared: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM reconciliation_adoptions WHERE run_id=?1)",
            [id],
            |row| row.get(0),
        )?;
        if !prepared {
            return Err(Error::Invalid);
        }
        let remaining: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM reconciliation_progress WHERE run_id=?1 AND done=0)",
            [id],
            |row| row.get(0),
        )?;
        if remaining {
            return Err(Error::Invalid);
        }
        crate::records::acknowledge(&self.db, binding, &[], &material.snapshot.cursor)?;
        // Unsupported/missing decisions are durable too. The snapshot pins their
        // evidence, so the expired old per-file cursor must not trigger a loop.
        self.db.execute("INSERT INTO note_positions(binding_id,file_id,cursor_json) SELECT ?1,p.file_id,?3 FROM reconciliation_progress p WHERE p.run_id=?2 ON CONFLICT(binding_id,file_id) DO UPDATE SET cursor_json=CASE WHEN CAST(json_extract(note_positions.cursor_json,'$.sequence') AS INTEGER)<CAST(json_extract(excluded.cursor_json,'$.sequence') AS INTEGER) THEN excluded.cursor_json ELSE note_positions.cursor_json END",params![binding.id,id,json(&material.snapshot.cursor)?])?;
        self.db
            .execute("UPDATE reconciliation_runs SET applied=1 WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(())
    }
}
