//! Attachment bytes become immutable before a queued operation can be sent.
mod dependencies;
mod downloads;
mod incoming;
use crate::{records::Base, Binding, Error, Result, Store};
use aether_core::{attachments, files::revision, markdown, vault::Vault};
use aether_protocol::*;
use rusqlite::{params, OptionalExtension};
use std::{collections::BTreeSet, path::Path};

struct Captured {
    path: String,
    file_id: FileId,
    upload_id: UploadId,
    hash: Sha256,
    bytes: Vec<u8>,
    base: Option<Base>,
}
pub struct Upload {
    pub id: UploadId,
    pub hash: Sha256,
    pub bytes: Vec<u8>,
}
fn scalar<T: TryFrom<String>>(value: impl Into<String>) -> Result<T> {
    T::try_from(value.into()).map_err(|_| Error::Invalid)
}
fn file_path(file: &FileState) -> &str {
    match file {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
fn hash(file: &FileState) -> Option<&str> {
    match file {
        FileState::Live { sha256, .. } => Some(sha256.as_str()),
        _ => None,
    }
}
pub(crate) fn attachment(target: &str) -> bool {
    let path =
        aether_core::navigation::decode(target.split('#').next().unwrap_or(target)).to_lowercase();
    !target.contains(':')
        && [
            "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "pdf", "mp3", "wav", "ogg", "m4a",
            "flac", "3gp", "mp4", "webm", "mov", "mkv", "ogv", "txt", "csv", "docx", "xlsx",
            "pptx", "zip",
        ]
        .iter()
        .any(|extension| path.ends_with(&format!(".{extension}")))
}

fn persist_capture(db: &rusqlite::Connection, save: &str, captured: Vec<Captured>) -> Result<()> {
    db.execute("INSERT INTO attachment_captures VALUES(?1)", [save])?;
    for entry in captured {
        let base = entry
            .base
            .map(|base| serde_json::to_string(&base).map_err(|_| Error::Invalid))
            .transpose()?;
        db.execute(
            "INSERT INTO saved_attachments VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                save,
                entry.path,
                entry.file_id.as_str(),
                entry.upload_id.as_str(),
                entry.hash.as_str(),
                entry.bytes,
                base
            ],
        )?;
    }
    Ok(())
}

impl Store {
    fn require_attachment_choice(&self, binding: &Binding, file: &FileId) -> Result<()> {
        let unresolved: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='conflict' AND resolved=0)",params![binding.id,file.as_str()],|r|r.get(0))?;
        if unresolved || crate::reconcile::mapping_held(&self.db, binding, file)? {
            return Err(Error::Remote("У вложения есть неразрешённая серверная версия. Сохраните локальный вариант отдельным файлом или восстановите серверный перед обменом.".into()));
        }
        Ok(())
    }
    fn attachment_snapshots(
        &self,
        binding: &Binding,
        source: &str,
        text: &[u8],
    ) -> Result<Vec<Captured>> {
        let vault = Vault::open(Path::new(&binding.local_path))?;
        let text = std::str::from_utf8(text).map_err(|_| Error::Invalid)?;
        let bases = self.bases(binding)?;
        let mut found = BTreeSet::new();
        let mut captured = Vec::new();
        let mut total = 0;
        for link in markdown::parse(text).links {
            if !attachment(&link.target) {
                continue;
            }
            let path = attachments::resolve(&vault, source, &link.target, true)?;
            if !found.insert(path.to_lowercase()) {
                continue;
            }
            let matches: Vec<_> = bases
                .iter()
                .filter(|base| file_path(&base.file).eq_ignore_ascii_case(&path))
                .collect();
            let base = match matches.as_slice() {
                [] => None,
                [base] => Some((*base).clone()),
                _ => return Err(Error::Binding),
            };
            let bytes = vault.read_bytes(&path, u64::from(MAX_FILE_BYTES))?;
            let digest = revision(&bytes);
            if base
                .as_ref()
                .is_some_and(|base| hash(&base.file) == Some(&digest))
            {
                continue;
            }
            if let Some(base) = &base {
                self.require_attachment_choice(binding, base.file.file_id())?;
            }
            // These are attachment transfers, not general note/canvas creation.
            aether_core::attachment_import::validate_attachment(
                path.rsplit('/').next().ok_or(Error::Invalid)?,
                &bytes,
            )?;
            total += bytes.len();
            if total > 512 * 1024 * 1024 || captured.len() >= 16384 {
                return Err(Error::Invalid);
            }
            let file_id = if let Some(base) = &base {
                base.file.file_id().clone()
            } else {
                let previous: Option<String> = self.db.query_row(
                    "SELECT a.file_id FROM saved_attachments a JOIN local_saves s ON s.id=a.save_id WHERE s.binding_id=?1 AND lower(a.path)=lower(?2) AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.save_id=s.id) ORDER BY s.rowid DESC LIMIT 1",
                    params![binding.id,path], |r|r.get(0),
                ).optional()?;
                match previous {
                    Some(id) => scalar(id)?,
                    None => scalar(format!("fil_{}", crate::identifier()?))?,
                }
            };
            captured.push(Captured {
                path: base
                    .as_ref()
                    .map_or(path, |base| file_path(&base.file).to_owned()),
                file_id,
                upload_id: scalar(format!("upl_{}", crate::identifier()?))?,
                hash: scalar(digest)?,
                bytes,
                base,
            });
        }
        Ok(captured)
    }

    /// An explicit exchange may publish a changed attachment even when note text is unchanged.
    /// This records already-saved bytes; it never writes the original Markdown file.
    pub fn prepare_attachment_exchange(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        path: &str,
    ) -> Result<()> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let pending: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_saves s WHERE binding_id=?1 AND path=?2 AND state IN ('prepared','saved','uncertain') AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.save_id=s.id) AND NOT EXISTS(SELECT 1 FROM queue q WHERE q.binding_id=s.binding_id AND q.operation_id=s.operation_id AND q.state='confirmed'))",
            params![binding.id,path], |r|r.get(0),
        )?;
        if pending {
            return Ok(());
        }
        let note = vault.read_note(path)?;
        let base = self.note_base(binding, path)?;
        let captured = self.attachment_snapshots(binding, path, note.content.as_bytes())?;
        if captured.is_empty() {
            return Ok(());
        }
        if vault.read_note(path)?.revision != note.revision {
            return Err(aether_core::Error::Conflict.into());
        }
        let id = crate::identifier()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        if hash(&base.file) == Some(note.revision.as_str()) {
            crate::notes::baseline::retain(&tx, binding, &base, note.content.as_bytes())?;
        }
        tx.execute("INSERT INTO local_saves(id,binding_id,file_id,path,before_hash,after_hash,bytes,state) VALUES(?1,?2,?3,?4,?5,?5,?6,'saved')",params![id,binding.id,base.file.file_id().as_str(),path,note.revision,note.content.as_bytes()])?;
        persist_capture(&tx, &id, captured)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn saved_attachment_changes(
        &self,
        binding: &Binding,
        save: &str,
        source: &str,
        text: &[u8],
    ) -> Result<Vec<Change>> {
        self.require(binding)?;
        let exists: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM attachment_captures WHERE save_id=?1)",
            [save],
            |r| r.get(0),
        )?;
        if !exists {
            let captured = self.attachment_snapshots(binding, source, text)?;
            let tx = rusqlite::Transaction::new_unchecked(
                &self.db,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            self.require_saved_binding(binding)?;
            persist_capture(&tx, save, captured)?;
            tx.commit()?;
        }
        let bases = self.bases(binding)?;
        let mut query = self.db.prepare("SELECT path,file_id,upload_id,sha256,length(bytes),base_json FROM saved_attachments WHERE save_id=?1 ORDER BY path")?;
        let rows = query.query_map([save], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, u32>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })?;
        let mut changes = Vec::new();
        for row in rows {
            let (path, id, upload, digest, length, original) = row?;
            let file_id: FileId = scalar(id)?;
            let base = bases.iter().find(|base| base.file.file_id() == &file_id);
            if base.is_some_and(|base| {
                file_path(&base.file) == path && hash(&base.file) == Some(&digest)
            }) {
                continue;
            }
            self.require_attachment_choice(binding, &file_id)?;
            if let Some(original) = original {
                let original: Base = serde_json::from_str(&original).map_err(|_| Error::Invalid)?;
                if base
                    .is_none_or(|base| base.file != original.file || base.epoch != original.epoch)
                {
                    return Err(Error::Binding);
                }
            }
            let content = Content::Upload {
                upload_id: scalar(upload)?,
                sha256: scalar(digest)?,
                byte_length: length,
            };
            let change = match base {
                None => Change::Create {
                    file_id,
                    path: scalar(path)?,
                    content,
                },
                Some(Base {
                    file:
                        FileState::Live {
                            path: current,
                            revision,
                            ..
                        },
                    ..
                }) if current.as_str() == path => Change::Update {
                    file_id,
                    expected_revision: revision.clone(),
                    content,
                },
                _ => return Err(Error::Binding),
            };
            changes.push(change);
        }
        if changes.len() >= 128 {
            return Err(Error::Remote("Слишком много изменённых вложений для одной группы обмена (максимум 127). Исходники сохранены.".into()));
        }
        Ok(changes)
    }

    /// Match the server's distinct old/new object budget before a request enters FIFO.
    pub(crate) fn validate_attachment_group_bytes(
        &self,
        binding: &Binding,
        changes: &[Change],
    ) -> Result<()> {
        let bases = self.bases(binding)?;
        let mut objects = std::collections::BTreeMap::new();
        for change in changes {
            if let Change::Update { file_id, .. } = change {
                let base = bases
                    .iter()
                    .find(|base| base.file.file_id() == file_id)
                    .ok_or(Error::Binding)?;
                if let FileState::Live {
                    sha256,
                    byte_length,
                    ..
                } = &base.file
                {
                    objects.insert(sha256.clone(), *byte_length);
                }
            }
            let content = match change {
                Change::Create { content, .. } | Change::Update { content, .. } => content,
                _ => return Err(Error::Invalid),
            };
            let (sha256, byte_length) = match content {
                Content::Inline {
                    sha256,
                    byte_length,
                    ..
                }
                | Content::Upload {
                    sha256,
                    byte_length,
                    ..
                } => (sha256, byte_length),
            };
            if objects
                .insert(sha256.clone(), *byte_length)
                .is_some_and(|old| old != *byte_length)
            {
                return Err(Error::Invalid);
            }
        }
        if objects.values().map(|bytes| u64::from(*bytes)).sum::<u64>() > 128 * 1024 * 1024 {
            return Err(Error::Remote("Группа обмена превышает 128 МиБ с учётом предыдущих версий. Исходники и сохранённые версии удержаны; уменьшите набор изменённых вложений перед повтором.".into()));
        }
        Ok(())
    }

    pub fn queued_uploads(
        &self,
        binding: &Binding,
        operation_id: &OperationId,
    ) -> Result<Vec<Upload>> {
        self.require(binding)?;
        let body: String = self.db.query_row(
            "SELECT body FROM queue WHERE binding_id=?1 AND operation_id=?2",
            params![binding.id, operation_id.as_str()],
            |r| r.get(0),
        )?;
        let operation = crate::records::operation(binding, &body)?;
        let save = operation_id
            .as_str()
            .strip_prefix("op_")
            .ok_or(Error::Invalid)?;
        let mut uploads = Vec::new();
        for change in operation.changes {
            let (file, content) = match change {
                Change::Create {
                    file_id, content, ..
                }
                | Change::Update {
                    file_id, content, ..
                } => (file_id, content),
                _ => continue,
            };
            if let Content::Upload {
                upload_id,
                sha256,
                byte_length,
            } = content
            {
                let captured:Option<Vec<u8>>=self.db.query_row("SELECT a.bytes FROM saved_attachments a JOIN local_saves s ON s.id=a.save_id WHERE s.binding_id=?1 AND a.file_id=?2 AND a.upload_id=?3",params![binding.id,file.as_str(),upload_id.as_str()],|r|r.get(0)).optional()?;
                let bytes = if let Some(bytes) = captured {
                    bytes
                } else if upload_id.as_str() == format!("upl_{save}") {
                    self.saved_upload_bytes(binding, operation_id)?
                        .ok_or(Error::Invalid)?
                } else {
                    return Err(Error::Invalid);
                };
                if bytes.len() != byte_length as usize || revision(&bytes) != sha256.as_str() {
                    return Err(Error::Invalid);
                }
                uploads.push(Upload {
                    id: upload_id,
                    hash: sha256,
                    bytes,
                });
            }
        }
        Ok(uploads)
    }
}
