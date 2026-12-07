//! Turn explicit saved snapshots into revision-checked, immutable requests in save order.
use crate::{records::Queued, Binding, Error, Result, Store};
use aether_protocol::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension};

impl Store {
    /// Resolve acknowledged predecessors before choosing the next server base. A receipt
    /// may survive a crash before its save record is finalized, so inspect it first.
    pub fn enqueue_next_save(&mut self, binding: &Binding) -> Result<Option<Queued>> {
        self.enqueue_saved_note(binding, None)
    }
    pub fn enqueue_next_note_save(
        &mut self,
        binding: &Binding,
        path: &str,
    ) -> Result<Option<Queued>> {
        self.enqueue_saved_note(binding, Some(path))
    }
    fn enqueue_saved_note(
        &mut self,
        binding: &Binding,
        path: Option<&str>,
    ) -> Result<Option<Queued>> {
        self.require(binding)?;
        loop {
            let row:Option<(String,String,String,Vec<u8>,String,String)>=self.db.query_row(
                "SELECT id,file_id,path,bytes,state,after_hash FROM local_saves s WHERE binding_id=?1 AND state IN ('saved','uncertain') AND (?2 IS NULL OR path=?2) AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.save_id=s.id) ORDER BY rowid LIMIT 1",
                params![binding.id,path],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)),
            ).optional()?;
            let Some((id, file, path, bytes, state, hash)) = row else {
                return Ok(None);
            };
            let file_id: FileId = file.try_into().map_err(|_| Error::Invalid)?;
            if crate::reconcile::mapping_held(&self.db, binding, &file_id)? {
                return Ok(None);
            }
            if state == "uncertain" {
                return Err(Error::Invalid);
            }
            if bytes.len() > MAX_FILE_BYTES as usize || aether_core::files::revision(&bytes) != hash
            {
                return Err(Error::Invalid);
            }
            let operation_id: OperationId =
                format!("op_{id}").try_into().map_err(|_| Error::Invalid)?;
            let existing: Option<(String, String)> = self
                .db
                .query_row(
                    "SELECT body,state FROM queue WHERE binding_id=?1 AND operation_id=?2",
                    params![binding.id, operation_id.as_str()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((body, state)) = existing {
                self.db.execute(
                    "UPDATE local_saves SET operation_id=?2 WHERE id=?1",
                    params![id, operation_id.as_str()],
                )?;
                if state == "confirmed" {
                    self.db.execute(
                        "UPDATE local_saves SET state='confirmed',operation_id=?2 WHERE id=?1",
                        params![id, operation_id.as_str()],
                    )?;
                    continue;
                }
                return Ok(Some(Queued { operation_id, body }));
            }
            // A later save must wait for the preceding operation's receipt; its server
            // revision cannot be inferred by incrementing a local filesystem hash.
            if !self.note_conflicts(binding, &path)?.is_empty() {
                return Ok(None);
            }
            let base = self
                .bases(binding)?
                .into_iter()
                .find(|base| base.file.file_id() == &file_id)
                .ok_or(Error::Binding)?;
            let FileState::Live {
                path: base_path,
                revision: expected_revision,
                ..
            } = base.file
            else {
                return Err(Error::Binding);
            };
            if base_path.as_str() != path {
                return Err(Error::Binding);
            }
            let sha256: Sha256 = aether_core::files::revision(&bytes)
                .try_into()
                .map_err(|_| Error::Invalid)?;
            let byte_length = u32::try_from(bytes.len()).map_err(|_| Error::Invalid)?;
            let content = if byte_length <= 512 * 1024 {
                Content::Inline {
                    base64: STANDARD.encode(&bytes),
                    sha256,
                    byte_length,
                }
            } else {
                Content::Upload {
                    upload_id: format!("upl_{id}").try_into().map_err(|_| Error::Invalid)?,
                    sha256,
                    byte_length,
                }
            };
            let mut changes = vec![Change::Update {
                file_id,
                expected_revision,
                content,
            }];
            changes.extend(self.saved_attachment_changes(binding, &id, &path, &bytes)?);
            self.validate_attachment_group_bytes(binding, &changes)?;
            let request = Envelope {
                protocol_version: PROTOCOL_VERSION,
                message: Message::Operation(Operation {
                    directories: Vec::new(),
                    vault_id: binding.vault_id.clone(),
                    device_id: binding.device_id.clone(),
                    epoch: binding.epoch.clone(),
                    operation_id: operation_id.clone(),
                    group_id: format!("grp_{id}").try_into().map_err(|_| Error::Invalid)?,
                    changes,
                }),
            };
            let body = encode_json(&request).map_err(|_| Error::Invalid)?;
            let candidate = crate::records::operation(binding, &body)?;
            if !crate::notes::dependencies::can_follow_conflicts(&self.db, binding, &candidate)? {
                return Ok(None);
            }
            self.enqueue(binding, &body)?;
            #[cfg(feature = "e2e")]
            crate::checkpoint::reach("operation_queued")?;
            // An interruption here is recovered by the deterministic operation lookup above.
            self.db.execute(
                "UPDATE local_saves SET operation_id=?2 WHERE id=?1",
                params![id, operation_id.as_str()],
            )?;
            return Ok(Some(Queued { operation_id, body }));
        }
    }

    pub fn saved_upload_bytes(
        &self,
        binding: &Binding,
        operation_id: &OperationId,
    ) -> Result<Option<Vec<u8>>> {
        self.require(binding)?;
        let id = operation_id
            .as_str()
            .strip_prefix("op_")
            .ok_or(Error::Invalid)?;
        Ok(self
            .db
            .query_row(
                "SELECT bytes FROM local_saves WHERE id=?1 AND binding_id=?2 AND state='saved'",
                params![id, binding.id],
                |r| r.get(0),
            )
            .optional()?)
    }
}
