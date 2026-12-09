//! Pinned initial snapshots and bounded immutable upload objects shared by file writes.
use super::{planning::load_state, *};
use aether_core::vault::Vault;

const MAX_SNAPSHOT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SNAPSHOT_FILES: i64 = 16384;
// 16,384 individual file requests need over two hours at 120 requests/minute.
const LEASE_SECONDS: i64 = 4 * 3600;

impl Store {
    pub(crate) fn recover_initial_vaults(&self) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        self.finish_initial_vaults()
    }
    pub(crate) fn finish_initial_vaults(&self) -> Result<()> {
        let db = self.connection()?;
        let ids = db
            .prepare("SELECT vault_id FROM initial_vaults WHERE ready=0")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let files = Vault::open(&self.layout.files)?;
        for id in ids {
            let id: VaultId = scalar(id)?;
            let path = files.resolve(id.as_str(), false)?;
            if !path.exists() {
                files.create_directory_durable(id.as_str())?;
            }
            if !self.vault(&id)?.inventory()?.is_empty() {
                return Err(Error::IntegrityBlocked);
            }
            db.execute(
                "UPDATE initial_vaults SET ready=1 WHERE vault_id=?1",
                [id.as_str()],
            )?;
        }
        Ok(())
    }
    pub fn create_initial_vault(
        &self,
        actor: &Actor,
        id: &VaultId,
        name: &str,
    ) -> Result<crate::access::VaultInfo> {
        if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return invalid();
        }
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        self.finish_initial_vaults()?;
        let mut db = self.connection()?;
        crate::access::active_actor(&db, actor)?;
        let existing: Option<(String,String,String)> = db.query_row("SELECT v.owner_id,i.name,v.epoch FROM vaults v JOIN initial_vaults i ON v.id=i.vault_id WHERE v.id=?1",[id.as_str()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((owner, previous, epoch)) = existing {
            if owner != actor.owner || previous != name {
                return protocol(ProtocolError::Forbidden {});
            }
            return Ok(crate::access::VaultInfo {
                id: id.as_str().into(),
                name: previous,
                epoch,
            });
        }
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM vaults WHERE id=?1)",
            [id.as_str()],
            |r| r.get(0),
        )?;
        let count: i64 = db.query_row(
            "SELECT count(*) FROM vaults WHERE owner_id=?1",
            [&actor.owner],
            |r| r.get(0),
        )?;
        if exists || count >= 256 {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let epoch = crate::auth::random_id("epc")?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO vaults VALUES(?1,?2,?3,?4,0)",
            params![id.as_str(), actor.owner, name, epoch],
        )?;
        tx.execute(
            "INSERT INTO initial_vaults VALUES(?1,?2,?3,0)",
            params![id.as_str(), actor.owner, name],
        )?;
        tx.commit()?;
        drop(db);
        self.finish_initial_vaults()?;
        Ok(crate::access::VaultInfo {
            id: id.as_str().into(),
            name: name.into(),
            epoch,
        })
    }
    pub fn initial_blob(
        &self,
        actor: &Actor,
        vault: &VaultId,
        id: &UploadId,
        hash: &Sha256,
        bytes: &[u8],
    ) -> Result<()> {
        if bytes.len() > MAX_FILE_BYTES as usize || revision(bytes) != hash.as_str() {
            return invalid();
        }
        let _gate = self.read_gate(actor, vault)?;
        let db = self.connection()?;
        db.execute("DELETE FROM initial_blobs WHERE expires_at<=?1", [now()?])?;
        let existing: Option<(String, String, String)> = db
            .query_row(
                "SELECT vault_id,device_id,sha256 FROM initial_blobs WHERE id=?1",
                [id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((v, d, h)) = existing {
            if v != vault.as_str() || d != actor.device || h != hash.as_str() {
                return invalid();
            }
            db.execute(
                "UPDATE initial_blobs SET expires_at=?2 WHERE id=?1",
                params![id.as_str(), now()? + LEASE_SECONDS],
            )?;
            return Ok(());
        }
        let (used, count): (i64, i64) = db.query_row(
            "SELECT coalesce(sum(byte_length),0),count(*) FROM initial_blobs",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if count >= MAX_SNAPSHOT_FILES || used as u64 + bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        self.check_content_quota(&db, bytes.len() as u64)?;
        db.execute(
            "INSERT INTO initial_blobs VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                id.as_str(),
                vault.as_str(),
                actor.device,
                hash.as_str(),
                bytes.len() as i64,
                bytes,
                now()? + LEASE_SECONDS
            ],
        )?;
        Ok(())
    }
    pub fn snapshot(&self, actor: &Actor, vault: &VaultId, id: &SnapshotId) -> Result<Snapshot> {
        let _gate = self.read_gate(actor, vault)?;
        let mut db = self.connection()?;
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM initial_snapshots WHERE id=?1)",
            [id.as_str()],
            |r| r.get(0),
        )?;
        if exists {
            let snapshot = self.snapshot_record(&db, actor, id)?;
            if &snapshot.vault_id != vault {
                return invalid();
            }
            return Ok(snapshot);
        }
        db.execute("DELETE FROM initial_snapshot_files WHERE snapshot_id IN (SELECT id FROM initial_snapshots WHERE expires_at<=?1)",[now()?])?;
        db.execute("DELETE FROM snapshot_directories WHERE snapshot_id IN (SELECT id FROM initial_snapshots WHERE expires_at<=?1)",[now()?])?;
        let active: i64 = db.query_row(
            "SELECT count(*) FROM initial_snapshots WHERE expires_at>?1",
            [now()?],
            |r| r.get(0),
        )?;
        if active >= 4 {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let (epoch, seq): (String, i64) = db.query_row(
            "SELECT epoch,journal_sequence FROM vaults WHERE id=?1",
            [vault.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let ids = db
            .prepare("SELECT id FROM files WHERE vault_id=?1 ORDER BY id LIMIT ?2")?
            .query_map(params![vault.as_str(), MAX_SNAPSHOT_FILES + 1], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if ids.len() > MAX_SNAPSHOT_FILES as usize {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let directories = super::directories::states(&db, vault)?;
        if directories.len() > 16384 {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let retained: u64 = db.query_row(
            "SELECT coalesce(sum(byte_length),0) FROM files WHERE vault_id=?1 AND deleted=0",
            [vault.as_str()],
            |row| crate::storage::db_bytes(row, 0),
        )?;
        self.check_content_quota(&db, retained)?;
        let snapshot = Snapshot {
            protocol_version: PROTOCOL_VERSION,
            directory_count: directories.len() as u32,
            id: id.clone(),
            vault_id: vault.clone(),
            cursor: Cursor {
                epoch: scalar(epoch)?,
                sequence: scalar(seq.to_string())?,
            },
            expires_at: now()? + LEASE_SECONDS,
            file_count: ids.len() as u32,
            byte_length: 0,
        };
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO initial_snapshots(id,vault_id,device_id,epoch,sequence,expires_at,file_count,byte_length,protocol_version) VALUES(?1,?2,?3,?4,?5,?6,?7,0,2)",
            params![
                snapshot.id.as_str(),
                vault.as_str(),
                actor.device,
                snapshot.cursor.epoch.as_str(),
                seq,
                snapshot.expires_at,
                snapshot.file_count
            ],
        )?;
        for state in &directories {
            tx.execute(
                "INSERT INTO snapshot_directories VALUES(?1,?2,?3,?4)",
                params![
                    id.as_str(),
                    state.path.as_str(),
                    state.revision.as_str(),
                    state.deleted
                ],
            )?;
        }
        let folder = self.vault(vault)?;
        let mut total = 0;
        for (index, id) in ids.into_iter().enumerate() {
            let state = load_state(&tx, vault, &scalar(id)?)?.ok_or(Error::Schema)?;
            if matches!(state, FileState::Deleted { .. }) {
                tx.execute(
                    "INSERT INTO initial_snapshot_files VALUES(?1,?2,?3,?4,?5)",
                    params![
                        snapshot.id.as_str(),
                        index as i64,
                        state.file_id().as_str(),
                        serde_json::to_string(&state)?,
                        Vec::<u8>::new()
                    ],
                )?;
                continue;
            }
            let FileState::Live {
                ref sha256,
                byte_length,
                ..
            } = state
            else {
                return Err(Error::Schema);
            };
            total += u64::from(byte_length);
            if total > MAX_SNAPSHOT_BYTES {
                return protocol(ProtocolError::QuotaExceeded {});
            }
            let bytes = folder.read_bytes(state_path(&state), u64::from(MAX_FILE_BYTES))?;
            if bytes.len() != byte_length as usize || revision(&bytes) != sha256.as_str() {
                return Err(Error::IntegrityBlocked);
            }
            tx.execute(
                "INSERT INTO initial_snapshot_files VALUES(?1,?2,?3,?4,?5)",
                params![
                    snapshot.id.as_str(),
                    index as i64,
                    state.file_id().as_str(),
                    serde_json::to_string(&state)?,
                    bytes
                ],
            )?;
        }
        tx.execute(
            "UPDATE initial_snapshots SET byte_length=?2 WHERE id=?1",
            params![snapshot.id.as_str(), total as i64],
        )?;
        tx.commit()?;
        Ok(Snapshot {
            byte_length: total,
            ..snapshot
        })
    }
    fn snapshot_record(&self, db: &Connection, actor: &Actor, id: &SnapshotId) -> Result<Snapshot> {
        let row:Option<(String,String,String,i64,i64,u32,u64)>=db.query_row("SELECT vault_id,device_id,epoch,sequence,expires_at,file_count,byte_length FROM initial_snapshots WHERE id=?1 AND device_id=?2 AND vault_id IN (SELECT id FROM vaults WHERE owner_id=?3)",params![id.as_str(),actor.device,actor.owner],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get::<_,i64>(6)? as u64))).optional()?;
        let Some((vault, device, epoch, seq, expires, file_count, byte_length)) = row else {
            return protocol(ProtocolError::NotFound {});
        };
        let vault = scalar(vault)?;
        authorize(db, actor, &vault)?;
        if device != actor.device {
            return protocol(ProtocolError::NotFound {});
        }
        let current: String = db.query_row(
            "SELECT epoch FROM vaults WHERE id=?1",
            [vault.as_str()],
            |r| r.get(0),
        )?;
        if expires <= now()? || current != epoch {
            return Err(Error::SnapshotExpired);
        }
        Ok(Snapshot {
            directory_count: db.query_row(
                "SELECT count(*) FROM snapshot_directories WHERE snapshot_id=?1",
                [id.as_str()],
                |r| r.get(0),
            )?,
            protocol_version: db.query_row(
                "SELECT protocol_version FROM initial_snapshots WHERE id=?1",
                [id.as_str()],
                |r| r.get(0),
            )?,
            id: id.clone(),
            vault_id: vault,
            cursor: Cursor {
                epoch: scalar(epoch)?,
                sequence: scalar(seq.to_string())?,
            },
            expires_at: expires,
            file_count,
            byte_length,
        })
    }
    pub fn release_snapshot(&self, actor: &Actor, id: &SnapshotId) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let mut db = self.connection()?;
        match self.snapshot_record(&db, actor, id) {
            Ok(_) | Err(Error::SnapshotExpired) => {}
            Err(error) => return Err(error),
        }
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM initial_snapshot_files WHERE snapshot_id=?1",
            [id.as_str()],
        )?;
        tx.execute(
            "DELETE FROM snapshot_directories WHERE snapshot_id=?1",
            [id.as_str()],
        )?;
        tx.execute(
            "UPDATE initial_snapshots SET expires_at=0 WHERE id=?1",
            [id.as_str()],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn snapshot_page(
        &self,
        actor: &Actor,
        id: &SnapshotId,
        offset: u32,
    ) -> Result<SnapshotPage> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let db = self.connection()?;
        let snapshot = self.snapshot_record(&db, actor, id)?;
        if offset > snapshot.file_count + snapshot.directory_count {
            return invalid();
        }
        let rows=db.prepare("SELECT state_json FROM initial_snapshot_files WHERE snapshot_id=?1 AND position>=?2 ORDER BY position LIMIT 128")?.query_map(params![id.as_str(),offset],|r|r.get::<_,String>(0))?.collect::<std::result::Result<Vec<_>,_>>()?;
        let files = rows
            .into_iter()
            .map(|s| serde_json::from_str(&s))
            .collect::<std::result::Result<Vec<FileState>, _>>()?;
        let directories = db.prepare("SELECT path,revision,deleted FROM snapshot_directories WHERE snapshot_id=?1 ORDER BY path LIMIT ?2 OFFSET ?3")?
            .query_map(params![id.as_str(),(128-files.len()) as u32,offset.saturating_sub(snapshot.file_count)],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?.into_iter().map(|(path,rev,deleted)|Ok(DirectoryState{path:scalar(path)?,revision:scalar(rev.to_string())?,deleted})).collect::<Result<Vec<_>>>()?;
        let has_more = offset + files.len() as u32 + (directories.len() as u32)
            < snapshot.file_count + snapshot.directory_count;
        let page = SnapshotPage {
            directories,
            snapshot,
            offset,
            files,
            has_more,
        };
        page.validate().map_err(|_| Error::Schema)?;
        Ok(page)
    }
    pub fn snapshot_content(
        &self,
        actor: &Actor,
        id: &SnapshotId,
        file: &FileId,
    ) -> Result<Vec<u8>> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let db = self.connection()?;
        self.snapshot_record(&db, actor, id)?;
        let row:Option<(String,Vec<u8>)>=db.query_row("SELECT state_json,bytes FROM initial_snapshot_files WHERE snapshot_id=?1 AND file_id=?2",params![id.as_str(),file.as_str()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let (json, bytes) = row.ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
        let state: FileState = serde_json::from_str(&json)?;
        if !matches!(state, FileState::Live {sha256,byte_length,..} if revision(&bytes)==sha256.as_str() && bytes.len()==byte_length as usize)
        {
            return Err(Error::IntegrityBlocked);
        }
        Ok(bytes)
    }
}
