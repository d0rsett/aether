use super::*;

fn finish_resolution(
    db: &rusqlite::Connection,
    binding: &Binding,
    server: &FileState,
    barrier: i64,
) -> Result<()> {
    let file = server.file_id();
    db.execute("INSERT OR IGNORE INTO resolved_operations SELECT binding_id,operation_id FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND rowid<=?3 AND operation_id IS NOT NULL",params![binding.id,file.as_str(),barrier])?;
    db.execute("UPDATE local_saves SET state='conflicted' WHERE binding_id=?1 AND file_id=?2 AND rowid<=?3 AND state IN ('prepared','saved','uncertain')",params![binding.id,file.as_str(),barrier])?;
    db.execute("UPDATE local_resolutions SET state='cancelled' WHERE state='prepared' AND job_id IN(SELECT id FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND rowid<=?3)",params![binding.id,file.as_str(),barrier])?;
    let mut query=db.prepare("SELECT id,state_json FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='conflict' AND resolved=0")?;
    let rows = query
        .query_map(params![binding.id, file.as_str()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(query);
    for (id, state) in rows {
        let state: FileState = decode(&state)?;
        if file_revision(&state) <= file_revision(server) {
            db.execute("UPDATE note_incoming SET resolved=1 WHERE id=?1", [id])?;
        }
    }
    Ok(())
}
pub(super) fn finish_remote_resolution(
    db: &rusqlite::Connection,
    binding: &Binding,
    server: &FileState,
    barrier: i64,
) -> Result<()> {
    finish_resolution(db, binding, server, barrier)
}

impl Store {
    pub fn uncertain_note_ids(&self, binding: &Binding, path: &str) -> Result<Vec<String>> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT id FROM local_saves WHERE binding_id=?1 AND path=?2 AND state='uncertain' ORDER BY rowid")?;
        let rows = query
            .query_map(params![binding.id, path], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    pub fn retain_uncertain_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        path: &str,
        server_bytes: &[u8],
        draft: Option<&str>,
    ) -> Result<()> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding)
            || draft.is_some_and(|text| text.len() > MAX_FILE_BYTES as usize)
        {
            return Err(Error::Binding);
        }
        aether_core::renaming::assert_writable(vault, path)?;
        let base = self.note_base(binding, path)?;
        verify(&base.file, Some(server_bytes))?;
        let (candidate,hash):(Vec<u8>,String)=self.db.query_row("SELECT bytes,after_hash FROM local_saves WHERE id=?1 AND binding_id=?2 AND path=?3 AND state='uncertain'",params![id,binding.id,path],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if revision(&candidate) != hash {
            return Err(Error::Invalid);
        }
        let observed = current_bytes(vault, path)?;
        let cursor = self.note_position(binding, base.file.file_id())?;
        self.db.execute("INSERT OR IGNORE INTO note_incoming(id,binding_id,file_id,path,state_json,base_json,bytes,local_bytes,draft_bytes,observed_bytes,cursor_json,state) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'conflict')",params![id,binding.id,base.file.file_id().as_str(),path,json(&base.file)?,json(&base)?,server_bytes,candidate,draft.map(str::as_bytes),observed,json(&cursor)?])?;
        Ok(())
    }
    pub fn export_note_version(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        version: &str,
        destination: &str,
    ) -> Result<aether_core::files::Note> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let versions = self.note_versions(binding, id)?;
        let text = std::str::from_utf8(
            match version {
                "base" => versions.base_bytes.as_deref(),
                "server" => versions.server_bytes.as_deref(),
                "local" => versions.local_bytes.as_deref(),
                "draft" => versions.draft_bytes.as_deref(),
                "observed" => versions.observed_bytes.as_deref(),
                _ => return Err(Error::Invalid),
            }
            .ok_or(Error::Invalid)?,
        )
        .map_err(|_| Error::Invalid)?;
        Ok(vault.create_note(destination, text)?)
    }
    fn resolution_source(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        path: &str,
        expected: &str,
    ) -> Result<(NoteVersions, Vec<u8>, i64)> {
        aether_core::renaming::assert_writable(vault, path)?;
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding)
            || !self.note_exchange_supported(binding, path)?
            || self
                .note_conflicts(binding, path)?
                .first()
                .is_none_or(|latest| latest.id != id)
        {
            return Err(Error::Binding);
        }
        let versions = self.note_versions(binding, id)?;
        if self.note_base(binding, path)?.file.file_id() != versions.server.file_id() {
            return Err(Error::Binding);
        }
        if !matches!(&versions.server,FileState::Live{path:server,..} if server.as_str()==path) {
            return Err(Error::Binding);
        }
        let bytes = current_bytes(vault, path)?.ok_or(Error::Invalid)?;
        if revision(&bytes) != expected {
            return Err(aether_core::Error::Conflict.into());
        }
        let barrier = self.db.query_row(
            "SELECT coalesce(max(rowid),0) FROM local_saves WHERE binding_id=?1 AND file_id=?2",
            params![binding.id, versions.server.file_id().as_str()],
            |r| r.get(0),
        )?;
        Ok((versions, bytes, barrier))
    }
    /// An explicit user choice authorizes this save. The new intent and the server
    /// baseline commit together before touching the original; earlier candidates stay retained.
    pub fn keep_local_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        path: &str,
        content: &str,
        expected: &str,
    ) -> Result<crate::saves::SaveOutcome> {
        if content.len() > MAX_FILE_BYTES as usize {
            return Err(Error::Invalid);
        }
        let (versions, _, barrier) = self.resolution_source(vault, binding, id, path, expected)?;
        let job = crate::identifier()?;
        let hash = revision(content.as_bytes());
        let tx = self.db.transaction()?;
        tx.execute("INSERT INTO local_saves(id,binding_id,file_id,path,before_hash,after_hash,bytes,state) VALUES(?1,?2,?3,?4,?5,?6,?7,'prepared')",params![job,binding.id,versions.server.file_id().as_str(),path,expected,hash,content.as_bytes()])?;
        tx.execute(
            "INSERT INTO local_resolutions VALUES(?1,?2,?3,?4,'prepared')",
            params![job, id, json(&versions.server)?, barrier],
        )?;
        tx.commit()?;
        let written = vault.save_note(path, content, expected)?;
        let sync_warning = self
            .complete_local_resolution(vault, binding, &job)
            .is_err();
        Ok(crate::saves::SaveOutcome {
            revision: written,
            sync_warning,
        })
    }
    fn complete_local_resolution(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        job: &str,
    ) -> Result<()> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let (path,hash,server,barrier):(String,String,String,i64)=self.db.query_row("SELECT s.path,s.after_hash,r.server_json,r.save_barrier FROM local_resolutions r JOIN local_saves s ON s.id=r.job_id WHERE r.job_id=?1 AND s.binding_id=?2 AND r.state='prepared'",params![job,binding.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        if current_bytes(vault, &path)?
            .as_deref()
            .map(revision)
            .as_deref()
            != Some(&hash)
        {
            return Err(Error::Invalid);
        }
        let server: FileState = decode(&server)?;
        let tx = self.db.transaction()?;
        let zero = Cursor {
            epoch: binding.epoch.clone(),
            sequence: "0".to_owned().try_into().map_err(|_| Error::Invalid)?,
        };
        crate::records::acknowledge(&tx, binding, std::slice::from_ref(&server), &zero)?;
        finish_resolution(&tx, binding, &server, barrier)?;
        tx.execute("UPDATE local_saves SET state='saved' WHERE id=?1", [job])?;
        tx.execute(
            "UPDATE local_resolutions SET state='complete' WHERE job_id=?1",
            [job],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn recover_local_resolutions(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        path: &str,
    ) -> Result<()> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT r.job_id,s.after_hash FROM local_resolutions r JOIN local_saves s ON s.id=r.job_id WHERE s.binding_id=?1 AND s.path=?2 AND r.state='prepared' ORDER BY s.rowid")?;
        let jobs = query
            .query_map(params![binding.id, path], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(query);
        for (job, hash) in jobs {
            if current_bytes(vault, path)?
                .as_deref()
                .map(revision)
                .as_deref()
                == Some(&hash)
            {
                self.complete_local_resolution(vault, binding, &job)?;
            }
        }
        Ok(())
    }
    /// Retain the current file and editor text before applying the explicitly selected
    /// server version. The normal replay path completes publication and metadata atomically.
    pub fn keep_remote_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        path: &str,
        draft: Option<&str>,
        expected: &str,
    ) -> Result<String> {
        if draft.is_some_and(|text| text.len() > MAX_FILE_BYTES as usize) {
            return Err(Error::Invalid);
        }
        let (versions, local, barrier) =
            self.resolution_source(vault, binding, id, path, expected)?;
        let bytes = versions.server_bytes.ok_or(Error::Invalid)?;
        std::str::from_utf8(&bytes).map_err(|_| Error::Invalid)?;
        let base = self.note_base(binding, path)?;
        let cursor = self.note_position(binding, versions.server.file_id())?;
        let next = crate::identifier()?;
        self.db.execute("INSERT INTO note_incoming(id,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,draft_bytes,cursor_json,state,resolution_of,save_barrier) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'prepared',?12,?13)",params![next,binding.id,versions.server.file_id().as_str(),path,json(&versions.server)?,json(&base)?,bytes,expected,local,draft.map(str::as_bytes),json(&cursor)?,id,barrier])?;
        Ok(next)
    }
    /// Called if the editor changed while the host was applying an incoming version.
    /// The file is already safely retained/applied; retain the newer editor text too.
    pub fn protect_note_draft(
        &mut self,
        binding: &Binding,
        id: &str,
        path: &str,
        draft: &str,
    ) -> Result<()> {
        self.require(binding)?;
        if draft.len() > MAX_FILE_BYTES as usize {
            return Err(Error::Invalid);
        }
        let next = crate::identifier()?;
        let (file,cursor):(String,String)=self.db.query_row("SELECT file_id,cursor_json FROM note_incoming WHERE id=?1 AND binding_id=?2 AND path=?3 AND state IN ('prepared','applied')",params![id,binding.id,path],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let file: FileId = file.try_into().map_err(|_| Error::Invalid)?;
        let mut cursor: Cursor = decode(&cursor)?;
        let prior = self.note_position(binding, &file)?;
        if prior.sequence.number() > cursor.sequence.number() {
            cursor = prior;
        }
        let tx = self.db.transaction()?;
        let changed=tx.execute("INSERT INTO note_incoming(id,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,draft_bytes,observed_bytes,cursor_json,state) SELECT ?4,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,?3,observed_bytes,?5,'conflict' FROM note_incoming WHERE id=?1 AND binding_id=?2 AND state IN ('prepared','applied')",params![id,binding.id,draft.as_bytes(),next,json(&cursor)?])?;
        if changed != 1 {
            return Err(Error::Invalid);
        }
        tx.execute(
            "INSERT INTO retained_note_sources VALUES(?1,?2)",
            params![next, id],
        )?;
        tx.execute(
            "UPDATE note_incoming SET state='conflict',resolved=1 WHERE id=?1 AND state='prepared'",
            [id],
        )?;
        position(&tx, binding, &file, &cursor)?;
        tx.commit()?;
        Ok(())
    }
}
