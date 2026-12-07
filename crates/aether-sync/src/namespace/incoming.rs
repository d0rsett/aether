use super::*;

pub struct Received {
    pub group: Option<CommittedGroup>,
    pub objects: BTreeMap<String, Vec<u8>>,
    pub next: Cursor,
    pub through: Cursor,
    pub has_more: bool,
}

impl Store {
    pub fn fetch_namespace_page(
        &self,
        binding: &Binding,
        through: Option<Cursor>,
        remote: &impl crate::initial::Remote,
    ) -> Result<Received> {
        self.require(binding)?;
        let saved: Option<(String, String)> = self
            .db
            .query_row(
                "SELECT epoch,sequence FROM namespace_cursors WHERE binding_id=?1",
                [&binding.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let after = match saved {
            Some((epoch, sequence)) => Cursor {
                epoch: scalar(epoch)?,
                sequence: scalar(sequence)?,
            },
            None => return Err(Error::ReconciliationRequired),
        };
        if after.epoch != binding.epoch {
            return Err(Error::ReconciliationRequired);
        }
        let page = remote.journal(&JournalRequest {
            vault_id: binding.vault_id.clone(),
            after: after.clone(),
            limit: 1,
            through: through.clone(),
        })?;
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalPage(page.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        if page.after != after
            || page.vault_id != binding.vault_id
            || through.is_some_and(|c| c != page.through)
            || page.groups.len() > 1
        {
            return Err(Error::Invalid);
        }
        let group = page.groups.into_iter().next();
        let mut objects = BTreeMap::new();
        if let Some(group) = &group {
            for file in &group.files {
                if let FileState::Live {
                    file_id,
                    revision: rev,
                    sha256,
                    byte_length,
                    ..
                } = file
                {
                    if objects.contains_key(sha256.as_str()) {
                        continue;
                    }
                    let bytes = remote.revision(file_id, rev)?;
                    if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                        return Err(Error::Invalid);
                    }
                    objects.insert(sha256.as_str().to_owned(), bytes);
                    if objects.values().map(Vec::len).sum::<usize>() > 128 * 1024 * 1024 {
                        return Err(Error::Invalid);
                    }
                }
            }
            for base in self
                .bases(binding)?
                .into_iter()
                .filter(|b| group.files.iter().any(|f| f.file_id() == b.file.file_id()))
            {
                if let FileState::Live {
                    file_id,
                    revision: rev,
                    sha256,
                    byte_length,
                    ..
                } = &base.file
                {
                    if objects.contains_key(sha256.as_str()) {
                        continue;
                    }
                    let bytes = remote.revision(file_id, rev)?;
                    if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                        return Err(Error::Invalid);
                    }
                    objects.insert(sha256.as_str().to_owned(), bytes);
                    if objects.values().map(Vec::len).sum::<usize>() > 128 * 1024 * 1024 {
                        return Err(Error::Invalid);
                    }
                }
            }
        }
        Ok(Received {
            group,
            objects,
            next: page.next,
            through: page.through,
            has_more: page.has_more,
        })
    }

    /// Retain the entire group and all displaced bytes before checking local
    /// edits. A conflict advances only this structural replay cursor; per-note
    /// cursors and unrelated note exchange remain independent.
    pub fn retain_namespace_page(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        page: &Received,
        drafts: &BTreeMap<String, String>,
    ) -> Result<Option<String>> {
        self.require(binding)?;
        if self.binding(vault)?.as_ref() != Some(binding) || page.next.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        let Some(remote) = &page.group else {
            self.namespace_position(binding, &page.next)?;
            return Ok(None);
        };
        let bases: BTreeMap<_, _> = self
            .bases(binding)?
            .into_iter()
            .map(|b| (b.file.file_id().clone(), b))
            .collect();
        let id = revision(
            format!(
                "{}:{}:{}",
                binding.id,
                binding.epoch.as_str(),
                remote.group_id.as_str()
            )
            .as_bytes(),
        )[..32]
            .to_owned();
        let exists:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs WHERE id=?1 AND binding_id=?2 AND epoch=?3)",params![id,binding.id,binding.epoch.as_str()],|r|r.get(0))?;
        if exists {
            self.namespace_position(binding, &page.next)?;
            return Ok(Some(id));
        }
        for file in &remote.files {
            let held:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs j,json_each(j.remote_json,'$.files') f WHERE j.binding_id=?1 AND j.epoch=?2 AND j.direction='incoming' AND j.phase NOT IN ('applied','cancelled') AND json_extract(f.value,'$.fileId')=?3)",params![binding.id,binding.epoch.as_str(),file.file_id().as_str()],|r|r.get(0))?;
            if held {
                return Err(Error::Remote(
                    "Сначала завершите предыдущую файловую группу.".into(),
                ));
            }
        }
        let paths = remote
            .directories
            .iter()
            .map(|d| d.path.as_str())
            .chain(remote.files.iter().map(path))
            .collect::<Vec<_>>();
        let pending=self.db.prepare("SELECT group_json FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND direction='incoming' AND phase NOT IN ('applied','cancelled')")?.query_map(params![binding.id,binding.epoch.as_str()],|r|r.get::<_,String>(0))?.collect::<std::result::Result<Vec<_>,_>>()?;
        for saved in pending {
            let pending: Group = decode(&saved)?;
            if pending
                .changed_paths()
                .iter()
                .any(|old| paths.iter().any(|new| super::paths_overlap(old, new)))
            {
                return Err(Error::Remote(
                    "Сначала завершите предыдущую файловую группу.".into(),
                ));
            }
        }
        if !super::structural(remote, &bases.values().cloned().collect::<Vec<_>>()) {
            acknowledge_directories(&self.db, binding, &remote.directories)?;
            self.namespace_position(binding, &page.next)?;
            return Ok(None);
        }
        let dirs: BTreeMap<_, _> = self
            .directory_bases(binding)?
            .into_iter()
            .map(|s| (s.path.as_str().to_owned(), s))
            .collect();
        let all_known = remote.files.iter().all(|f| {
            bases.get(f.file_id()).is_some_and(|b| {
                rev(&b.file).as_str().parse::<i64>().ok() >= rev(f).as_str().parse::<i64>().ok()
            })
        });
        let dirs_known = remote.directories.iter().all(|s| {
            dirs.get(s.path.as_str()).is_some_and(|b| {
                b.revision.as_str().parse::<i64>().ok() >= s.revision.as_str().parse::<i64>().ok()
            })
        });
        if all_known && dirs_known {
            self.namespace_position(binding, &page.next)?;
            return Ok(None);
        }
        let actual = vault.transfer_inventory()?;
        let mut before = actual.clone();
        let mut after = actual.clone();
        let mut objects = page.objects.clone();
        let mut conflict = false;
        let mut affected = std::collections::BTreeSet::new();
        for file in &remote.files {
            if let Some(base) = bases.get(file.file_id()) {
                if base.epoch != binding.epoch
                    || rev(&base.file)
                        .as_str()
                        .parse::<i64>()
                        .map_err(|_| Error::Invalid)?
                        >= rev(file)
                            .as_str()
                            .parse::<i64>()
                            .map_err(|_| Error::Invalid)?
                {
                    conflict = true;
                }
                let old = path(&base.file).to_owned();
                affected.insert(old.clone());
            } else if rev(file).as_str() != "1" {
                conflict = true;
            }
            let target = path(file).to_owned();
            affected.insert(target.clone());
        }
        for state in &remote.directories {
            let target = state.path.as_str().to_owned();
            affected.insert(target.clone());
            let base = dirs.get(&target);
            if let Some(base) = base {
                if next(&base.revision)? != state.revision {
                    conflict = true;
                }
            } else if state.revision.as_str() != "1" || state.deleted {
                conflict = true;
            }
        }
        // Build both namespaces independently: later tombstones or old paths
        // must never erase another identity's final destination.
        for target in &affected {
            before.remove(target);
            after.remove(target);
        }
        for base in bases.values() {
            let target = path(&base.file);
            if affected.contains(target) {
                if let Some(expected) = stamp(&base.file) {
                    before.insert(target.to_owned(), expected.clone());
                    if !remote
                        .files
                        .iter()
                        .any(|f| f.file_id() == base.file.file_id())
                    {
                        after.insert(target.to_owned(), expected);
                    }
                }
            }
        }
        for base in dirs.values().filter(|d| !d.deleted) {
            let target = base.path.as_str();
            if affected.contains(target) {
                before.insert(target.to_owned(), Stamp::Directory);
                if !remote.directories.iter().any(|d| d.path == base.path) {
                    after.insert(target.to_owned(), Stamp::Directory);
                }
            }
        }
        for file in &remote.files {
            if let Some(value) = stamp(file) {
                after.insert(path(file).to_owned(), value);
            }
        }
        for directory in remote.directories.iter().filter(|d| !d.deleted) {
            after.insert(directory.path.as_str().to_owned(), Stamp::Directory);
        }
        for target in &affected {
            if drafts.contains_key(target) {
                conflict = true;
            }
            if let Some(Stamp::File { sha256, bytes }) = actual.get(target) {
                objects.insert(sha256.clone(), vault.read_bytes(target, *bytes)?);
            }
        }
        let group = Group { before, after };
        if group.check(vault).is_err() {
            conflict = true;
        }
        // Pending local saves/requests are a group-wide barrier.
        for file in &remote.files {
            let pending:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM queue q,json_each(q.body,'$.message.changes') c WHERE q.binding_id=?1 AND q.state!='confirmed' AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) AND json_extract(c.value,'$.fileId')=?2)",params![binding.id,file.file_id().as_str()],|r|r.get(0))?;
            if pending {
                conflict = true;
            }
        }
        self.retain_namespace(
            binding,
            Prepared { group, objects },
            NewJob {
                id: &id,
                direction: "incoming",
                phase: if conflict { "conflict" } else { "prepared" },
                operation: None,
                remote: Some(remote),
                cursor: Some(&page.next),
                bases: &bases.values().cloned().collect::<Vec<_>>(),
                directories: &dirs.values().cloned().collect::<Vec<_>>(),
                snapshot_run: None,
            },
        )?;
        Ok(Some(id))
    }

    fn namespace_position(&self, binding: &Binding, cursor: &Cursor) -> Result<()> {
        self.db.execute("INSERT INTO namespace_cursors VALUES(?1,?2,?3) ON CONFLICT(binding_id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence",params![binding.id,cursor.epoch.as_str(),cursor.sequence.as_str()])?;
        Ok(())
    }

    pub fn apply_namespace_group(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        id: &str,
        drafts: &BTreeMap<String, String>,
        retry: bool,
        hook: &mut impl FnMut(usize) -> aether_core::Result<()>,
    ) -> Result<bool> {
        let group = self.namespace_group(binding, id)?;
        let (phase, remote): (String, String) = self.db.query_row(
            "SELECT phase,remote_json FROM namespace_jobs WHERE id=?1 AND direction='incoming'",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if phase == "applied" {
            return Ok(true);
        }
        if phase == "cancelled" || (phase == "conflict" && !retry) {
            return Ok(false);
        }
        if group.changed_paths().iter().any(|p| drafts.contains_key(p)) {
            self.db.execute("UPDATE namespace_jobs SET phase=CASE WHEN phase='applying' THEN phase ELSE 'conflict' END,issue='open_draft' WHERE id=?1",[id])?;
            return Ok(false);
        }
        let remote: CommittedGroup = decode(&remote)?;
        let snapshot_run: Option<String> = self.db.query_row(
            "SELECT snapshot_run FROM namespace_jobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        let epoch_changed = remote.cursor.epoch != binding.epoch;
        if epoch_changed && snapshot_run.is_none() {
            return Err(Error::Binding);
        }
        let baseline: String = self.db.query_row(
            "SELECT baseline_json FROM namespace_jobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        let baseline: Vec<crate::records::Base> = decode(&baseline)?;
        let current = self.bases(binding)?;
        if snapshot_run.is_some() && !super::same_bases(&baseline, &current) {
            self.db.execute("UPDATE namespace_jobs SET phase=CASE WHEN phase='applying' THEN phase ELSE 'conflict' END,issue='stale_base' WHERE id=?1",[id])?;
            return Ok(false);
        }
        for file in &remote.files {
            let expected = baseline.iter().find(|b| b.file.file_id() == file.file_id());
            let actual = current.iter().find(|b| b.file.file_id() == file.file_id());
            let same = match (expected, actual) {
                (None, None) => true,
                (Some(a), Some(b)) => a.file == b.file && a.epoch == b.epoch,
                _ => false,
            };
            let pending:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM queue q,json_each(q.body,'$.message.changes') c WHERE q.binding_id=?1 AND q.state!='confirmed' AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) AND json_extract(c.value,'$.fileId')=?2 AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id))",params![binding.id,file.file_id().as_str()],|r|r.get(0))?;
            let older = !epoch_changed
                && actual.is_some_and(|b| {
                    rev(&b.file).as_str().parse::<i64>().ok()
                        > rev(file).as_str().parse::<i64>().ok()
                });
            if !same || older || (pending && !epoch_changed) {
                self.db.execute("UPDATE namespace_jobs SET phase=CASE WHEN phase='applying' THEN phase ELSE 'conflict' END,issue='stale_base' WHERE id=?1",[id])?;
                return Ok(false);
            }
        }
        let directory_baseline: String = self.db.query_row(
            "SELECT directory_baseline_json FROM namespace_jobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        let directory_baseline: Vec<DirectoryState> = decode(&directory_baseline)?;
        let actual_directories = self.directory_bases(binding)?;
        for directory in &remote.directories {
            let expected = directory_baseline.iter().find(|d| d.path == directory.path);
            let actual = actual_directories.iter().find(|d| d.path == directory.path);
            let older = !epoch_changed
                && actual.is_some_and(|d| {
                    d.revision.as_str().parse::<i64>().ok()
                        > directory.revision.as_str().parse::<i64>().ok()
                });
            if expected != actual || older {
                self.db.execute("UPDATE namespace_jobs SET phase=CASE WHEN phase='applying' THEN phase ELSE 'conflict' END,issue='stale_base' WHERE id=?1",[id])?;
                return Ok(false);
            }
        }
        if phase != "applying" && group.check(vault).is_err() {
            self.db.execute(
                "UPDATE namespace_jobs SET phase='conflict',issue='late_local_change' WHERE id=?1",
                [id],
            )?;
            return Ok(false);
        }
        let mut objects = self.namespace_objects(id)?;
        for path in group.changed_paths() {
            if let Some(Stamp::File { sha256, bytes }) = group.before.get(&path) {
                if !objects.contains_key(sha256) {
                    let body = vault.read_bytes(&path, *bytes)?;
                    if revision(&body) != *sha256 {
                        return Err(Error::Invalid);
                    }
                    objects.insert(sha256.clone(), body);
                }
            }
        }
        if objects.values().map(Vec::len).sum::<usize>() > 128 * 1024 * 1024 {
            return Err(Error::Invalid);
        }
        let tx = self.db.transaction()?;
        for (hash, bytes) in &objects {
            tx.execute(
                "INSERT OR IGNORE INTO namespace_objects VALUES(?1,?2,?3)",
                params![id, hash, bytes],
            )?;
        }
        tx.execute(
            "UPDATE namespace_jobs SET phase='applying' WHERE id=?1",
            [id],
        )?;
        tx.commit()?;
        let applied = group.apply(
            vault,
            id,
            &|hash| {
                objects
                    .get(hash)
                    .cloned()
                    .ok_or(aether_core::Error::Conflict)
            },
            hook,
        );
        if let Err(error) = applied {
            self.db.execute(
                "UPDATE namespace_jobs SET issue='apply_interrupted' WHERE id=?1",
                [id],
            )?;
            return Err(Error::Core(error));
        }
        let tx = self.db.transaction()?;
        let mut target = binding.clone();
        if snapshot_run.is_some() {
            target.epoch = remote.cursor.epoch.clone();
            tx.execute("DELETE FROM bases WHERE binding_id=?1", [&binding.id])?;
            tx.execute(
                "DELETE FROM directory_bases WHERE binding_id=?1",
                [&binding.id],
            )?;
            tx.execute(
                "DELETE FROM binding_cursors WHERE binding_id=?1",
                [&binding.id],
            )?;
            tx.execute(
                "DELETE FROM note_positions WHERE binding_id=?1",
                [&binding.id],
            )?;
            tx.execute(
                "UPDATE bindings SET json=?2 WHERE id=?1",
                params![binding.id, json(&target)?],
            )?;
            let run = snapshot_run.as_deref().ok_or(Error::Invalid)?;
            if epoch_changed {
                tx.execute("INSERT OR IGNORE INTO epoch_held_operations SELECT binding_id,operation_id,?2 FROM queue WHERE binding_id=?1 AND state!='confirmed'",params![binding.id,run])?;
                tx.execute("INSERT OR IGNORE INTO epoch_held_saves SELECT id,?2 FROM local_saves WHERE binding_id=?1 AND state IN ('prepared','saved','uncertain')",params![binding.id,run])?;
                tx.execute("UPDATE note_incoming SET state='conflict' WHERE binding_id=?1 AND state='prepared'",[&binding.id])?;
            }
            tx.execute("INSERT INTO namespace_cursors VALUES(?1,?2,?3) ON CONFLICT(binding_id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence",params![binding.id,remote.cursor.epoch.as_str(),remote.cursor.sequence.as_str()])?;
            tx.execute(
                "UPDATE reconciliation_runs SET applied=1 WHERE id=?1",
                [run],
            )?;
            tx.execute("INSERT INTO reconciliation_adoptions VALUES(?1,?2) ON CONFLICT(run_id) DO UPDATE SET binding_json=excluded.binding_json",params![run,json(&target)?])?;
        }
        let cursor = if snapshot_run.is_some() {
            remote.cursor.clone()
        } else {
            Cursor {
                epoch: target.epoch.clone(),
                sequence: scalar("0")?,
            }
        };
        crate::records::acknowledge(&tx, &target, &remote.files, &cursor)?;
        acknowledge_directories(&tx, &target, &remote.directories)?;
        self::super::super::notes::position_group(&tx, &target, &remote)?;
        tx.execute(
            "UPDATE namespace_jobs SET phase='applied',issue=NULL WHERE id=?1",
            [id],
        )?;
        tx.commit()?;
        Ok(true)
    }
}
