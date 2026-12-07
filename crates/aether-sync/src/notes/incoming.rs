use super::*;

#[derive(PartialEq, Eq)]
enum Publication {
    Allowed,
    Superseded,
    Unsupported,
}

impl Store {
    pub fn retain_note_event(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        path: &str,
        event: &NoteEvent,
        draft: Option<&str>,
    ) -> Result<Option<String>> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let base = self.note_base(binding, path)?;
        if draft.is_some_and(|text| text.len() > MAX_FILE_BYTES as usize) {
            return Err(Error::Invalid);
        }
        let file = base.file.file_id();
        if crate::namespace::held(&self.db, binding, file)? {
            return Err(Error::Remote(
                "Сначала завершите файловую группу этой заметки.".into(),
            ));
        }
        if event.cursor.epoch != binding.epoch
            || event.cursor.sequence.number() < self.note_position(binding, file)?.sequence.number()
            || event.through.epoch != binding.epoch
            || event.cursor.sequence.number() > event.through.sequence.number()
        {
            return Err(Error::Binding);
        }
        let pending:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='prepared')",params![binding.id,file.as_str()],|r|r.get(0))?;
        if pending {
            return Err(Error::Invalid);
        }
        if event.attachments.len() > 16384 {
            return Err(Error::Invalid);
        }
        if let Some(state) = &event.file {
            verify(state, event.bytes.as_deref())?;
        }
        // Publish verified dependencies before a note can expose their links.
        for state in &event.attachments {
            let bytes = self.received_attachment_bytes(binding, state)?;
            self.apply_attachment_event(vault, binding, state, bytes.as_deref(), &event.cursor)?;
        }
        let Some(state) = &event.file else {
            position(&self.db, binding, file, &event.cursor)?;
            return Ok(None);
        };
        if state.file_id() != file {
            return Err(Error::Binding);
        }
        if file_revision(state) <= file_revision(&base.file) {
            if file_revision(state) == file_revision(&base.file) && state != &base.file {
                return Err(Error::Invalid);
            }
            position(&self.db, binding, file, &event.cursor)?;
            return Ok(None);
        }
        let local = current_bytes(vault, path)?;
        let expected = local.as_deref().map(revision);
        let queued:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain'))",params![binding.id,file.as_str()],|r|r.get(0))?;
        let same_path = matches!(state,FileState::Live{path:remote,..} if remote.as_str()==path);
        let same_bytes = expected.as_deref() == content_hash(state) && expected.is_some();
        let clean = expected.as_deref() == content_hash(&base.file)
            && expected.is_some()
            && !queued
            && draft.is_none();
        let utf8 = event
            .bytes
            .as_deref()
            .is_some_and(|bytes| std::str::from_utf8(bytes).is_ok());
        let conflicted:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='conflict' AND resolved=0)",params![binding.id,file.as_str()],|r|r.get(0))?;
        let divergent:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain') AND (state!='saved' OR after_hash!=?3))",params![binding.id,file.as_str(),content_hash(state)],|row|row.get(0))?;
        let identical = same_bytes
            && !divergent
            && draft.is_none_or(|text| event.bytes.as_deref() == Some(text.as_bytes()));
        let apply = same_path && utf8 && !conflicted && (identical || clean);
        let id = crate::identifier()?;
        let tx = self.db.transaction()?;
        if expected.as_deref() == content_hash(&base.file) {
            if let Some(bytes) = local.as_deref() {
                super::baseline::retain(&tx, binding, &base, bytes)?;
            }
        }
        tx.execute("INSERT INTO note_incoming(id,binding_id,file_id,path,state_json,bytes,expected_hash,local_bytes,draft_bytes,cursor_json,state,base_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",params![id,binding.id,file.as_str(),path,json(state)?,event.bytes,expected,local,draft.map(str::as_bytes),json(&event.cursor)?,if apply {"prepared"}else{"conflict"},json(&base)?])?;
        if !apply {
            position(&tx, binding, file, &event.cursor)?;
        }
        tx.commit()?;
        if apply {
            self.capture_note_dependencies(
                vault,
                binding,
                &id,
                path,
                event.bytes.as_deref().ok_or(Error::Invalid)?,
            )?;
        }
        #[cfg(feature = "e2e")]
        if apply {
            crate::checkpoint::reach("incoming_prepared")?;
        }
        Ok(Some(id))
    }

    /// Replay after a process interruption before fetching further journal events.
    /// The original is replaced only if it still matches the retained precondition.
    pub fn apply_retained_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        draft: Option<&str>,
    ) -> Result<bool> {
        self.finish_retained_note(vault, binding, id, draft, Publication::Allowed)
    }

    /// A newer snapshot supersedes an interrupted journal publication. Recover
    /// an already-written file, but never publish the older bytes on this path.
    pub(crate) fn supersede_retained_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        draft: Option<&str>,
        supported: bool,
    ) -> Result<bool> {
        self.finish_retained_note(
            vault,
            binding,
            id,
            draft,
            if supported {
                Publication::Superseded
            } else {
                Publication::Unsupported
            },
        )
    }

    fn finish_retained_note(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        draft: Option<&str>,
        publication: Publication,
    ) -> Result<bool> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        if draft.is_some_and(|text| text.len() > MAX_FILE_BYTES as usize) {
            return Err(Error::Invalid);
        }
        let (path,state,bytes,expected,cursor,status,base):(String,String,Option<Vec<u8>>,Option<String>,String,String,String)=self.db.query_row("SELECT path,state_json,bytes,expected_hash,cursor_json,state,base_json FROM note_incoming WHERE id=?1 AND binding_id=?2",params![id,binding.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?)))?;
        if status != "prepared" {
            return Ok(status == "applied");
        }
        let resolution: Option<i64> = self.db.query_row(
            "SELECT save_barrier FROM note_incoming WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        let state: FileState = decode(&state)?;
        if crate::namespace::held(&self.db, binding, state.file_id())? {
            return Err(Error::Remote(
                "Сначала завершите файловую группу этой заметки.".into(),
            ));
        }
        verify(&state, bytes.as_deref())?;
        let current = current_bytes(vault, &path)?;
        let hash = current.as_deref().map(revision);
        let same = hash.as_deref() == content_hash(&state) && hash.is_some();
        let retained_base: Base = decode(&base)?;
        let actual_base = self
            .bases(binding)?
            .into_iter()
            .find(|base| base.file.file_id() == retained_base.file.file_id());
        let queued:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain') AND (?3 IS NULL OR rowid>?3))",params![binding.id,state.file_id().as_str(),resolution],|r|r.get(0))?;
        let divergent:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain') AND (?3 IS NULL OR rowid>?3) AND (state!='saved' OR after_hash!=?4))",params![binding.id,state.file_id().as_str(),resolution,content_hash(&state)],|row|row.get(0))?;
        if publication == Publication::Unsupported
            || draft.is_some_and(|text| !same || bytes.as_deref() != Some(text.as_bytes()))
            || (queued && (!same || divergent))
            || actual_base.as_ref().is_none_or(|base| {
                base.file != retained_base.file || base.epoch != retained_base.epoch
            })
            || (!same && hash != expected)
        {
            let tx = self.db.transaction()?;
            tx.execute(
                "UPDATE note_incoming SET state='conflict',observed_bytes=?2,draft_bytes=coalesce(?3,draft_bytes) WHERE id=?1",
                params![id, current,draft.map(str::as_bytes)],
            )?;
            if publication == Publication::Allowed {
                position(&tx, binding, state.file_id(), &decode(&cursor)?)?;
            }
            tx.commit()?;
            return Ok(false);
        }
        if publication == Publication::Allowed {
            if let Some(bytes) = &bytes {
                self.capture_note_dependencies(vault, binding, id, &path, bytes)?;
            }
        }
        if !same {
            if publication != Publication::Allowed {
                // A clean, unstarted journal publication can be superseded by
                // the snapshot. Its immutable versions remain retained. An
                // explicit conflict choice still requires user review.
                self.db.execute(
                    "UPDATE note_incoming SET state='conflict',resolved=?2,observed_bytes=?3 WHERE id=?1",
                    params![id, resolution.is_none(), current],
                )?;
                return Ok(false);
            }
            aether_core::renaming::assert_writable(vault, &path)?;
            let bytes = bytes.as_deref().ok_or(Error::Invalid)?;
            let text = std::str::from_utf8(bytes).map_err(|_| Error::Invalid)?;
            vault.save_note(&path, text, expected.as_deref().ok_or(Error::Invalid)?)?;
            #[cfg(feature = "e2e")]
            crate::checkpoint::reach("incoming_written")?;
        }
        let tx = self.db.transaction()?;
        let zero = Cursor {
            epoch: binding.epoch.clone(),
            sequence: "0".to_owned().try_into().map_err(|_| Error::Invalid)?,
        };
        crate::records::acknowledge(&tx, binding, std::slice::from_ref(&state), &zero)?;
        if publication == Publication::Allowed {
            position(&tx, binding, state.file_id(), &decode(&cursor)?)?;
        }
        if let Some(barrier) = resolution {
            super::resolution::finish_remote_resolution(&tx, binding, &state, barrier)?;
        }
        super::equality::settle(&tx, binding, &state, None)?;
        tx.execute("UPDATE note_incoming SET state='applied' WHERE id=?1", [id])?;
        tx.commit()?;
        Ok(true)
    }
}
