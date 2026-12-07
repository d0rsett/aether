//! Epoch transitions retain the old request bodies and baseline provenance.
//! Different bytes are always a conflict, even when the old local file was clean.
use crate::{records::Base, Binding, Error, Result, Store};
use aether_core::{files::revision, vault::Vault};
use aether_protocol::*;
use rusqlite::params;

fn json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|_| Error::Invalid)
}
fn file_path(file: &FileState) -> &str {
    match file {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
impl Store {
    /// Old versions remain exportable through successive verified adoptions of
    /// this exact connection. An epoch alone never authorizes another binding.
    pub(crate) fn retained_epoch_source(
        &self,
        binding: &Binding,
        note_id: &str,
        epoch: &Epoch,
    ) -> Result<bool> {
        use std::collections::{BTreeMap, BTreeSet, VecDeque};
        self.require(binding)?;
        let linked:bool=self.db.query_row("WITH RECURSIVE sources(id) AS (SELECT ?1 UNION SELECT l.source_id FROM retained_note_sources l JOIN sources s ON l.note_id=s.id JOIN note_incoming n ON n.id=l.note_id JOIN note_incoming p ON p.id=l.source_id WHERE n.binding_id=?2 AND p.binding_id=n.binding_id AND n.file_id=p.file_id AND n.base_json=p.base_json AND json_extract(n.cursor_json,'$.epoch')=json_extract(p.cursor_json,'$.epoch') AND n.state_json=p.state_json) SELECT EXISTS(SELECT 1 FROM reconciliation_progress p JOIN reconciliation_runs r ON r.id=p.run_id JOIN reconciliation_adoptions a ON a.run_id=r.id WHERE p.note_id IN (SELECT id FROM sources) AND r.binding_id=?2 AND r.applied=1) OR EXISTS(SELECT 1 FROM reconciliation_archived_notes n JOIN reconciliation_runs r ON r.id=n.run_id JOIN reconciliation_adoptions a ON a.run_id=r.id WHERE n.note_id IN (SELECT id FROM sources) AND r.binding_id=?2 AND r.applied=1)",params![note_id,binding.id],|row|row.get(0))?;
        if !linked {
            return Ok(false);
        }
        let mut edges: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut query=self.db.prepare("SELECT r.source_json,a.binding_json FROM reconciliation_adoptions a JOIN reconciliation_runs r ON r.id=a.run_id WHERE r.binding_id=?1 AND r.applied=1")?;
        for row in query.query_map([&binding.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (source, target) = row?;
            let source: Binding = decode(&source)?;
            let target: Binding = decode(&target)?;
            for candidate in [&source, &target] {
                let mut same = candidate.clone();
                same.epoch = binding.epoch.clone();
                if same != *binding {
                    return Err(Error::Binding);
                }
            }
            edges
                .entry(source.epoch.as_str().into())
                .or_default()
                .insert(target.epoch.as_str().into());
        }
        let mut pending = VecDeque::from([epoch.as_str().to_owned()]);
        let mut visited = BTreeSet::new();
        while let Some(current) = pending.pop_front() {
            if current == binding.epoch.as_str() {
                return Ok(true);
            }
            if visited.insert(current.clone()) {
                if let Some(next) = edges.get(&current) {
                    pending.extend(next.iter().cloned());
                }
            }
        }
        Ok(false)
    }
    pub(super) fn retain_superseded_intents(
        &self,
        binding: &Binding,
        id: &str,
        file: &FileId,
        local: Option<&[u8]>,
    ) -> Result<()> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        self.db.execute("INSERT OR IGNORE INTO reconciliation_archived_notes SELECT ?1,n.id FROM note_incoming n WHERE n.binding_id=?2 AND n.file_id=?3 AND json_extract(n.cursor_json,'$.epoch')=?4 AND (n.state='prepared' OR (n.state='conflict' AND n.resolved=0))",params![id,binding.id,file.as_str(),binding.epoch.as_str()])?;
        self.db.execute("UPDATE note_incoming SET state='conflict',observed_bytes=coalesce(observed_bytes,?3) WHERE binding_id=?1 AND file_id=?2 AND state='prepared'",params![binding.id,file.as_str(),local])?;
        self.db.execute("UPDATE local_saves SET state='uncertain' WHERE binding_id=?1 AND file_id=?2 AND state='prepared' AND EXISTS(SELECT 1 FROM local_resolutions r WHERE r.job_id=local_saves.id AND r.state='prepared')",params![binding.id,file.as_str()])?;
        self.db.execute("UPDATE local_resolutions SET state='cancelled' WHERE state='prepared' AND job_id IN(SELECT id FROM local_saves WHERE binding_id=?1 AND file_id=?2)",params![binding.id,file.as_str()])?;
        tx.commit()?;
        Ok(())
    }
    /// Retain one old/current/server comparison before adopting the new epoch.
    /// Originals are never replaced during an epoch transition.
    pub fn stage_epoch_snapshot_note(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        file: &FileId,
        draft: Option<&str>,
    ) -> Result<()> {
        self.reconciliation_source(binding, id)?;
        if self.binding(vault)?.as_ref() != Some(binding)
            || draft.is_some_and(|text| text.len() > MAX_FILE_BYTES as usize)
        {
            return Err(Error::Binding);
        }
        let snapshot = self.reconciliation_header(binding, id)?;
        if snapshot.cursor.epoch == binding.epoch {
            return Err(Error::Binding);
        }
        let (base, done): (String, bool) = self.db.query_row(
            "SELECT base_json,done FROM reconciliation_progress WHERE run_id=?1 AND file_id=?2",
            params![id, file.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if done {
            return Ok(());
        }
        let base: Base = decode(&base)?;
        let path = file_path(&base.file);
        let local = vault
            .observe_saved_file(path, u64::from(MAX_FILE_BYTES))?
            .map(|saved| saved.bytes);
        self.retain_superseded_intents(binding, id, file, local.as_deref())?;
        let remote_state = self.reconciliation_file_state(id, file)?;
        let Some(server) = remote_state.as_ref() else {
            self.db.execute("UPDATE reconciliation_progress SET done=1,issue='missing_server_file' WHERE run_id=?1 AND file_id=?2",params![id,file.as_str()])?;
            return Ok(());
        };
        let server_bytes = self.reconciliation_file_bytes(binding, id, file)?;
        let hash = local.as_deref().map(revision);
        let pending:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain')) OR EXISTS(SELECT 1 FROM queue q,json_each(q.body,'$.message.changes') c WHERE q.binding_id=?1 AND q.state!='confirmed' AND json_extract(c.value,'$.fileId')=?2)",params![binding.id,file.as_str()],|row|row.get(0))?;
        let old_conflict:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='conflict' AND resolved=0)",params![binding.id,file.as_str()],|row|row.get(0))?;
        let same = matches!(server,FileState::Live{path:remote,sha256,..} if remote.as_str()==path && hash.as_deref()==Some(sha256.as_str()));
        let conflict = !same || pending || old_conflict || draft.is_some();
        let note_id = format!("rec_{id}_{}", file.as_str());
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        self.db.execute("INSERT OR IGNORE INTO note_incoming(id,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,draft_bytes,cursor_json,state) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",params![note_id,binding.id,file.as_str(),path,json(server)?,json(&base)?,server_bytes,hash,local,draft.map(str::as_bytes),json(&snapshot.cursor)?,if conflict {"conflict"}else{"applied"}])?;
        self.db.execute("UPDATE reconciliation_progress SET note_id=?3,done=1,issue=?4 WHERE run_id=?1 AND file_id=?2",params![id,file.as_str(),note_id,if matches!(server,FileState::Deleted{..}) {Some("missing_server_file")}else if file_path(server)!=path {Some("unsupported_file_change")}else{None}])?;
        tx.commit()?;
        Ok(())
    }
    /// A single metadata transaction changes the epoch after every old identity
    /// has a retained comparison or a visible unsupported/missing-file decision.
    pub fn adopt_reconciliation_epoch(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
    ) -> Result<Binding> {
        self.reconciliation_source(binding, id)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let material = self.reconciliation_metadata(binding, id)?;
        if material.snapshot.cursor.epoch == binding.epoch {
            return Ok(binding.clone());
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let blocked:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM reconciliation_progress WHERE run_id=?1 AND done=0) OR NOT EXISTS(SELECT 1 FROM reconciliation_adoptions WHERE run_id=?1) OR EXISTS(SELECT 1 FROM queue WHERE binding_id=?2 AND state='sending') OR EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?2 AND state='prepared') OR EXISTS(SELECT 1 FROM local_resolutions r JOIN local_saves s ON s.id=r.job_id WHERE s.binding_id=?2 AND r.state='prepared')",params![id,binding.id],|row|row.get(0))?;
        if blocked {
            return Err(Error::Invalid);
        }
        let mut target = binding.clone();
        target.epoch = material.snapshot.cursor.epoch.clone();
        // A save completed after an earlier file was staged: keep its queued
        // candidate and require an explicit choice against this new history.
        self.db.execute("UPDATE note_incoming SET state='conflict' WHERE id IN (SELECT p.note_id FROM reconciliation_progress p WHERE p.run_id=?1 AND EXISTS(SELECT 1 FROM local_saves s WHERE s.binding_id=?2 AND s.file_id=p.file_id AND s.state IN ('prepared','saved','uncertain')))",params![id,binding.id])?;
        self.db
            .execute("DELETE FROM bases WHERE binding_id=?1", [&binding.id])?;
        self.db.execute(
            "DELETE FROM note_positions WHERE binding_id=?1",
            [&binding.id],
        )?;
        for state in material.files {
            let known:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM reconciliation_progress WHERE run_id=?1 AND file_id=?2 AND issue IS NULL)",params![id,state.file_id().as_str()],|row|row.get(0))?;
            if !known {
                continue;
            }
            let base = Base {
                file: state.clone(),
                epoch: target.epoch.clone(),
                content: None,
            };
            self.db.execute(
                "INSERT INTO bases VALUES(?1,?2,?3)",
                params![binding.id, state.file_id().as_str(), json(&base)?],
            )?;
            self.db.execute(
                "INSERT INTO note_positions VALUES(?1,?2,?3)",
                params![
                    binding.id,
                    state.file_id().as_str(),
                    json(&material.snapshot.cursor)?
                ],
            )?;
        }
        // State/diagnostics change, never the ID, request body or cached receipt.
        self.db.execute("INSERT OR IGNORE INTO epoch_held_operations SELECT binding_id,operation_id,?2 FROM queue WHERE binding_id=?1 AND state!='confirmed'",params![binding.id,id])?;
        self.db.execute("INSERT OR IGNORE INTO epoch_held_saves SELECT id,?2 FROM local_saves WHERE binding_id=?1 AND state IN ('prepared','saved','uncertain')",params![binding.id,id])?;
        self.db.execute("INSERT INTO queue_attempts(binding_id,operation_id,attempts,next_at_ms,failure_json) SELECT binding_id,operation_id,0,0,?2 FROM queue WHERE binding_id=?1 AND state!='confirmed' ON CONFLICT(binding_id,operation_id) DO UPDATE SET next_at_ms=0,failure_json=excluded.failure_json",params![binding.id,json(&crate::queue::FailureKind::Incompatible)?])?;
        self.db.execute(
            "UPDATE queue SET state='conflict' WHERE binding_id=?1 AND state!='confirmed'",
            [&binding.id],
        )?;
        self.db.execute("INSERT INTO binding_cursors VALUES(?1,?2) ON CONFLICT(binding_id) DO UPDATE SET cursor_json=excluded.cursor_json",params![binding.id,json(&material.snapshot.cursor)?])?;
        self.db.execute(
            "UPDATE bindings SET json=?2 WHERE id=?1",
            params![binding.id, json(&target)?],
        )?;
        self.db.execute(
            "UPDATE reconciliation_adoptions SET binding_json=?2 WHERE run_id=?1",
            params![id, json(&target)?],
        )?;
        self.db
            .execute("UPDATE reconciliation_runs SET applied=1 WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(target)
    }
}
