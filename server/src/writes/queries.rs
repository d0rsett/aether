use super::planning::load_state;
use super::*;

impl Store {
    /// Lightweight reauthorization for each bounded outgoing media chunk.
    pub(crate) fn authorize_stream(&self, actor: &Actor, vault: &VaultId) -> Result<()> {
        authorize(&*self.connection()?, actor, vault)
    }

    pub(super) fn read_gate(
        &self,
        actor: &Actor,
        vault: &VaultId,
    ) -> Result<std::sync::MutexGuard<'_, ()>> {
        let gate = self.gate.lock().map_err(|_| Error::Task)?;
        authorize(&*self.connection()?, actor, vault)?;
        self.recover_locked(&mut |_| Ok(()))?;
        if self.check_integrity_locked(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        Ok(gate)
    }

    pub fn read_file(&self, actor: &Actor, vault: &VaultId, file: &FileId) -> Result<StoredFile> {
        self.read_file_limited(actor, vault, file, u64::from(MAX_FILE_BYTES))
    }

    pub(super) fn read_file_limited(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
        limit: u64,
    ) -> Result<StoredFile> {
        let _gate = self.read_gate(actor, vault)?;
        let state = load_state(&*self.connection()?, vault, file)?
            .ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
        let Some(hash) = state_hash(&state) else {
            return protocol(ProtocolError::NotFound {});
        };
        if matches!(&state, FileState::Live {byte_length,..} if u64::from(*byte_length)>limit) {
            return protocol(ProtocolError::LimitExceeded {
                limit: LimitKind::FileBytes,
            });
        }
        let bytes = self.vault(vault)?.read_bytes(state_path(&state), limit)?;
        if revision(&bytes) != hash {
            return Err(Error::IntegrityBlocked);
        }
        Ok(StoredFile { state, bytes })
    }

    pub fn read_revision(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
        rev: &Revision,
    ) -> Result<Vec<u8>> {
        let _gate = self.read_gate(actor, vault)?;
        let key: Option<Option<String>> = self.connection()?.query_row(
            "SELECT history_key FROM file_revisions WHERE vault_id=?1 AND file_id=?2 AND revision=?3 AND deleted=0", params![vault.as_str(),file.as_str(),rev.as_str()],|r|r.get(0)).optional()?;
        let hash = key
            .flatten()
            .ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
        // Validate even database-derived paths before accessing immutable history.
        let hash: Sha256 = scalar(hash)?;
        let bytes = self
            .history()?
            .read_bytes(hash.as_str(), u64::from(MAX_FILE_BYTES))?;
        if revision(&bytes) != hash.as_str() {
            return Err(Error::IntegrityBlocked);
        }
        Ok(bytes)
    }

    pub fn journal(&self, actor: &Actor, request: &JournalRequest) -> Result<JournalPage> {
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalRequest(request.clone()),
        })
        .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?;
        let _gate = self.read_gate(actor, &request.vault_id)?;
        let db = self.connection()?;
        let (epoch, seq): (String, i64) = db.query_row(
            "SELECT epoch,journal_sequence FROM vaults WHERE id=?1",
            [request.vault_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let epoch: Epoch = scalar(epoch)?;
        if request.after.epoch != epoch {
            return protocol(ProtocolError::EpochMismatch {
                current_epoch: epoch,
            });
        }
        let through = request.through.clone().unwrap_or(Cursor {
            epoch,
            sequence: scalar(seq.to_string())?,
        });
        if through.sequence.number() > seq as u64
            || request.after.sequence.number() > through.sequence.number()
        {
            return invalid();
        }
        // A pruned journal is not a malformed page. Its first retained event
        // establishes the oldest cursor from which contiguous replay is possible.
        let floor:i64=db.query_row("SELECT coalesce(min(sequence)-1,?3) FROM journal_events WHERE vault_id=?1 AND epoch=?2",params![request.vault_id.as_str(),through.epoch.as_str(),seq],|row|row.get(0))?;
        if floor < 0 {
            return Err(Error::Schema);
        }
        if request.after.sequence.number() < floor as u64 {
            return protocol(ProtocolError::CursorExpired {
                minimum_cursor: Cursor {
                    epoch: through.epoch.clone(),
                    sequence: scalar(floor.to_string())?,
                },
            });
        }
        let mut statement = db.prepare("SELECT event_json FROM journal_events WHERE vault_id=?1 AND epoch=?2 AND sequence>?3 AND sequence<=?4 ORDER BY sequence LIMIT ?5")?;
        let rows = statement.query_map(
            params![
                request.vault_id.as_str(),
                through.epoch.as_str(),
                request.after.sequence.as_str(),
                through.sequence.as_str(),
                request.limit
            ],
            |r| r.get::<_, String>(0),
        )?;
        let mut groups = Vec::<CommittedGroup>::new();
        // Reserve ample space for the fixed envelope, identifiers, and cursors.
        // Read rows incrementally; page-size limits alone do not bound wire bytes.
        let mut bytes = 4096;
        for row in rows {
            let json = row?;
            if bytes + json.len() + 1 > MAX_JSON_BYTES {
                break;
            }
            bytes += json.len() + 1;
            let group: CommittedGroup = serde_json::from_str(&json)?;
            let expected = request.after.sequence.number() + groups.len() as u64 + 1;
            if group.cursor.sequence.number() != expected {
                return protocol(ProtocolError::CursorExpired {
                    minimum_cursor: Cursor {
                        epoch: through.epoch.clone(),
                        sequence: scalar(seq.to_string())?,
                    },
                });
            }
            groups.push(group);
        }
        if groups.is_empty() && request.after.sequence.number() < through.sequence.number() {
            return protocol(ProtocolError::CursorExpired {
                minimum_cursor: Cursor {
                    epoch: through.epoch.clone(),
                    sequence: scalar(seq.to_string())?,
                },
            });
        }
        let next = groups
            .last()
            .map(|g| g.cursor.clone())
            .unwrap_or_else(|| request.after.clone());
        let page = JournalPage {
            vault_id: request.vault_id.clone(),
            after: request.after.clone(),
            has_more: next.sequence.number() < through.sequence.number(),
            through,
            next,
            groups,
        };
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalPage(page.clone()),
        })
        .map_err(|_| Error::Schema)?;
        Ok(page)
    }
}
