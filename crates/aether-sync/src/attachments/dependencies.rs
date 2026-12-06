//! Catalog identities and retained prerequisites, independent of a note's cursor.
use super::*;
use std::collections::BTreeMap;

fn number(state: &FileState) -> Result<u64> {
    match state {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => {
            revision.as_str().parse().map_err(|_| Error::Invalid)
        }
    }
}
fn remember(catalog: &mut BTreeMap<FileId, FileState>, state: FileState) -> Result<()> {
    if let Some(previous) = catalog.get(state.file_id()) {
        if number(previous)? == number(&state)? && *previous != state {
            return Err(Error::Invalid);
        }
        if number(previous)? >= number(&state)? {
            return Ok(());
        }
    }
    catalog.insert(state.file_id().clone(), state);
    Ok(())
}
impl Store {
    pub(crate) fn observe_attachment_states(
        &self,
        binding: &Binding,
        states: &[FileState],
    ) -> Result<()> {
        self.require_saved_binding(binding)?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        for state in states {
            if !matches!(state,FileState::Live {path,..} if attachment(path.as_str())) {
                continue;
            }
            let previous:Option<String>=tx.query_row("SELECT state_json FROM observed_attachments WHERE binding_id=?1 AND file_id=?2 AND epoch=?3",params![binding.id,state.file_id().as_str(),binding.epoch.as_str()],|r|r.get(0)).optional()?;
            if let Some(previous) = previous {
                let previous: FileState =
                    serde_json::from_str(&previous).map_err(|_| Error::Invalid)?;
                if number(&previous)? == number(state)? && previous != *state {
                    return Err(Error::Invalid);
                }
                if number(&previous)? >= number(state)? {
                    continue;
                }
            } else {
                let count: i64 = tx.query_row(
                    "SELECT count(*) FROM observed_attachments WHERE binding_id=?1 AND epoch=?2",
                    params![binding.id, binding.epoch.as_str()],
                    |r| r.get(0),
                )?;
                if count >= 16384 {
                    return Err(Error::Invalid);
                }
            }
            tx.execute("INSERT INTO observed_attachments VALUES(?1,?2,?3,?4) ON CONFLICT(binding_id,file_id,epoch) DO UPDATE SET state_json=excluded.state_json",params![binding.id,state.file_id().as_str(),binding.epoch.as_str(),serde_json::to_string(state).map_err(|_|Error::Invalid)?])?;
        }
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn attachment_dependencies(
        &self,
        binding: &Binding,
        source: &str,
        text: &[u8],
        allow_missing: bool,
    ) -> Result<Vec<FileState>> {
        self.require_saved_binding(binding)?;
        let text = std::str::from_utf8(text).map_err(|_| Error::Invalid)?;
        let mut catalog = BTreeMap::new();
        for base in self.bases(binding)? {
            if base.epoch == binding.epoch
                && matches!(&base.file,FileState::Live {path,..} if attachment(path.as_str()))
            {
                remember(&mut catalog, base.file)?;
            }
        }
        let mut query = self.db.prepare(
            "SELECT state_json FROM observed_attachments WHERE binding_id=?1 AND epoch=?2",
        )?;
        let rows = query.query_map(params![binding.id, binding.epoch.as_str()], |r| {
            r.get::<_, String>(0)
        })?;
        for row in rows {
            remember(
                &mut catalog,
                serde_json::from_str(&row?).map_err(|_| Error::Invalid)?,
            )?;
        }
        let paths: Vec<_> = catalog.values().map(file_path).collect();
        let mut ids = BTreeSet::new();
        let mut dependencies = Vec::new();
        for link in markdown::parse(text).links {
            if !attachment(&link.target) {
                continue;
            }
            let path = match attachments::resolve_known(source, &link.target, &paths) {
                Ok(path) => path,
                Err(_) if allow_missing => continue,
                Err(error) => return Err(error.into()),
            };
            let state = catalog
                .values()
                .find(|state| file_path(state) == path)
                .ok_or(Error::Invalid)?;
            if ids.insert(state.file_id().clone()) {
                dependencies.push(state.clone());
            }
        }
        Ok(dependencies)
    }
    pub(crate) fn attachment_ready(
        &self,
        vault: &Vault,
        binding: &Binding,
        expected: &FileState,
    ) -> Result<bool> {
        let saved: Option<String> = self
            .db
            .query_row(
                "SELECT json FROM bases WHERE binding_id=?1 AND file_id=?2",
                params![binding.id, expected.file_id().as_str()],
                |r| r.get(0),
            )
            .optional()?;
        let Some(saved) = saved else {
            return Ok(false);
        };
        let actual: Base = serde_json::from_str(&saved).map_err(|_| Error::Invalid)?;
        if actual.epoch != binding.epoch
            || file_path(&actual.file) != file_path(expected)
            || number(&actual.file)? < number(expected)?
        {
            return Ok(false);
        }
        let FileState::Live {
            path,
            sha256,
            byte_length,
            ..
        } = &actual.file
        else {
            return Ok(false);
        };
        let Ok(bytes) = vault.read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES)) else {
            return Ok(false);
        };
        Ok(bytes.len() == *byte_length as usize && revision(&bytes) == sha256.as_str())
    }
    pub(crate) fn verify_attachment_dependencies(
        &self,
        vault: &Vault,
        binding: &Binding,
        dependencies: &[FileState],
    ) -> Result<()> {
        let bases = self.bases(binding)?;
        for expected in dependencies {
            let actual = bases
                .iter()
                .find(|base| {
                    base.epoch == binding.epoch && base.file.file_id() == expected.file_id()
                })
                .ok_or(Error::Binding)?;
            if file_path(&actual.file) != file_path(expected)
                || number(&actual.file)? < number(expected)?
            {
                return Err(Error::Binding);
            }
            let FileState::Live {
                path,
                sha256,
                byte_length,
                ..
            } = &actual.file
            else {
                return Err(Error::Binding);
            };
            let bytes = vault.read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES))?;
            if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                return Err(Error::Remote("Вложение отсутствует или изменено локально. Заметка не заменена; восстановите нужный файл перед повторным обменом.".into()));
            }
        }
        Ok(())
    }
    pub(crate) fn capture_note_dependencies(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        source: &str,
        bytes: &[u8],
    ) -> Result<()> {
        let captured: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM attachment_dependency_captures WHERE note_id=?1)",
            [id],
            |r| r.get(0),
        )?;
        if !captured {
            let dependencies = self.attachment_dependencies(binding, source, bytes, false)?;
            self.verify_attachment_dependencies(vault, binding, &dependencies)?;
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            self.require_saved_binding(binding)?;
            tx.execute(
                "INSERT INTO attachment_dependency_captures VALUES(?1)",
                [id],
            )?;
            for state in dependencies {
                tx.execute(
                    "INSERT INTO note_attachment_dependencies VALUES(?1,?2,?3)",
                    params![
                        id,
                        state.file_id().as_str(),
                        serde_json::to_string(&state).map_err(|_| Error::Invalid)?
                    ],
                )?;
            }
            tx.commit()?;
        }
        let mut query = self
            .db
            .prepare("SELECT state_json FROM note_attachment_dependencies WHERE note_id=?1")?;
        let dependencies = query
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|row| serde_json::from_str(&row?).map_err(|_| Error::Invalid))
            .collect::<Result<Vec<FileState>>>()?;
        self.verify_attachment_dependencies(vault, binding, &dependencies)
    }
}
