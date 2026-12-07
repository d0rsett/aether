use super::*;

impl Store {
    /// Called before a confirmed local operation. Only the supplied rename map
    /// preserves file IDs; matching bytes or display names never imply a rename.
    pub fn prepare_namespace_change(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        prepared: Prepared,
        rename: Option<(&str, &str)>,
    ) -> Result<String> {
        let mappings = rename
            .into_iter()
            .map(|(from, to)| (from.to_owned(), to.to_owned()))
            .collect::<Vec<_>>();
        self.prepare_mapped_namespace_change(vault, binding, prepared, &mappings)
    }
    pub fn prepare_mapped_namespace_change(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        prepared: Prepared,
        renames: &[(String, String)],
    ) -> Result<String> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        if self.pending_initial_upload(binding)?.is_some() {
            return Err(Error::Remote(
                "Сначала завершите начальную передачу хранилища.".into(),
            ));
        }
        let initialized: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM namespace_cursors WHERE binding_id=?1 AND epoch=?2)",
            params![binding.id, binding.epoch.as_str()],
            |r| r.get(0),
        )?;
        if !initialized {
            return Err(Error::Remote(
                "После обновления сначала выполните обмен файлами и папками с сервером.".into(),
            ));
        }
        let blocked:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND phase IN ('prepared','conflict','applying','rolling_back')) OR EXISTS(SELECT 1 FROM queue q WHERE q.binding_id=?1 AND q.state!='confirmed' AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM namespace_jobs j WHERE j.binding_id=q.binding_id AND j.phase='ready' AND json_extract(j.operation_json,'$.operationId')=q.operation_id))",params![binding.id,binding.epoch.as_str()],|r|r.get(0))?;
        if blocked {
            return Err(Error::Remote(
                "Сначала завершите ожидающий обмен или восстановление файловой группы.".into(),
            ));
        }
        prepared.group.check(vault)?;
        let (bases, projected_directories) = self.projected_namespace_bases(binding)?;
        let known: BTreeMap<_, _> = bases
            .iter()
            .filter(|b| matches!(b.file, FileState::Live { .. }))
            .map(|b| (path(&b.file).to_owned(), b))
            .collect();
        let directories: BTreeMap<_, _> = projected_directories
            .iter()
            .map(|s| (s.path.as_str().to_owned(), s))
            .collect();
        let mut changes = Vec::new();
        let mut dirs = Vec::new();
        let touched = prepared.group.changed_paths();
        let mut targets = std::collections::BTreeSet::new();
        for old in touched
            .iter()
            .filter(|p| matches!(prepared.group.before.get(*p), Some(Stamp::File { .. })))
        {
            let base = known.get(old).ok_or(Error::Binding)?;
            if stamp(&base.file).as_ref() != prepared.group.before.get(old)
                || base.epoch != binding.epoch
            {
                return Err(Error::Core(aether_core::Error::Conflict));
            }
            let target = renames
                .iter()
                .find_map(|(from, to)| {
                    if old == from {
                        Some(to.to_owned())
                    } else {
                        old.strip_prefix(&format!("{from}/"))
                            .map(|suffix| format!("{to}/{suffix}"))
                    }
                })
                .unwrap_or_else(|| old.clone());
            let file_id = base.file.file_id().clone();
            let expected_revision = rev(&base.file).clone();
            match prepared.group.after.get(&target) {
                Some(Stamp::File { sha256, bytes }) => {
                    targets.insert(target.clone());
                    let body = prepared.objects.get(sha256).ok_or(Error::Invalid)?;
                    let content = Content::Upload {
                        upload_id: scalar(format!("upl_{}", crate::identifier()?))?,
                        sha256: scalar(sha256)?,
                        byte_length: u32::try_from(*bytes).map_err(|_| Error::Invalid)?,
                    };
                    if body.len() as u64 != *bytes {
                        return Err(Error::Invalid);
                    }
                    if target != *old {
                        changes.push(Change::Rename {
                            file_id,
                            expected_revision,
                            path: scalar(target)?,
                            content: (stamp(&base.file).as_ref() != prepared.group.after.get(old))
                                .then_some(content),
                        });
                    } else {
                        changes.push(Change::Update {
                            file_id,
                            expected_revision,
                            content,
                        });
                    }
                }
                _ => changes.push(Change::Delete {
                    file_id,
                    expected_revision,
                }),
            }
        }
        for target in touched.iter().filter(|p| {
            matches!(prepared.group.after.get(*p), Some(Stamp::File { .. }))
                && !targets.contains(*p)
        }) {
            let Some(Stamp::File { sha256, bytes }) = prepared.group.after.get(target) else {
                return Err(Error::Invalid);
            };
            changes.push(Change::Create {
                file_id: scalar(format!("fil_{}", crate::identifier()?))?,
                path: scalar(target)?,
                content: Content::Upload {
                    upload_id: scalar(format!("upl_{}", crate::identifier()?))?,
                    sha256: scalar(sha256)?,
                    byte_length: u32::try_from(*bytes).map_err(|_| Error::Invalid)?,
                },
            });
        }
        for target in touched.iter().filter(|p| {
            prepared.group.before.get(*p) == Some(&Stamp::Directory)
                || prepared.group.after.get(*p) == Some(&Stamp::Directory)
        }) {
            dirs.push(DirectoryChange {
                path: scalar(target)?,
                expected_revision: directories.get(target).map(|s| s.revision.clone()),
                deleted: prepared.group.after.get(target) != Some(&Stamp::Directory),
            });
        }
        let id = crate::identifier()?;
        let op = Operation {
            directories: dirs,
            vault_id: binding.vault_id.clone(),
            device_id: binding.device_id.clone(),
            operation_id: scalar(format!("op_{id}"))?,
            group_id: scalar(format!("grp_{id}"))?,
            epoch: binding.epoch.clone(),
            changes,
        };
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::Operation(op.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        self.retain_namespace(
            binding,
            prepared,
            NewJob {
                id: &id,
                direction: "local",
                phase: "prepared",
                operation: Some(&op),
                remote: None,
                cursor: None,
                bases: &bases,
                directories: &projected_directories,
                snapshot_run: None,
            },
        )?;
        Ok(id)
    }

    fn projected_namespace_bases(
        &self,
        binding: &Binding,
    ) -> Result<(Vec<crate::records::Base>, Vec<DirectoryState>)> {
        let mut files: BTreeMap<_, _> = self
            .bases(binding)?
            .into_iter()
            .map(|b| (b.file.file_id().clone(), b))
            .collect();
        let mut directories: BTreeMap<_, _> = self
            .directory_bases(binding)?
            .into_iter()
            .map(|s| (s.path.as_str().to_owned(), s))
            .collect();
        let rows=self.db.prepare("SELECT operation_json FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND direction='local' AND phase='ready' ORDER BY rowid")?.query_map(params![binding.id,binding.epoch.as_str()],|r|r.get::<_,String>(0))?.collect::<std::result::Result<Vec<_>,_>>()?;
        for row in rows {
            let op: Operation = decode(&row)?;
            for change in op.changes {
                let old = files.get(change.file_id()).map(|b| b.file.clone());
                let state = match change {
                    Change::Create {
                        file_id,
                        path,
                        content,
                    } => state_from_content(file_id, path, scalar("1")?, &content)?,
                    Change::Update {
                        file_id,
                        expected_revision,
                        content,
                    } => state_from_content(
                        file_id,
                        scalar(path(&old.ok_or(Error::Invalid)?))?,
                        next(&expected_revision)?,
                        &content,
                    )?,
                    Change::Rename {
                        file_id,
                        expected_revision,
                        path,
                        content,
                    } => match content {
                        Some(content) => {
                            state_from_content(file_id, path, next(&expected_revision)?, &content)?
                        }
                        None => {
                            let Some(FileState::Live {
                                sha256,
                                byte_length,
                                ..
                            }) = old
                            else {
                                return Err(Error::Invalid);
                            };
                            FileState::Live {
                                file_id,
                                path,
                                revision: next(&expected_revision)?,
                                sha256,
                                byte_length,
                            }
                        }
                    },
                    Change::Delete {
                        file_id,
                        expected_revision,
                    } => FileState::Deleted {
                        file_id,
                        path: scalar(path(&old.ok_or(Error::Invalid)?))?,
                        revision: next(&expected_revision)?,
                    },
                };
                files.insert(
                    state.file_id().clone(),
                    crate::records::Base {
                        file: state,
                        epoch: binding.epoch.clone(),
                        content: None,
                    },
                );
            }
            for change in op.directories {
                let revision = change
                    .expected_revision
                    .as_ref()
                    .map(next)
                    .transpose()?
                    .unwrap_or(scalar("1")?);
                directories.insert(
                    change.path.as_str().to_owned(),
                    DirectoryState {
                        path: change.path,
                        revision,
                        deleted: change.deleted,
                    },
                );
            }
        }
        Ok((
            files.into_values().collect(),
            directories.into_values().collect(),
        ))
    }

    pub fn recover_namespace_changes(&mut self, vault: &Vault, binding: &Binding) -> Result<()> {
        let rows=self.db.prepare("SELECT id,group_json FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND direction='local' AND phase='prepared' ORDER BY rowid")?.query_map(params![binding.id,binding.epoch.as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
        let actual = vault.transfer_inventory()?;
        for (id, value) in rows {
            let group: Group = decode(&value)?;
            if group
                .changed_paths()
                .iter()
                .all(|p| actual.get(p) == group.after.get(p))
            {
                self.finish_namespace_change(vault, binding, &id)?;
            } else if group
                .changed_paths()
                .iter()
                .all(|p| actual.get(p) == group.before.get(p))
                && !aether_core::renaming::state(vault, &[])?.is_some_and(|s| s.pending)
            {
                self.db.execute(
                    "UPDATE namespace_jobs SET phase='cancelled' WHERE id=?1",
                    [id],
                )?;
            }
        }
        Ok(())
    }

    /// A failed local transaction stays prepared until its existing rename
    /// recovery completes. No request is queued for a half-finished local tree.
    pub fn finish_namespace_change(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
    ) -> Result<()> {
        let group = self.namespace_group(binding, id)?;
        let actual = vault.transfer_inventory()?;
        if group
            .changed_paths()
            .iter()
            .any(|p| actual.get(p) != group.after.get(p))
        {
            return Err(Error::Core(aether_core::Error::Conflict));
        }
        group.barrier(vault)?;
        let operation:String=self.db.query_row("SELECT operation_json FROM namespace_jobs WHERE id=?1 AND direction='local' AND phase IN ('prepared','ready')",[id],|r|r.get(0))?;
        let operation: Operation = decode(&operation)?;
        let body = encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::Operation(operation),
        })
        .map_err(|_| Error::Invalid)?;
        self.enqueue(binding, &body)?;
        self.db
            .execute("UPDATE namespace_jobs SET phase='ready' WHERE id=?1", [id])?;
        Ok(())
    }
    pub fn abort_namespace_preparation(
        &self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        definite_preflight: bool,
    ) -> Result<()> {
        let group = self.namespace_group(binding, id)?;
        let actual = vault.transfer_inventory()?;
        if !aether_core::renaming::state(vault, &[])?.is_some_and(|s| s.pending)
            && (definite_preflight
                || group
                    .changed_paths()
                    .iter()
                    .all(|p| actual.get(p) == group.before.get(p)))
        {
            self.db.execute("UPDATE namespace_jobs SET phase='cancelled' WHERE id=?1 AND phase='prepared' AND direction='local'",[id])?;
        }
        Ok(())
    }

    pub fn resume_namespace_change(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
    ) -> Result<()> {
        let group = self.namespace_group(binding, id)?;
        let phase: String = self.db.query_row(
            "SELECT phase FROM namespace_jobs WHERE id=?1 AND direction='local'",
            [id],
            |r| r.get(0),
        )?;
        if phase == "rolling_back" {
            return self.rollback_namespace_change(vault, binding, id);
        }
        if phase != "prepared" {
            return Err(Error::Invalid);
        }
        let objects = self.namespace_objects(id)?;
        group.apply(
            vault,
            id,
            &|h| objects.get(h).cloned().ok_or(aether_core::Error::Conflict),
            &mut |_| Ok(()),
        )?;
        aether_core::renaming::complete_prepared_namespace(vault)?;
        self.finish_namespace_change(vault, binding, id)
    }

    /// Cancel only a known rejection or a never-sent request, never an unknown
    /// server outcome. Dependent local groups must be undone in reverse order.
    pub fn rollback_namespace_change(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
    ) -> Result<()> {
        let group = self.namespace_group(binding, id)?;
        let (phase, operation): (String, String) = self.db.query_row(
            "SELECT phase,operation_json FROM namespace_jobs WHERE id=?1 AND direction='local'",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let op: Operation = decode(&operation)?;
        let later:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND direction='local' AND phase NOT IN ('cancelled','applied') AND rowid>(SELECT rowid FROM namespace_jobs WHERE id=?3))",params![binding.id,binding.epoch.as_str(),id],|r|r.get(0))?;
        if later {
            return Err(Error::Remote(
                "Сначала отмените более поздние локальные группы.".into(),
            ));
        }
        let inverse = Group {
            before: group.after,
            after: group.before,
        };
        if phase != "rolling_back" {
            let safe:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM queue q WHERE q.binding_id=?1 AND q.operation_id=?2 AND ((q.state IN ('conflict','failed') AND q.receipt IS NOT NULL) OR (q.state='waiting' AND NOT EXISTS(SELECT 1 FROM queue_attempts a WHERE a.binding_id=q.binding_id AND a.operation_id=q.operation_id AND a.attempts>0))))",params![binding.id,op.operation_id.as_str()],|r|r.get(0))?;
            if !safe {
                return Err(Error::Remote(
                    "Результат отправки ещё неизвестен. Сначала повторите обмен.".into(),
                ));
            }
            inverse.check(vault)?;
            self.db.execute(
                "UPDATE namespace_jobs SET phase='rolling_back' WHERE id=?1",
                [id],
            )?;
        }
        let objects = self.namespace_objects(id)?;
        let rollback = revision(format!("rollback:{id}").as_bytes())[..32].to_owned();
        inverse.apply(
            vault,
            &rollback,
            &|h| objects.get(h).cloned().ok_or(aether_core::Error::Conflict),
            &mut |_| Ok(()),
        )?;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO resolved_operations VALUES(?1,?2)",
            params![binding.id, op.operation_id.as_str()],
        )?;
        tx.execute(
            "UPDATE namespace_jobs SET phase='cancelled' WHERE id=?1",
            [id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn namespace_change_paths(
        &self,
        binding: &Binding,
        id: &str,
        rollback: bool,
    ) -> Result<Vec<(String, String, Option<String>)>> {
        self.require(binding)?;
        let operation:String=self.db.query_row("SELECT operation_json FROM namespace_jobs WHERE id=?1 AND binding_id=?2 AND direction='local'",params![id,binding.id],|r|r.get(0))?;
        let op: Operation = decode(&operation)?;
        let baseline: String = self.db.query_row(
            "SELECT baseline_json FROM namespace_jobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        let bases: Vec<crate::records::Base> = decode(&baseline)?;
        op.changes
            .into_iter()
            .map(|change| {
                let file_id = change.file_id().as_str().to_owned();
                let old = bases
                    .iter()
                    .find(|b| b.file.file_id() == change.file_id())
                    .map(|b| path(&b.file).to_owned());
                let forward = match &change {
                    Change::Create { path, .. } => {
                        (path.as_str().to_owned(), Some(path.as_str().to_owned()))
                    }
                    Change::Rename { path, .. } => (
                        old.clone().ok_or(Error::Invalid)?,
                        Some(path.as_str().to_owned()),
                    ),
                    Change::Delete { .. } => (old.clone().ok_or(Error::Invalid)?, None),
                    _ => (old.clone().ok_or(Error::Invalid)?, old.clone()),
                };
                let (from, to) = match change {
                    Change::Create { path, .. } => (path.as_str().to_owned(), None),
                    Change::Rename { path, .. } => (path.as_str().to_owned(), old),
                    _ => (old.clone().ok_or(Error::Invalid)?, old),
                };
                if rollback {
                    Ok((file_id, from, to))
                } else {
                    Ok((file_id, forward.0, forward.1))
                }
            })
            .collect()
    }

    pub fn send_namespace_changes(
        &mut self,
        binding: &Binding,
        remote: &impl crate::initial::Remote,
    ) -> Result<u32> {
        self.require(binding)?;
        let rows=self.db.prepare("SELECT id,operation_json FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND direction='local' AND phase='ready' ORDER BY rowid")?
            .query_map(params![binding.id,binding.epoch.as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
        let mut count = 0;
        for (id, body) in rows {
            remote.check()?;
            let op: Operation = decode(&body)?;
            // A previous receipt may have committed before the job acknowledgement.
            let confirmed:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM queue WHERE binding_id=?1 AND operation_id=?2 AND state='confirmed')",params![binding.id,op.operation_id.as_str()],|r|r.get(0))?;
            if !confirmed {
                let queued = self.claim(binding)?.ok_or(Error::Invalid)?;
                if queued.operation_id != op.operation_id {
                    self.unknown(binding, &queued.operation_id)?;
                    return Err(Error::Invalid);
                }
                let send = (|| {
                    let objects = self.namespace_objects(&id)?;
                    for change in &op.changes {
                        let content = match change {
                            Change::Create { content, .. }
                            | Change::Update { content, .. }
                            | Change::Rename {
                                content: Some(content),
                                ..
                            } => Some(content),
                            _ => None,
                        };
                        if let Some(Content::Upload {
                            upload_id,
                            sha256,
                            byte_length,
                        }) = content
                        {
                            let bytes = objects.get(sha256.as_str()).ok_or(Error::Invalid)?;
                            if bytes.len() != *byte_length as usize
                                || revision(bytes) != sha256.as_str()
                            {
                                return Err(Error::Invalid);
                            }
                            remote.blob(upload_id, sha256, bytes)?;
                        }
                    }
                    remote.operation(&queued.body)
                })();
                let result = match send {
                    Ok(r) => r,
                    Err(e) => {
                        self.record_transport_failure(binding, &queued.operation_id, &e)?;
                        return Err(e);
                    }
                };
                self.receipt(binding, &result)?;
                if !matches!(result.outcome, OperationOutcome::Committed { .. }) {
                    self.db.execute("UPDATE namespace_jobs SET phase='conflict',issue='server_rejected' WHERE id=?1",[&id])?;
                    return Err(Error::Core(aether_core::Error::Conflict));
                }
            }
            self.db.execute(
                "UPDATE namespace_jobs SET phase='applied' WHERE id=?1",
                [&id],
            )?;
            count += 1;
        }
        Ok(count)
    }
}

fn state_from_content(
    file_id: FileId,
    path: RelativePath,
    revision: Revision,
    content: &Content,
) -> Result<FileState> {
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
        } => (sha256.clone(), *byte_length),
    };
    Ok(FileState::Live {
        file_id,
        path,
        revision,
        sha256,
        byte_length,
    })
}
