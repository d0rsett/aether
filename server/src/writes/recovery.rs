use super::*;
use aether_core::{inventory::Stamp, vault::Vault};
use std::collections::{BTreeMap, BTreeSet};

use super::planning::MAX_TRANSACTION_BYTES;

impl Store {
    pub(crate) fn recover_writes(&self) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        self.recover_locked(&mut |_| Ok(()))
    }

    pub(super) fn recover_locked(
        &self,
        hook: &mut impl FnMut(Boundary) -> Result<()>,
    ) -> Result<()> {
        let db = self.connection()?;
        let json: Option<String> = db
            .query_row(
                "SELECT plan_json FROM write_intent WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let Some(json) = json else {
            return Ok(());
        };
        let plan: Plan = serde_json::from_str(&json)?;
        let op = &plan.operation;
        let state: String = db.query_row("SELECT state FROM operation_receipts WHERE vault_id=?1 AND device_id=?2 AND operation_id=?3",
            params![op.vault_id.as_str(),op.device_id.as_str(),op.operation_id.as_str()],|r|r.get(0))?;
        let objects: BTreeMap<String, Vec<u8>> = db
            .prepare("SELECT sha256,bytes FROM write_objects ORDER BY sha256")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        let mut total = 0usize;
        for (hash, bytes) in &objects {
            total = total.checked_add(bytes.len()).ok_or(Error::Schema)?;
            if bytes.len() > MAX_FILE_BYTES as usize
                || total > MAX_TRANSACTION_BYTES
                || revision(bytes) != *hash
            {
                return Err(Error::IntegrityBlocked);
            }
        }
        drop(db);
        let vault = self.vault(&op.vault_id)?;
        let history = self.history()?;
        let staging = self.staging()?;
        if state == "committed" {
            self.verify_committed(&plan, &vault, &history)?;
            namespace_barrier(&plan, &vault, &history)?;
        } else if state == "prepared" {
            // SQLite already contains every recovery byte. Only this owned area
            // may be rewritten when a crash leaves a partial staging file.
            for (hash, bytes) in &objects {
                staging.stage_bytes(&format!("s-{hash}"), bytes)?;
            }
            for (index, change) in plan.changes.iter().enumerate() {
                if let Some(hash) = state_hash(&change.after) {
                    staging.stage_bytes(
                        &format!("f-{index}"),
                        objects.get(hash).ok_or(Error::Schema)?,
                    )?;
                }
            }
            hook(Boundary::Staged)?;
            for hash in objects.keys() {
                if !matches_hash(&history, hash, hash)? {
                    history.publish_staged(hash, &staging, &format!("s-{hash}"), hash)?;
                }
            }
            hook(Boundary::History)?;
            // Validate every touched name before modifying any current file.
            // Missing entries are legal after a killed remove/publish phase.
            let mut allowed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
            let mut names = BTreeSet::new();
            for change in &plan.changes {
                for file in change.before.iter().chain(std::iter::once(&change.after)) {
                    let path = state_path(file);
                    names.insert(path.to_owned());
                    if let Some(hash) = state_hash(file) {
                        allowed
                            .entry(path.to_lowercase())
                            .or_default()
                            .insert(hash.to_owned());
                    }
                }
            }
            let mut current = BTreeMap::new();
            // A directory operation never removes unmentioned children, even
            // during recovery after partial file publication.
            for (path, _) in vault.inventory()? {
                if plan
                    .removed_directories
                    .iter()
                    .any(|d| path.starts_with(&format!("{d}/")))
                    && !names.contains(&path)
                    && !plan.removed_directories.contains(&path)
                {
                    return Err(Error::IntegrityBlocked);
                }
            }
            for path in &names {
                if vault.resolve(path, false)?.exists() {
                    let hash = revision(&vault.read_bytes(path, u64::from(MAX_FILE_BYTES))?);
                    if !allowed
                        .get(&path.to_lowercase())
                        .is_some_and(|set| set.contains(&hash))
                    {
                        return Err(Error::IntegrityBlocked);
                    }
                    current.insert(path.clone(), hash);
                }
            }
            for (index, (path, hash)) in current.iter().enumerate() {
                // A case-only rename can resolve two spellings to the same entry.
                if vault.resolve(path, false)?.exists() {
                    vault.remove_bytes_checked(path, hash, u64::from(MAX_FILE_BYTES))?;
                }
                hook(Boundary::Removed(index))?;
            }
            for directory in &plan.removed_directories {
                // Exact inventory names distinguish completed case-only moves.
                if vault.inventory()?.contains_key(directory) {
                    vault.remove_empty_directory_durable(directory)?;
                }
                hook(Boundary::DirectoryRemoved)?;
            }
            let mut directories = plan.directories.clone();
            directories.sort_by_key(String::len);
            for directory in &directories {
                if !vault.resolve(directory, false)?.exists() {
                    vault.create_directory_durable(directory)?;
                } else if !vault.resolve(directory, false)?.is_dir() {
                    return Err(Error::IntegrityBlocked);
                }
                vault.validate_directory_spelling(directory)?;
            }
            for (index, change) in plan.changes.iter().enumerate() {
                if let Some(hash) = state_hash(&change.after) {
                    vault.publish_staged(
                        state_path(&change.after),
                        &staging,
                        &format!("f-{index}"),
                        hash,
                    )?;
                    hook(Boundary::Published(index))?;
                }
            }
            self.verify_committed(&plan, &vault, &history)?;
            // Repeat barriers even for already-applied names: the preceding
            // process may have died inside a primitive before its directory sync.
            namespace_barrier(&plan, &vault, &history)?;
            hook(Boundary::Applied)?;
            self.commit_plan(&plan, &objects)?;
            hook(Boundary::Committed)?;
        } else {
            return Err(Error::Schema);
        }
        self.cleanup(&plan, &objects, &staging)?;
        hook(Boundary::Cleaned)?;
        Ok(())
    }

    pub(super) fn history(&self) -> Result<Vault> {
        crate::layout::check_entry(&self.layout.history)?;
        Ok(Vault::open(&self.layout.history)?)
    }

    fn staging(&self) -> Result<Vault> {
        crate::layout::check_entry(&self.layout.metadata)?;
        let metadata = Vault::open(&self.layout.metadata)?;
        let path = metadata.resolve("staging", false)?;
        if !path.exists() {
            metadata.create_directory_durable("staging")?;
        }
        crate::layout::check_entry(&path)?;
        Ok(Vault::open(&path)?)
    }

    fn verify_committed(&self, plan: &Plan, vault: &Vault, history: &Vault) -> Result<()> {
        let inventory = vault.inventory()?;
        for path in &plan.removed_directories {
            if inventory.contains_key(path) {
                return Err(Error::IntegrityBlocked);
            }
        }
        for path in &plan.directories {
            if inventory.get(path) != Some(&Stamp::Directory) {
                return Err(Error::IntegrityBlocked);
            }
        }
        let live_paths: BTreeSet<_> = plan
            .changes
            .iter()
            .filter(|c| state_hash(&c.after).is_some())
            .map(|c| state_path(&c.after).to_lowercase())
            .collect();
        for change in &plan.changes {
            if let Some(hash) = state_hash(&change.after) {
                if !matches_hash(vault, state_path(&change.after), hash)?
                    || !matches_hash(history, hash, hash)?
                {
                    return Err(Error::IntegrityBlocked);
                }
            }
            if let Some(before) = &change.before {
                if let Some(hash) = state_hash(before) {
                    if !matches_hash(history, hash, hash)? {
                        return Err(Error::IntegrityBlocked);
                    }
                }
                if !live_paths.contains(&state_path(before).to_lowercase())
                    && vault.resolve(state_path(before), false)?.exists()
                {
                    return Err(Error::IntegrityBlocked);
                }
            }
        }
        Ok(())
    }

    fn commit_plan(&self, plan: &Plan, objects: &BTreeMap<String, Vec<u8>>) -> Result<()> {
        let op = &plan.operation;
        let OperationOutcome::Committed { group } = &plan.result.outcome else {
            return Err(Error::Schema);
        };
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let time = now()?;
        for (hash, bytes) in objects {
            tx.execute(
                "INSERT OR IGNORE INTO history_objects VALUES (?1,?1,?2,?3)",
                params![hash, bytes.len() as i64, time],
            )?;
        }
        // Release all live path reservations first, allowing atomic metadata swaps.
        for change in &plan.changes {
            if let Some(before) = &change.before {
                tx.execute("UPDATE files SET deleted=1,sha256=NULL,byte_length=NULL WHERE vault_id=?1 AND id=?2",params![op.vault_id.as_str(),before.file_id().as_str()])?;
                if let Some(hash) = state_hash(before) {
                    tx.execute("UPDATE file_revisions SET history_key=?1 WHERE vault_id=?2 AND file_id=?3 AND revision=?4 AND history_key IS NULL",params![hash,op.vault_id.as_str(),before.file_id().as_str(),state_revision(before).as_str()])?;
                }
            }
        }
        for directory in &plan.removed_directories {
            tx.execute(
                "DELETE FROM directories WHERE vault_id=?1 AND path=?2",
                params![op.vault_id.as_str(), directory],
            )?;
        }
        for state in &group.directories {
            tx.execute("INSERT INTO directory_versions VALUES(?1,?2,?3,?4) ON CONFLICT(vault_id,path) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted", params![op.vault_id.as_str(),state.path.as_str(),state.revision.as_str(),state.deleted])?;
        }
        for directory in &plan.directories {
            tx.execute(
                "INSERT OR IGNORE INTO directories VALUES (?1,?2)",
                params![op.vault_id.as_str(), directory],
            )?;
        }
        for change in &plan.changes {
            let file = &change.after;
            let (hash, bytes, deleted) = match file {
                FileState::Live {
                    sha256,
                    byte_length,
                    ..
                } => (Some(sha256.as_str()), Some(*byte_length), false),
                FileState::Deleted { .. } => (None, None, true),
            };
            tx.execute("INSERT INTO files VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(vault_id,id) DO UPDATE SET path=excluded.path,current_revision=excluded.current_revision,deleted=excluded.deleted,sha256=excluded.sha256,byte_length=excluded.byte_length",
                params![op.vault_id.as_str(),file.file_id().as_str(),state_path(file),state_revision(file).as_str(),deleted,hash,bytes])?;
            tx.execute(
                "INSERT INTO file_revisions VALUES (?1,?2,?3,?4,?5,?6,?7,?5,?8)",
                params![
                    op.vault_id.as_str(),
                    file.file_id().as_str(),
                    state_revision(file).as_str(),
                    state_path(file),
                    hash,
                    bytes,
                    deleted,
                    time
                ],
            )?;
            if deleted {
                tx.execute(
                    "INSERT INTO tombstones VALUES (?1,?2,?3,?4,?5)",
                    params![
                        op.vault_id.as_str(),
                        file.file_id().as_str(),
                        state_revision(file).as_str(),
                        state_path(file),
                        time
                    ],
                )?;
            }
        }
        tx.execute(
            "INSERT INTO operation_groups VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                op.vault_id.as_str(),
                op.group_id.as_str(),
                op.device_id.as_str(),
                op.operation_id.as_str(),
                op.epoch.as_str(),
                group.cursor.sequence.as_str()
            ],
        )?;
        tx.execute(
            "INSERT INTO journal_events VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                op.vault_id.as_str(),
                op.epoch.as_str(),
                group.cursor.sequence.as_str(),
                op.group_id.as_str(),
                serde_json::to_string(group)?,
                time
            ],
        )?;
        tx.execute(
            "UPDATE vaults SET journal_sequence=?1 WHERE id=?2",
            params![group.cursor.sequence.as_str(), op.vault_id.as_str()],
        )?;
        tx.execute("UPDATE operation_receipts SET state='committed',result_json=?1,result_expires_at=?5 WHERE vault_id=?2 AND device_id=?3 AND operation_id=?4",params![serde_json::to_string(&plan.result)?,op.vault_id.as_str(),op.device_id.as_str(),op.operation_id.as_str(),time+i64::from(MIN_OPERATION_RETENTION_SECONDS)])?;
        tx.commit()?;
        Ok(())
    }

    fn cleanup(
        &self,
        plan: &Plan,
        objects: &BTreeMap<String, Vec<u8>>,
        staging: &Vault,
    ) -> Result<()> {
        let expected: BTreeSet<String> = objects
            .keys()
            .map(|hash| format!("s-{hash}"))
            .chain(
                plan.changes
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| state_hash(&c.after).is_some())
                    .map(|(i, _)| format!("f-{i}")),
            )
            .collect();
        for (name, stamp) in staging.inventory()? {
            if !expected.contains(&name) {
                return Err(Error::IntegrityBlocked);
            }
            let Stamp::File { sha256, .. } = stamp else {
                return Err(Error::IntegrityBlocked);
            };
            staging.remove_bytes_checked(&name, &sha256, u64::from(MAX_FILE_BYTES))?;
        }
        staging.sync_directory("")?;
        let mut db = self.connection()?;
        let tx = db.transaction()?;
        tx.execute("DELETE FROM write_objects", [])?;
        tx.execute("DELETE FROM write_intent", [])?;
        tx.commit()?;
        Ok(())
    }
}

fn matches_hash(vault: &Vault, path: &str, hash: &str) -> Result<bool> {
    if !vault.resolve(path, false)?.exists() {
        return Ok(false);
    }
    if revision(&vault.read_bytes(path, u64::from(MAX_FILE_BYTES))?) != hash {
        return Err(Error::IntegrityBlocked);
    }
    Ok(true)
}

fn namespace_barrier(plan: &Plan, vault: &Vault, history: &Vault) -> Result<()> {
    history.sync_directory("")?;
    let mut directories = BTreeSet::from([String::new()]);
    for path in plan
        .changes
        .iter()
        .flat_map(|c| c.before.iter().chain(std::iter::once(&c.after)))
        .map(state_path)
        .chain(plan.directories.iter().map(String::as_str))
        .chain(plan.removed_directories.iter().map(String::as_str))
    {
        let mut parent = path;
        while let Some((next, _)) = parent.rsplit_once('/') {
            directories.insert(next.to_owned());
            parent = next;
        }
    }
    directories.extend(plan.directories.iter().cloned());
    for path in directories {
        if vault.resolve(&path, true)?.is_dir() {
            vault.sync_directory(&path)?;
        }
    }
    Ok(())
}
