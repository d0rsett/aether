//! One-note incoming exchange. Host callers serialize original writes under their vault guard.
pub(crate) mod baseline;
pub(crate) mod dependencies;
pub(crate) mod equality;
mod incoming;
mod merge;
mod resolution;
mod retained;
use crate::{records::Base, Binding, Error, Result, Store};
use aether_core::{files::revision, vault::Vault};
use aether_protocol::*;
pub use merge::MergeDraft;
pub use retained::{BaseIssue, NoteConflict, NoteVersions};
use rusqlite::{params, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};

fn json<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Invalid)
}
fn decode<T: DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|_| Error::Invalid)
}
fn file_revision(file: &FileState) -> u64 {
    match file {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => {
            revision.as_str().parse().unwrap_or(0)
        }
    }
}
fn content_hash(file: &FileState) -> Option<&str> {
    match file {
        FileState::Live { sha256, .. } => Some(sha256.as_str()),
        _ => None,
    }
}
fn current_bytes(vault: &Vault, path: &str) -> Result<Option<Vec<u8>>> {
    let target = vault.resolve(path, true)?;
    match std::fs::metadata(target) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
        Ok(_) => Ok(Some(vault.read_bytes(path, u64::from(MAX_FILE_BYTES))?)),
    }
}
fn verify(file: &FileState, bytes: Option<&[u8]>) -> Result<()> {
    match (file, bytes) {
        (
            FileState::Live {
                sha256,
                byte_length,
                ..
            },
            Some(bytes),
        ) if bytes.len() == *byte_length as usize
            && *byte_length <= MAX_FILE_BYTES
            && revision(bytes) == sha256.as_str() =>
        {
            Ok(())
        }
        (FileState::Deleted { .. }, None) => Ok(()),
        _ => Err(Error::Invalid),
    }
}
pub struct NoteEvent {
    pub file: Option<FileState>,
    pub bytes: Option<Vec<u8>>,
    pub cursor: Cursor,
    pub through: Cursor,
    pub has_more: bool,
}

impl Store {
    pub fn note_base(&self, binding: &Binding, path: &str) -> Result<Base> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT json FROM bases WHERE binding_id=?1 AND json_extract(json,'$.file.path')=?2 AND json_extract(json,'$.file.kind')='live' LIMIT 2")?;
        let matches = query
            .query_map(params![binding.id, path], |row| row.get::<_, String>(0))?
            .map(|row| decode::<Base>(&row?))
            .collect::<Result<Vec<_>>>()?;
        match matches.as_slice() {
            [base] if base.epoch == binding.epoch => Ok(base.clone()),
            _ => Err(Error::Binding),
        }
    }
    /// Positions are scoped per note. Advancing one never skips unprocessed files in
    /// the binding-wide journal; another note starts at its own retained position.
    pub fn note_position(&self, binding: &Binding, file: &FileId) -> Result<Cursor> {
        self.require(binding)?;
        let saved: Option<String> = self
            .db
            .query_row(
                "SELECT cursor_json FROM note_positions WHERE binding_id=?1 AND file_id=?2",
                params![binding.id, file.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        let cursor = match saved {
            Some(saved) => decode(&saved)?,
            None => self.binding_cursor(binding)?.unwrap_or(Cursor {
                epoch: binding.epoch.clone(),
                sequence: "0".to_owned().try_into().map_err(|_| Error::Invalid)?,
            }),
        };
        if cursor.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        Ok(cursor)
    }
    pub fn fetch_note_event(
        &self,
        binding: &Binding,
        file: &FileId,
        through: Option<Cursor>,
        remote: &impl crate::initial::Remote,
    ) -> Result<NoteEvent> {
        let after = self.note_position(binding, file)?;
        let page = remote.journal(&JournalRequest {
            vault_id: binding.vault_id.clone(),
            after: after.clone(),
            through: through.clone(),
            limit: 1,
        })?;
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalPage(page.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        if page.vault_id != binding.vault_id
            || page.after != after
            || page.groups.len() > 1
            || through.is_some_and(|through| through != page.through)
        {
            return Err(Error::Binding);
        }
        let state = page
            .groups
            .into_iter()
            .flat_map(|group| group.files)
            .find(|state| state.file_id() == file);
        let bytes = match &state {
            Some(FileState::Live { revision, .. }) => Some(remote.revision(file, revision)?),
            _ => None,
        };
        if let Some(state) = &state {
            verify(state, bytes.as_deref())?;
        }
        Ok(NoteEvent {
            file: state,
            bytes,
            cursor: page.next,
            through: page.through,
            has_more: page.has_more,
        })
    }
}

fn position(
    db: &rusqlite::Connection,
    binding: &Binding,
    file: &FileId,
    cursor: &Cursor,
) -> Result<()> {
    if cursor.epoch != binding.epoch {
        return Err(Error::Binding);
    }
    let previous: Option<String> = db
        .query_row(
            "SELECT cursor_json FROM note_positions WHERE binding_id=?1 AND file_id=?2",
            params![binding.id, file.as_str()],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(previous) = previous {
        let before: Cursor = decode(&previous)?;
        if before.epoch != cursor.epoch || before.sequence.number() > cursor.sequence.number() {
            return Err(Error::Invalid);
        }
    }
    db.execute("INSERT INTO note_positions VALUES(?1,?2,?3) ON CONFLICT(binding_id,file_id) DO UPDATE SET cursor_json=excluded.cursor_json",params![binding.id,file.as_str(),json(cursor)?])?;
    Ok(())
}
