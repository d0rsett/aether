//! Incoming binary intents retain both sides before a checked original write.
use super::*;

fn current_bytes(vault: &Vault, path: &str) -> Result<Option<Vec<u8>>> {
    match std::fs::metadata(vault.resolve(path, false)?) {
        Ok(_) => Ok(Some(vault.read_bytes(path, u64::from(MAX_FILE_BYTES))?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}
impl Store {
    pub(crate) fn apply_attachment_event(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        state: &FileState,
        bytes: Option<&[u8]>,
        cursor: &Cursor,
    ) -> Result<()> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) || cursor.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        let FileState::Live {
            file_id,
            path,
            revision: remote_revision,
            sha256,
            byte_length,
        } = state
        else {
            return Err(Error::Invalid);
        };
        if !attachment(path.as_str()) || *byte_length > MAX_FILE_BYTES {
            return Err(Error::Invalid);
        }
        let bases = self.bases(binding)?;
        if bases.iter().any(|base| {
            base.file.file_id() != file_id
                && file_path(&base.file).eq_ignore_ascii_case(path.as_str())
        }) {
            return Err(Error::Binding);
        }
        let base = bases.iter().find(|base| base.file.file_id() == file_id);
        if let Some(base) = base {
            let current_revision = match &base.file {
                FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => revision,
            };
            if current_revision
                .as_str()
                .parse::<u64>()
                .map_err(|_| Error::Invalid)?
                >= remote_revision
                    .as_str()
                    .parse::<u64>()
                    .map_err(|_| Error::Invalid)?
            {
                if current_revision == remote_revision && base.file != *state {
                    return Err(Error::Invalid);
                }
                let ready = current_bytes(vault, file_path(&base.file))?;
                if !matches!(&base.file,FileState::Live {path:current,sha256,byte_length,..}
                    if current==path && ready.as_deref().is_some_and(|bytes|bytes.len()==*byte_length as usize && revision(bytes)==sha256.as_str()))
                {
                    return Err(Error::Remote("Вложение отсутствует или изменено локально. Исходный файл сохранён; восстановите нужную копию перед повторным обменом.".into()));
                }
                return Ok(());
            }
            if file_path(&base.file) != path.as_str() {
                return Err(Error::Binding);
            }
        }
        let bytes = bytes.ok_or(Error::Invalid)?;
        if bytes.len() != *byte_length as usize || revision(bytes) != sha256.as_str() {
            return Err(Error::Invalid);
        }
        let existing: Option<(String,Vec<u8>)> = self.db.query_row(
            "SELECT id,bytes FROM incoming_attachments WHERE binding_id=?1 AND file_id=?2 AND epoch=?3 AND revision=?4",
            params![binding.id,file_id.as_str(),binding.epoch.as_str(),remote_revision.as_str()],|r|Ok((r.get(0)?,r.get(1)?)),
        ).optional()?;
        let id = if let Some((id, saved)) = existing {
            if saved != bytes {
                return Err(Error::Invalid);
            }
            id
        } else {
            let local = current_bytes(vault, path.as_str())?;
            let expected = base.and_then(|base| hash(&base.file));
            let id = crate::identifier()?;
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            self.require_saved_binding(binding)?;
            tx.execute("INSERT INTO incoming_attachments(id,binding_id,file_id,epoch,revision,state_json,bytes,local_bytes,expected_hash,base_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![id,binding.id,file_id.as_str(),binding.epoch.as_str(),remote_revision.as_str(),serde_json::to_string(state).map_err(|_|Error::Invalid)?,bytes,local,expected,base.map(serde_json::to_string).transpose().map_err(|_|Error::Invalid)?])?;
            tx.commit()?;
            id
        };
        let (stored, expected): (String, Option<String>) = self.db.query_row(
            "SELECT state_json,expected_hash FROM incoming_attachments WHERE id=?1",
            [&id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let stored: FileState = serde_json::from_str(&stored).map_err(|_| Error::Invalid)?;
        if stored != *state {
            return Err(Error::Invalid);
        }
        let local = current_bytes(vault, path.as_str())?;
        let local_hash = local.as_deref().map(revision);
        let same = local_hash.as_deref() == Some(sha256.as_str());
        let pending: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM saved_attachments a JOIN local_saves s ON s.id=a.save_id LEFT JOIN queue q ON q.binding_id=s.binding_id AND q.operation_id=s.operation_id WHERE s.binding_id=?1 AND a.file_id=?2 AND s.state!='confirmed' AND (q.state IS NULL OR q.state!='confirmed'))",params![binding.id,file_id.as_str()],|r|r.get(0))?;
        if !same && (local_hash.as_deref() != expected.as_deref() || pending) {
            return Err(Error::Remote("Вложение изменено локально или его путь занят. Обе версии сохранены; освободите путь или сохраните нужную копию перед повторным обменом.".into()));
        }
        if !same {
            if let Some((parent, _)) = path.as_str().rsplit_once('/') {
                let mut prefix = String::new();
                for part in parent.split('/') {
                    if !prefix.is_empty() {
                        prefix.push('/');
                    }
                    prefix.push_str(part);
                    if !vault.resolve(&prefix, false)?.is_dir() {
                        vault.create_directory_durable(&prefix)?;
                    }
                }
            }
            vault.write_bytes_checked(path.as_str(), bytes, expected.as_deref())?;
        }
        if revision(&vault.read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES))?) != sha256.as_str()
        {
            return Err(Error::Invalid);
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        // One file cannot acknowledge unread events for other notes.
        let unread = Cursor {
            epoch: binding.epoch.clone(),
            sequence: scalar("0")?,
        };
        crate::records::acknowledge(&tx, binding, std::slice::from_ref(state), &unread)?;
        tx.execute(
            "UPDATE incoming_attachments SET applied=1 WHERE id=?1",
            [id],
        )?;
        // The committed incoming intent now owns a verified recovery copy.
        tx.execute("DELETE FROM received_attachment_contents WHERE binding_id=?1 AND epoch=?2 AND file_id=?3 AND revision=?4",params![binding.id,binding.epoch.as_str(),file_id.as_str(),remote_revision.as_str()])?;
        tx.commit()?;
        Ok(())
    }
}
