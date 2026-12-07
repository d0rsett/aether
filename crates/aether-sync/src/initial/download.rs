use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub enum Prepared {
    Existing(Vault),
    Ready(aether_core::initial_import::Import),
}
impl Prepared {
    pub fn finish(self) -> Result<Vault> {
        match self {
            Self::Existing(vault) => Ok(vault),
            Self::Ready(import) => Ok(import.finish()?),
        }
    }
}
impl Store {
    pub fn save_initial_output_intent(&self, id: &str, binding: &Binding) -> Result<()> {
        let changed=self.db.execute("UPDATE initial_transfers SET binding_json=?2 WHERE id=?1 AND direction='download' AND cached=1 AND output_path=?3 AND output_identity=?4",params![id,json(binding)?,binding.local_path,binding.folder_identity])?;
        if changed != 1 {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub fn begin_initial_download(&self, binding: &Binding) -> Result<String> {
        self.require(binding)?;
        let id = crate::identifier()?;
        self.db.execute("INSERT INTO initial_transfers(id,source_path,folder_identity,binding_id,direction) VALUES(?1,?2,?3,?4,'download')",params![id,binding.local_path,binding.folder_identity,binding.id])?;
        Ok(id)
    }
    pub fn begin_initial_download_to(
        &self,
        binding: &Binding,
        parent: &Path,
        name: &str,
    ) -> Result<String> {
        self.require(binding)?;
        let target = aether_core::initial_import::Import::destination(parent, name)?;
        let target = target.to_str().ok_or(Error::Invalid)?;
        let existing:Option<(String,bool)>=self.db.query_row("SELECT id,complete FROM initial_transfers WHERE binding_id=?1 AND direction='download' AND output_path=?2 AND expired=0 ORDER BY rowid DESC LIMIT 1",params![binding.id,target],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((existing, complete)) = existing {
            if !complete {
                return Ok(existing);
            }
            if let Some(vault) = self.initial_published_vault(&existing)? {
                if self
                    .binding(&vault)?
                    .is_some_and(|binding| binding.id == existing)
                {
                    return Ok(existing);
                }
                return Err(aether_core::Error::AlreadyExists.into());
            }
        }
        if Path::new(target).exists() {
            return Err(aether_core::Error::AlreadyExists.into());
        }
        let id = self.begin_initial_download(binding)?;
        self.db.execute(
            "UPDATE initial_transfers SET output_path=?2 WHERE id=?1",
            params![id, target],
        )?;
        Ok(id)
    }
    fn release_initial(&self, id: &str, snapshot: &SnapshotId, remote: &impl Remote) {
        if remote.release(snapshot).is_ok() {
            let _ = self.db.execute(
                "UPDATE initial_transfers SET release_pending=0 WHERE id=?1",
                [id],
            );
        }
    }
    fn retry_releases(&self, binding: &Binding, remote: &impl Remote) -> Result<()> {
        let mut query=self.db.prepare("SELECT id,snapshot_json FROM initial_transfers WHERE binding_id=?1 AND release_pending=1 AND cached=1")?;
        let rows = query
            .query_map([&binding.id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for (id, json) in rows {
            let snapshot: Snapshot = decode(&json)?;
            self.release_initial(&id, &snapshot.id, remote);
        }
        Ok(())
    }
    pub fn receive_initial(
        &mut self,
        id: &str,
        binding: &Binding,
        remote: &impl Remote,
    ) -> Result<Cursor> {
        self.transfer_binding(id, binding, "download")?;
        if self.initial_published_vault(id)?.is_some() {
            return self.initial_cursor(id)?.ok_or(Error::Invalid);
        }
        self.retry_releases(binding, remote)?;
        let cached: bool = self.db.query_row(
            "SELECT cached FROM initial_transfers WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        if !cached {
            let snapshot_id = scalar(format!("snp_{id}"))?;
            let snapshot = match remote.snapshot(&snapshot_id) {
                Ok(snapshot) => snapshot,
                Err(Error::SnapshotExpired) => {
                    self.db
                        .execute("UPDATE initial_transfers SET expired=1 WHERE id=?1", [id])?;
                    return Err(Error::SnapshotExpired);
                }
                Err(error) => return Err(error),
            };
            if snapshot.id != snapshot_id
                || snapshot.vault_id != binding.vault_id
                || snapshot.cursor.epoch != binding.epoch
            {
                return Err(Error::Binding);
            }
            self.db.execute(
                "UPDATE initial_transfers SET snapshot_json=?2 WHERE id=?1",
                params![id, json(&snapshot)?],
            )?;
            let receiving = (|| {
                let mut offset = 0;
                let mut directories = BTreeMap::new();
                let mut ids = BTreeSet::new();
                let mut paths = BTreeSet::new();
                let mut total = 0u64;
                loop {
                    let page = remote.page(&snapshot.id, offset)?;
                    page.validate().map_err(|_| Error::Invalid)?;
                    if page.snapshot != snapshot || page.offset != offset {
                        return Err(Error::Invalid);
                    }
                    for directory in page.directories {
                        if directories
                            .insert(directory.path.as_str().to_owned(), directory)
                            .is_some()
                        {
                            return Err(Error::Invalid);
                        }
                        offset += 1;
                    }
                    for state in page.files {
                        if let FileState::Deleted { file_id, .. } = &state {
                            if !ids.insert(file_id.clone()) {
                                return Err(Error::Invalid);
                            }
                            self.db.execute("INSERT INTO initial_files VALUES(?1,?2,?3,?4,NULL) ON CONFLICT(transfer_id,file_id) DO UPDATE SET state_json=excluded.state_json,bytes=NULL",params![id,offset,file_id.as_str(),json(&state)?])?;
                            offset += 1;
                            continue;
                        }
                        let (path, _, length) = fields(&state)?;
                        if !ids.insert(state.file_id().clone()) || !paths.insert(path.clone()) {
                            return Err(Error::Invalid);
                        }
                        total += u64::from(length);
                        let previous:Option<(String,Option<Vec<u8>>)>=self.db.query_row("SELECT state_json,bytes FROM initial_files WHERE transfer_id=?1 AND file_id=?2",params![id,state.file_id().as_str()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
                        if let Some((before, Some(bytes))) = previous {
                            if decode::<FileState>(&before)? != state {
                                return Err(Error::Invalid);
                            }
                            verified(&state, &bytes)?;
                        } else {
                            let bytes = remote.content(&snapshot.id, state.file_id())?;
                            verified(&state, &bytes)?;
                            self.db.execute("INSERT INTO initial_files VALUES(?1,?2,?3,?4,?5) ON CONFLICT(transfer_id,file_id) DO UPDATE SET state_json=excluded.state_json,bytes=excluded.bytes",params![id,offset,state.file_id().as_str(),json(&state)?,bytes])?;
                        }
                        offset += 1;
                    }
                    if !page.has_more {
                        break;
                    }
                }
                if offset != snapshot.file_count + snapshot.directory_count
                    || directories.len() != snapshot.directory_count as usize
                    || total != snapshot.byte_length
                {
                    return Err(Error::Invalid);
                }
                let tx = self.db.transaction()?;
                tx.execute(
                    "UPDATE initial_transfers SET namespace_version=?2 WHERE id=?1",
                    params![id, snapshot.protocol_version],
                )?;
                tx.execute("DELETE FROM initial_directories WHERE transfer_id=?1", [id])?;
                for directory in directories.values() {
                    tx.execute(
                        "INSERT INTO initial_directories VALUES(?1,?2,?3)",
                        params![id, directory.path.as_str(), json(directory)?],
                    )?;
                }
                tx.execute("UPDATE initial_transfers SET cached=1,release_pending=1,cursor_json=?2 WHERE id=?1",params![id,json(&snapshot.cursor)?])?;
                tx.commit()?;
                Ok(())
            })();
            if matches!(receiving, Err(Error::SnapshotExpired)) {
                self.db
                    .execute("UPDATE initial_transfers SET expired=1 WHERE id=?1", [id])?;
            }
            receiving?;
            self.release_initial(id, &snapshot.id, remote);
        }
        let mut cursor = self.initial_cursor(id)?.ok_or(Error::Invalid)?;
        let mut through = None;
        loop {
            let page = remote.journal(&JournalRequest {
                vault_id: binding.vault_id.clone(),
                after: cursor.clone(),
                through: through.clone(),
                limit: 100,
            })?;
            encode_json(&Envelope {
                protocol_version: PROTOCOL_VERSION,
                message: Message::JournalPage(page.clone()),
            })
            .map_err(|_| Error::Invalid)?;
            if page.vault_id != binding.vault_id
                || page.after != cursor
                || page.groups.len() > 100
                || through.as_ref().is_some_and(|f| f != &page.through)
            {
                return Err(Error::Binding);
            }
            through = Some(page.through.clone());
            for group in page.groups {
                let mut sizes = self
                    .initial_states(id)?
                    .into_iter()
                    .filter_map(|s| match s {
                        FileState::Live {
                            file_id,
                            byte_length,
                            ..
                        } => Some((file_id, u64::from(byte_length))),
                        _ => None,
                    })
                    .collect::<BTreeMap<_, _>>();
                let mut group_bytes = 0u64;
                for state in &group.files {
                    match state {
                        FileState::Live {
                            file_id,
                            byte_length,
                            ..
                        } => {
                            sizes.insert(file_id.clone(), u64::from(*byte_length));
                            group_bytes += u64::from(*byte_length);
                        }
                        FileState::Deleted { file_id, .. } => {
                            sizes.remove(file_id);
                        }
                    }
                }
                if sizes.len() > 16384
                    || sizes.values().sum::<u64>() > 512 * 1024 * 1024
                    || group_bytes > 128 * 1024 * 1024
                {
                    return Err(Error::Invalid);
                }
                // Bytes remain private until the complete group and its cursor commit together.
                let mut pending = Vec::new();
                for state in group.files {
                    let bytes = match &state {
                        FileState::Deleted { .. } => None,
                        FileState::Live { revision, .. } => {
                            let bytes = remote.revision(state.file_id(), revision)?;
                            verified(&state, &bytes)?;
                            Some(bytes)
                        }
                    };
                    pending.push((state, bytes));
                }
                let tx = self.db.transaction()?;
                for directory in &group.directories {
                    tx.execute("INSERT INTO initial_directories VALUES(?1,?2,?3) ON CONFLICT(transfer_id,path) DO UPDATE SET json=excluded.json",params![id,directory.path.as_str(),json(directory)?])?;
                }
                for (state, bytes) in pending {
                    let position:i64=tx.query_row("SELECT coalesce(max(position)+1,0) FROM initial_files WHERE transfer_id=?1",[id],|r|r.get(0))?;
                    tx.execute("INSERT INTO initial_files VALUES(?1,?2,?3,?4,?5) ON CONFLICT(transfer_id,file_id) DO UPDATE SET state_json=excluded.state_json,bytes=excluded.bytes",params![id,position,state.file_id().as_str(),json(&state)?,bytes])?;
                }
                tx.execute(
                    "UPDATE initial_transfers SET cursor_json=?2 WHERE id=?1",
                    params![id, json(&group.cursor)?],
                )?;
                tx.commit()?;
            }
            cursor = page.next;
            if !page.has_more {
                return Ok(cursor);
            }
        }
    }
    pub fn initial_published_vault(&self, id: &str) -> Result<Option<Vault>> {
        let (path, identity): (Option<String>, Option<String>) = self.db.query_row(
            "SELECT output_path,output_identity FROM initial_transfers WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let (Some(path), Some(identity)) = (path, identity) else {
            return Ok(None);
        };
        if !Path::new(&path).exists() {
            return Ok(None);
        }
        let vault = Vault::open(Path::new(&path))?;
        if vault.directory_identity()? != identity {
            return Err(Error::Binding);
        }
        let states = self.initial_states(id)?;
        let expected = states
            .iter()
            .filter(|s| matches!(s, FileState::Live { .. }))
            .count();
        if vault
            .transfer_inventory()?
            .values()
            .filter(|s| matches!(s, Stamp::File { .. }))
            .count()
            != expected
        {
            return Err(Error::Binding);
        }
        for state in states {
            if let FileState::Live { ref path, .. } = state {
                let bytes = vault.read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES))?;
                verified(&state, &bytes)?;
            }
        }
        let expected_directories = self
            .initial_directory_states(id)?
            .into_iter()
            .filter(|s| !s.deleted)
            .map(|s| s.path.as_str().to_owned())
            .collect::<BTreeSet<_>>();
        let actual_directories = vault
            .transfer_inventory()?
            .into_iter()
            .filter(|(_, s)| *s == Stamp::Directory)
            .map(|(p, _)| p)
            .collect::<BTreeSet<_>>();
        let namespace_version: u32 = self.db.query_row(
            "SELECT namespace_version FROM initial_transfers WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        if namespace_version == PROTOCOL_VERSION && expected_directories != actual_directories {
            return Err(Error::Binding);
        }
        Ok(Some(vault))
    }
    pub fn stage_initial(
        &self,
        id: &str,
        parent: &Path,
        name: &str,
        remote: &impl Remote,
    ) -> Result<Prepared> {
        remote.check()?;
        let target = aether_core::initial_import::Import::destination(parent, name)?;
        if let Some(vault) = self.initial_published_vault(id)? {
            if vault.root() != target {
                return Err(Error::Binding);
            }
            return Ok(Prepared::Existing(vault));
        }
        let cached: bool = self.db.query_row(
            "SELECT cached FROM initial_transfers WHERE id=?1",
            [id],
            |r| r.get(0),
        )?;
        if !cached || self.initial_cursor(id)?.is_none() {
            return Err(Error::Invalid);
        }
        let states = self.initial_states(id)?;
        let paths = states
            .iter()
            .filter_map(|s| fields(s).ok().map(|(p, _, _)| p.as_str().to_owned()))
            .collect::<Vec<_>>();
        let mut import = aether_core::initial_import::Import::begin(parent, name, &paths)?;
        let mut directories = self
            .initial_directory_states(id)?
            .into_iter()
            .filter(|s| !s.deleted)
            .collect::<Vec<_>>();
        directories.sort_by_key(|s| s.path.as_str().len());
        for directory in directories {
            import.directory(directory.path.as_str())?;
        }
        for state in states {
            if let FileState::Live {
                ref path,
                ref sha256,
                ..
            } = state
            {
                remote.check()?;
                let bytes = self
                    .initial_bytes(id, state.file_id())?
                    .ok_or(Error::Invalid)?;
                verified(&state, &bytes)?;
                import.file(path.as_str(), &bytes, sha256.as_str())?;
            }
        }
        self.db.execute(
            "UPDATE initial_transfers SET output_path=?2,output_identity=?3 WHERE id=?1",
            params![
                id,
                import.target().to_str().ok_or(Error::Invalid)?,
                import.identity()
            ],
        )?;
        Ok(Prepared::Ready(import))
    }
    pub fn publish_initial(
        &self,
        id: &str,
        parent: &Path,
        name: &str,
        remote: &impl Remote,
    ) -> Result<Vault> {
        let prepared = self.stage_initial(id, parent, name, remote)?;
        remote.check()?;
        let vault = prepared.finish()?;
        self.db
            .execute("UPDATE initial_transfers SET complete=1 WHERE id=?1", [id])?;
        Ok(vault)
    }
    pub fn bind_initial_download(
        &mut self,
        id: &str,
        source: &Binding,
        vault: &Vault,
        binding: &Binding,
    ) -> Result<()> {
        self.require(source)?;
        if self.binding(vault)?.as_ref() == Some(binding) {
            let completed: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM initial_transfers WHERE id=?1 AND binding_id=?2 AND output_binding=?3 AND complete=1)", params![id, source.id, binding.id], |r| r.get(0))?;
            return if completed {
                Ok(())
            } else {
                Err(Error::Binding)
            };
        }
        let cursor = self.initial_cursor(id)?.ok_or(Error::Invalid)?;
        let states = self.initial_states(id)?;
        let directories = self.initial_directory_states(id)?;
        let tx = self.db.transaction()?;
        let allowed:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM initial_transfers WHERE id=?1 AND binding_id=?2 AND direction='download' AND cached=1 AND output_path=?3 AND output_identity=?4)",params![id,source.id,binding.local_path,binding.folder_identity],|r|r.get(0))?;
        if !allowed {
            return Err(Error::Binding);
        }
        crate::store::insert_binding(&tx, vault, binding)?;
        crate::records::acknowledge(&tx, binding, &states, &cursor)?;
        crate::namespace::acknowledge_directories(&tx, binding, &directories)?;
        tx.execute(
            "INSERT INTO namespace_cursors SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM initial_transfers WHERE id=?4 AND namespace_version=2)",
            params![binding.id, cursor.epoch.as_str(), cursor.sequence.as_str(),id],
        )?;
        tx.execute(
            "UPDATE initial_transfers SET output_binding=?2,complete=1 WHERE id=?1",
            params![id, binding.id],
        )?;
        tx.commit()?;
        Ok(())
    }
}
