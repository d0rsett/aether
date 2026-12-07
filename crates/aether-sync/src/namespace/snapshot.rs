use super::*;

impl Store {
    pub fn begin_namespace_reconciliation(&mut self, binding: &Binding) -> Result<String> {
        self.require(binding)?;
        let bases = self.bases(binding)?;
        let directories = self.directory_bases(binding)?;
        let prior:Option<(String,String,String)>=self.db.query_row("SELECT r.id,n.baseline_json,n.directory_json FROM namespace_snapshot_runs n JOIN reconciliation_runs r ON r.id=n.run_id WHERE n.binding_id=?1 AND n.epoch=?2 AND r.expired=0 AND r.applied=0 ORDER BY r.rowid DESC LIMIT 1",params![binding.id,binding.epoch.as_str()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((id, saved, dirs)) = prior {
            if same_bases(&decode::<Vec<crate::records::Base>>(&saved)?, &bases)
                && decode::<Vec<DirectoryState>>(&dirs)? == directories
            {
                return Ok(id);
            }
            self.db
                .execute("UPDATE reconciliation_runs SET expired=1 WHERE id=?1", [id])?;
        }
        let id = crate::identifier()?;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO reconciliation_runs(id,binding_id,source_json) VALUES(?1,?2,?3)",
            params![id, binding.id, json(binding)?],
        )?;
        tx.execute(
            "INSERT INTO namespace_snapshot_runs VALUES(?1,?2,?3,?4,?5)",
            params![
                id,
                binding.id,
                binding.epoch.as_str(),
                json(&bases)?,
                json(&directories)?
            ],
        )?;
        tx.commit()?;
        Ok(id)
    }
    pub fn retire_stale_namespace_snapshot(&self, binding: &Binding, id: &str) -> Result<bool> {
        self.require(binding)?;
        let run:Option<String>=self.db.query_row("SELECT snapshot_run FROM namespace_jobs WHERE id=?1 AND binding_id=?2 AND epoch=?3 AND phase='conflict' AND issue='stale_base'",params![id,binding.id,binding.epoch.as_str()],|r|r.get(0)).optional()?.flatten();
        let Some(run) = run else {
            return Ok(false);
        };
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        tx.execute(
            "UPDATE namespace_jobs SET phase='cancelled' WHERE id=?1",
            [id],
        )?;
        tx.execute(
            "UPDATE reconciliation_runs SET expired=1 WHERE id=?1",
            [run],
        )?;
        tx.commit()?;
        Ok(true)
    }
    /// Full structural reconciliation uses the same durable apply boundary. A
    /// restored epoch always waits for explicit review, preserving the old queue.
    pub fn retain_namespace_snapshot(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        run: &str,
        drafts: &BTreeMap<String, String>,
    ) -> Result<String> {
        self.require(binding)?;
        let material = self.reconciliation_metadata(binding, run)?;
        let provenance:Option<(String,String)>=self.db.query_row("SELECT baseline_json,directory_json FROM namespace_snapshot_runs WHERE run_id=?1 AND binding_id=?2 AND epoch=?3",params![run,binding.id,binding.epoch.as_str()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let Some((source, dirs)) = provenance else {
            return Err(Error::ReconciliationRequired);
        };
        let current = self.bases(binding)?;
        if material.snapshot.protocol_version != PROTOCOL_VERSION
            || !same_bases(&decode::<Vec<crate::records::Base>>(&source)?, &current)
            || decode::<Vec<DirectoryState>>(&dirs)? != self.directory_bases(binding)?
        {
            self.db.execute(
                "UPDATE reconciliation_runs SET expired=1 WHERE id=?1",
                [run],
            )?;
            return Err(Error::SnapshotExpired);
        }
        if material.snapshot.cursor.epoch == binding.epoch
            && current.iter().any(|b| {
                !material
                    .files
                    .iter()
                    .any(|f| f.file_id() == b.file.file_id())
            })
        {
            self.db.execute(
                "UPDATE reconciliation_runs SET expired=1 WHERE id=?1",
                [run],
            )?;
            return Err(Error::ReconciliationRequired);
        }
        let id = revision(
            format!("{}:{}:snapshot:{run}", binding.id, binding.epoch.as_str()).as_bytes(),
        )[..32]
            .to_owned();
        let exists:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs WHERE id=?1 AND binding_id=?2 AND epoch=?3)",params![id,binding.id,binding.epoch.as_str()],|r|r.get(0))?;
        if exists {
            return Ok(id);
        }
        let bases = self.bases(binding)?;
        let directories = self.directory_bases(binding)?;
        let actual = vault.transfer_inventory()?;
        let mut before = actual.clone();
        let mut after = actual.clone();
        let known_paths = bases
            .iter()
            .filter(|b| matches!(b.file, FileState::Live { .. }))
            .map(|b| path(&b.file).to_owned())
            .collect::<std::collections::BTreeSet<_>>();
        for base in &bases {
            if let Some(expected) = stamp(&base.file) {
                let p = path(&base.file).to_owned();
                before.insert(p.clone(), expected);
                after.remove(&p);
            }
        }
        let known_directories = directories
            .iter()
            .filter(|d| !d.deleted)
            .map(|d| d.path.as_str().to_owned())
            .collect::<std::collections::BTreeSet<_>>();
        for directory in directories.iter().filter(|s| !s.deleted) {
            before.insert(directory.path.as_str().to_owned(), Stamp::Directory);
            after.remove(directory.path.as_str());
        }
        // Remove all previous identities before inserting final live entries.
        // A tombstone never erases a different live identity at the same path.
        for state in &material.files {
            if let Some(value) = stamp(state) {
                let target = path(state).to_owned();
                if !known_paths.contains(&target) && !known_directories.contains(&target) {
                    before.remove(&target);
                }
                after.insert(target, value);
            }
        }
        for state in material.directories.iter().filter(|d| !d.deleted) {
            let p = state.path.as_str().to_owned();
            if matches!(actual.get(&p), Some(Stamp::File { .. })) && !known_paths.contains(&p) {
                before.remove(&p);
            }
            after.insert(p, Stamp::Directory);
        }
        let group = Group { before, after };
        let touched = group.changed_paths();
        let mut objects = BTreeMap::new();
        for target in group.changed_paths() {
            if let Some(Stamp::File { sha256, bytes }) = actual.get(&target) {
                objects.insert(sha256.clone(), vault.read_bytes(&target, *bytes)?);
            }
        }
        for state in &material.files {
            if let FileState::Live {
                file_id, sha256, ..
            } = state
            {
                if touched.contains(path(state)) && !objects.contains_key(sha256.as_str()) {
                    objects.insert(
                        sha256.as_str().to_owned(),
                        self.reconciliation_file_bytes(binding, run, file_id)?,
                    );
                }
            }
        }
        let conflict = material.snapshot.cursor.epoch != binding.epoch
            || group.check(vault).is_err()
            || group.changed_paths().iter().any(|p| drafts.contains_key(p))
            || self.pending(binding)? > 0
            || !self.namespace_issues(binding)?.is_empty();
        let remote = CommittedGroup {
            directories: material.directories,
            files: material.files,
            group_id: scalar(format!("grp_{run}"))?,
            device_id: binding.device_id.clone(),
            operation_id: scalar(format!("op_{run}"))?,
            cursor: material.snapshot.cursor,
        };
        self.retain_namespace(
            binding,
            Prepared { group, objects },
            NewJob {
                id: &id,
                direction: "incoming",
                phase: if conflict { "conflict" } else { "prepared" },
                operation: None,
                remote: Some(&remote),
                cursor: None,
                bases: &bases,
                directories: &directories,
                snapshot_run: Some(run),
            },
        )?;
        Ok(id)
    }
}
