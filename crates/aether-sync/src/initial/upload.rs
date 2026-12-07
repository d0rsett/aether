use super::*;

impl Store {
    pub fn prepare_initial_upload(
        &mut self,
        vault: &Vault,
        server: &str,
        name: &str,
    ) -> Result<String> {
        let previous:Option<String>=self.db.query_row("SELECT id FROM initial_transfers WHERE source_path=?1 AND folder_identity=?2 AND direction='upload' AND server=?3 AND name=?4 AND complete=0 ORDER BY rowid DESC LIMIT 1",params![vault.info().id,vault.directory_identity()?,server,name],|r|r.get(0)).optional()?;
        if let Some(id) = previous {
            return Ok(id);
        }
        let id = self.capture_initial(vault)?;
        self.db.execute(
            "UPDATE initial_transfers SET server=?2,name=?3 WHERE id=?1",
            params![id, server, name],
        )?;
        Ok(id)
    }
    pub fn initial_binding_intent(&self, id: &str) -> Result<Option<Binding>> {
        let value: Option<String> = self.db.query_row(
            "SELECT binding_json FROM initial_transfers WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        value.map(|s| decode(&s)).transpose()
    }
    pub fn save_initial_binding_intent(&self, id: &str, binding: &Binding) -> Result<()> {
        let count=self.db.execute("UPDATE initial_transfers SET binding_json=?2 WHERE id=?1 AND source_path=?3 AND folder_identity=?4 AND server=?5 AND direction='upload' AND complete=0",params![id,json(binding)?,binding.local_path,binding.folder_identity,binding.server])?;
        if count != 1 {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub fn bind_initial_upload(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        crate::store::insert_binding(&tx, vault, binding)?;
        let count=tx.execute("UPDATE initial_transfers SET binding_id=?2 WHERE id=?1 AND source_path=?3 AND folder_identity=?4 AND direction='upload' AND complete=0",params![id,binding.id,binding.local_path,binding.folder_identity])?;
        if count != 1 {
            return Err(Error::Binding);
        }
        tx.commit()?;
        Ok(())
    }
    pub fn link_initial_upload(&self, id: &str, binding: &Binding) -> Result<()> {
        self.transfer_binding(id, binding, "upload")
    }
    pub fn pending_initial_upload(&self, binding: &Binding) -> Result<Option<String>> {
        self.require(binding)?;
        Ok(self.db.query_row("SELECT id FROM initial_transfers WHERE binding_id=?1 AND direction='upload' AND complete=0 ORDER BY rowid DESC LIMIT 1",[&binding.id],|r|r.get(0)).optional()?)
    }
    fn send_initial_group(
        &mut self,
        id: &str,
        binding: &Binding,
        changes: Vec<Change>,
        directories: Vec<DirectoryChange>,
        remote: &impl Remote,
    ) -> Result<()> {
        if changes.is_empty() && directories.is_empty() {
            return Ok(());
        }
        remote.check()?;
        let token = match changes.first() {
            Some(change) => change
                .file_id()
                .as_str()
                .trim_start_matches("fil_")
                .to_owned(),
            None => revision(format!("{id}:directory:{}", directories[0].path.as_str()).as_bytes())
                [..32]
                .to_owned(),
        };
        let op = Operation {
            directories,
            vault_id: binding.vault_id.clone(),
            device_id: binding.device_id.clone(),
            epoch: binding.epoch.clone(),
            operation_id: scalar(format!("op_{token}"))?,
            group_id: scalar(format!("grp_{token}"))?,
            changes,
        };
        let body = encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::Operation(op.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        self.enqueue(binding, &body)?;
        let cached:Option<String>=self.db.query_row("SELECT receipt FROM queue WHERE binding_id=?1 AND operation_id=?2 AND state='confirmed'",params![binding.id,op.operation_id.as_str()],|r|r.get(0)).optional()?.flatten();
        if let Some(cached) = cached {
            let Message::OperationResult(result) =
                decode_json(&cached).map_err(|_| Error::Invalid)?.message
            else {
                return Err(Error::Invalid);
            };
            return self.receipt_with_initial(binding, &result, Some(id));
        }
        let queued = self.claim(binding)?.ok_or_else(|| Error::Remote("Очередь ожидает повтора или решения ошибки. Проверьте состояние очереди в настройках подключения.".into()))?;
        if queued.operation_id != op.operation_id {
            return Err(Error::Invalid);
        }
        let sending = (|| {
            for change in &op.changes {
                if let Change::Create {
                    file_id,
                    content:
                        Content::Upload {
                            upload_id,
                            sha256,
                            byte_length,
                        },
                    ..
                } = change
                {
                    let bytes = self.initial_bytes(id, file_id)?.ok_or(Error::Invalid)?;
                    if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                        return Err(Error::Invalid);
                    }
                    remote.blob(upload_id, sha256, &bytes)?;
                }
            }
            remote.operation(&queued.body)
        })();
        let result = match sending {
            Ok(result) => result,
            Err(error) => {
                self.record_transport_failure(binding, &queued.operation_id, &error)?;
                return Err(error);
            }
        };
        if let Err(error) = self.receipt_with_initial(binding, &result, Some(id)) {
            // A malformed or unpersisted receipt cannot leave an unretryable in-process send.
            let _ = self.unknown(binding, &queued.operation_id);
            return Err(error);
        }
        if !matches!(result.outcome, OperationOutcome::Committed { .. }) {
            return Err(Error::Remote("Сервер отклонил начальную передачу. Существующие файлы сохранены; проверьте состояние серверного хранилища.".into()));
        }
        Ok(())
    }
    pub fn upload_initial(
        &mut self,
        id: &str,
        binding: &Binding,
        remote: &impl Remote,
    ) -> Result<u32> {
        self.transfer_binding(id, binding, "upload")?;
        let directories = self.initial_directory_states(id)?;
        let mut directories = directories
            .into_iter()
            .filter(|s| !s.deleted)
            .collect::<Vec<_>>();
        directories.sort_by_key(|s| s.path.as_str().len());
        for chunk in directories.chunks(MAX_GROUP_CHANGES) {
            self.send_initial_group(
                id,
                binding,
                Vec::new(),
                chunk
                    .iter()
                    .map(|s| DirectoryChange {
                        path: s.path.clone(),
                        expected_revision: None,
                        deleted: false,
                    })
                    .collect(),
                remote,
            )?;
        }
        let states = self.initial_states(id)?;
        let mut batch = Vec::new();
        let mut size = 0usize;
        for state in &states {
            let (path, hash, length) = fields(state)?;
            if length > 512 * 1024 {
                self.send_initial_group(
                    id,
                    binding,
                    std::mem::take(&mut batch),
                    Vec::new(),
                    remote,
                )?;
                size = 0;
                let content = Content::Upload {
                    upload_id: scalar(state.file_id().as_str().replacen("fil_", "upl_", 1))?,
                    sha256: hash.clone(),
                    byte_length: length,
                };
                self.send_initial_group(
                    id,
                    binding,
                    vec![Change::Create {
                        file_id: state.file_id().clone(),
                        path: path.clone(),
                        content,
                    }],
                    Vec::new(),
                    remote,
                )?;
                continue;
            }
            if size + length as usize > 512 * 1024 || batch.len() == MAX_GROUP_CHANGES {
                self.send_initial_group(
                    id,
                    binding,
                    std::mem::take(&mut batch),
                    Vec::new(),
                    remote,
                )?;
                size = 0;
            }
            let bytes = self
                .initial_bytes(id, state.file_id())?
                .ok_or(Error::Invalid)?;
            verified(state, &bytes)?;
            size += bytes.len();
            batch.push(Change::Create {
                file_id: state.file_id().clone(),
                path: path.clone(),
                content: Content::Inline {
                    base64: STANDARD.encode(bytes),
                    sha256: hash.clone(),
                    byte_length: length,
                },
            });
        }
        self.send_initial_group(id, binding, batch, Vec::new(), remote)?;
        let zero = Cursor {
            epoch: binding.epoch.clone(),
            sequence: scalar("0")?,
        };
        let tx = self.db.transaction()?;
        crate::records::acknowledge(&tx, binding, &[], &zero)?;
        tx.execute(
            "INSERT OR IGNORE INTO namespace_cursors SELECT ?1,?2,'0' WHERE EXISTS(SELECT 1 FROM initial_transfers WHERE id=?3 AND namespace_version=2)",
            params![binding.id, binding.epoch.as_str(),id],
        )?;
        tx.execute("UPDATE initial_transfers SET complete=1,cursor_json=coalesce(cursor_json,?2) WHERE id=?1",params![id,json(&zero)?])?;
        tx.commit()?;
        Ok(states.len() as u32)
    }
}
