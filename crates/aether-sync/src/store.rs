use crate::{Binding, Error, Result};
use aether_core::vault::Vault;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::{path::Path, time::Duration};

pub struct Store {
    pub(crate) db: Connection,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        // The host chooses an app-data path, never a path supplied by web content.
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: u32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > 13 {
            return Err(Error::Schema);
        }
        if version == 0 {
            tx.execute_batch(include_str!("schema.sql"))?;
            tx.pragma_update(None, "user_version", 1)?;
        }
        if version < 2 {
            tx.execute_batch(include_str!("initial.sql"))?;
            tx.pragma_update(None, "user_version", 2)?;
        }
        if version < 3 {
            tx.execute_batch(include_str!("saves.sql"))?;
            tx.pragma_update(None, "user_version", 3)?;
        }
        if version < 4 {
            tx.execute_batch(include_str!("notes.sql"))?;
            tx.pragma_update(None, "user_version", 4)?;
        }
        if version < 5 {
            tx.execute_batch(include_str!("queue.sql"))?;
            tx.pragma_update(None, "user_version", 5)?;
        }
        if version < 6 {
            tx.execute_batch(include_str!("reconcile.sql"))?;
            tx.pragma_update(None, "user_version", 6)?;
        }
        if version < 7 {
            tx.execute_batch(include_str!("reconcile-snapshots.sql"))?;
            tx.pragma_update(None, "user_version", 7)?;
        }
        if version < 8 {
            tx.execute_batch(include_str!("reconcile-apply.sql"))?;
            tx.pragma_update(None, "user_version", 8)?;
        }
        if version < 9 {
            tx.execute_batch(include_str!("connection.sql"))?;
            tx.pragma_update(None, "user_version", 9)?;
        }
        if version < 10 {
            tx.execute_batch(include_str!("note-bases.sql"))?;
            tx.pragma_update(None, "user_version", 10)?;
        }
        if version < 11 {
            tx.execute_batch(include_str!("merge-drafts.sql"))?;
            tx.pragma_update(None, "user_version", 11)?;
        }
        if version < 12 {
            tx.execute_batch(include_str!("attachments.sql"))?;
            tx.pragma_update(None, "user_version", 12)?;
        }
        if version < 13 {
            tx.execute_batch(include_str!("namespace.sql"))?;
            tx.pragma_update(None, "user_version", 13)?;
        }
        tx.commit()?;
        Ok(Self { db })
    }
    /// Call once during host startup, before starting any exchange workers.
    pub fn recover_sends(&self) -> Result<()> {
        self.db
            .execute("UPDATE queue SET state='unknown' WHERE state='sending'", [])?;
        Ok(())
    }
    pub fn binding(&self, vault: &Vault) -> Result<Option<Binding>> {
        let json: Option<String> = self
            .db
            .query_row(
                "SELECT json FROM bindings WHERE local_path=?1 AND folder_identity=?2 AND connected=1",
                params![vault.info().id, vault.directory_identity().map_err(|_| Error::Binding)?],
                |r| r.get(0),
            )
            .optional()?;
        json.map(|s| serde_json::from_str(&s).map_err(|_| Error::Invalid))
            .transpose()
    }
    pub fn bind(&mut self, vault: &Vault, binding: &Binding) -> Result<()> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        insert_binding(&tx, vault, binding)?;
        tx.commit()?;
        Ok(())
    }
    pub fn disconnect(&mut self, binding: &Binding) -> Result<()> {
        let before = serde_json::to_string(binding).map_err(|_| Error::Invalid)?;
        let mut disconnected = binding.clone();
        disconnected.connected = false;
        let changed = self.db.execute(
            "UPDATE bindings SET connected=0,json=?2 WHERE id=?1 AND connected=1 AND json=?3",
            params![
                binding.id,
                serde_json::to_string(&disconnected).map_err(|_| Error::Invalid)?,
                before
            ],
        )?;
        if changed != 1 {
            return Err(Error::Binding);
        }
        // Disable exactly the selected binding even if its folder moves during credential cleanup.
        Ok(())
    }
    pub(crate) fn require(&self, binding: &Binding) -> Result<()> {
        let vault = Vault::open(Path::new(&binding.local_path)).map_err(|_| Error::Binding)?;
        if vault.info().id != binding.local_path
            || vault.directory_identity().map_err(|_| Error::Binding)? != binding.folder_identity
        {
            return Err(Error::Binding);
        }
        self.require_saved_binding(binding)
    }
    // Transport completion only updates an existing attempt; a moved folder must
    // not prevent recording an unknown outcome. File work still uses require().
    /// Validate only the saved connection, never authorization for file access.
    pub fn require_saved_binding(&self, binding: &Binding) -> Result<()> {
        let json: Option<String> = self
            .db
            .query_row(
                "SELECT json FROM bindings WHERE id=?1 AND connected=1",
                [&binding.id],
                |r| r.get(0),
            )
            .optional()?;
        if json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Binding>(s).ok())
            .as_ref()
            != Some(binding)
        {
            return Err(Error::Binding);
        }
        Ok(())
    }
    pub fn pending(&self, binding: &Binding) -> Result<u64> {
        self.require(binding)?;
        let count: i64 = self.db.query_row(
            "SELECT count(*) FROM queue q WHERE binding_id=?1 AND state!='confirmed' AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id)",
            [&binding.id],
            |r| r.get(0),
        )?;
        u64::try_from(count).map_err(|_| Error::Invalid)
    }
}

pub(crate) fn insert_binding(db: &Connection, vault: &Vault, binding: &Binding) -> Result<()> {
    if binding.local_path != vault.info().id
        || binding.folder_identity != vault.directory_identity().map_err(|_| Error::Binding)?
        || !binding.connected
        || binding.id.len() != 32
    {
        return Err(Error::Binding);
    }
    let existing: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM bindings WHERE local_path=?1 AND folder_identity=?2 AND connected=1)",
            params![binding.local_path,binding.folder_identity],
            |r| r.get(0),
        )?;
    if existing {
        return Err(Error::Bound);
    }
    db.execute(
        "INSERT INTO bindings(id,local_path,folder_identity,connected,json) VALUES(?1,?2,?3,1,?4)",
        params![
            binding.id,
            binding.local_path,
            binding.folder_identity,
            serde_json::to_string(binding).map_err(|_| Error::Invalid)?
        ],
    )?;
    Ok(())
}
