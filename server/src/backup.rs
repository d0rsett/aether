//! Offline, verified backups. The data-directory lock and store gate exclude writes.
use crate::{
    auth,
    layout::check_entry,
    migrations,
    storage::{now, Store},
    Error, Result,
};
use aether_core::{files::file_revision, initial_import::Import, inventory::Stamp, vault::Vault};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;
const DATABASE: &str = "data/metadata/server.sqlite";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub format_version: u32,
    pub server_version: String,
    pub protocol_version: u32,
    pub schema_version: usize,
    pub created_at: i64,
    pub entries: BTreeMap<String, Stamp>,
}

fn invalid() -> Error {
    Error::Configuration("Invalid, incomplete, or incompatible backup".into())
}

fn directory(path: &Path) -> Result<Vault> {
    if !path.is_absolute() {
        return Err(invalid());
    }
    for ancestor in path.ancestors() {
        check_entry(ancestor)?;
    }
    Ok(Vault::open(path)?)
}

fn destination(path: &Path, excluded: &Path) -> Result<(PathBuf, String)> {
    let parent = directory(path.parent().ok_or_else(invalid)?)?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(invalid)?
        .to_owned();
    let target = Import::destination(parent.root(), &name)?;
    if target.exists() {
        return Err(Error::Configuration(
            "Destination must be a new absent directory; existing data is never replaced".into(),
        ));
    }
    if target.starts_with(excluded) || excluded.starts_with(&target) {
        return Err(Error::Configuration(
            "Destination must not overlap the source storage directory".into(),
        ));
    }
    Ok((parent.root().to_path_buf(), name))
}

fn copy_entries(
    import: &mut Import,
    source: &Vault,
    entries: &BTreeMap<String, Stamp>,
    prefix: &str,
) -> Result<()> {
    for (path, stamp) in entries {
        let output = path.strip_prefix(prefix).ok_or_else(invalid)?;
        match stamp {
            Stamp::Directory => import.directory(output)?,
            Stamp::File { sha256, bytes } => {
                import.copy_file(output, source, path, sha256, *bytes)?
            }
        }
    }
    Ok(())
}

fn check_database(path: &Path, version: usize) -> Result<()> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let actual: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    let foreign_keys: i64 =
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })?;
    if usize::try_from(actual).ok() != Some(version) || integrity != "ok" || foreign_keys != 0 {
        return Err(invalid());
    }
    migrations::verify_recorded(&db)?;
    Ok(())
}

/// Hashes detect corruption, not a malicious administrator rewriting the manifest.
pub fn verify(path: &Path) -> Result<Manifest> {
    let backup = directory(path)?;
    let bytes = backup.read_bytes("manifest.json", MAX_MANIFEST_BYTES)?;
    let manifest: Manifest = serde_json::from_slice(&bytes)?;
    if manifest.format_version != 1
        || manifest.server_version != env!("CARGO_PKG_VERSION")
        || manifest.protocol_version != aether_protocol::PROTOCOL_VERSION
        || !(1..=migrations::SCHEMA_VERSION).contains(&manifest.schema_version)
    {
        return Err(invalid());
    }
    if !matches!(manifest.entries.get(DATABASE), Some(Stamp::File { .. })) {
        return Err(invalid());
    }
    let mut actual = backup.inventory()?;
    actual.remove("manifest.json");
    if actual != manifest.entries {
        return Err(invalid());
    }
    check_database(&backup.resolve(DATABASE, false)?, manifest.schema_version)?;
    Ok(manifest)
}

impl Store {
    pub fn backup(&self, output: &Path) -> Result<Manifest> {
        self.require_owner()?;
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        if self.check_integrity_locked(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let (parent, name) = destination(output, &self.layout.root)?;
        let source = directory(&self.layout.root)?;
        let mut entries = BTreeMap::new();
        for area in ["files", "history", "uploads"] {
            entries.insert(format!("data/{area}"), Stamp::Directory);
            for (path, stamp) in Vault::open(&self.layout.root.join(area))?.inventory()? {
                entries.insert(format!("data/{area}/{path}"), stamp);
            }
        }
        entries.insert("data".into(), Stamp::Directory);
        entries.insert("data/metadata".into(), Stamp::Directory);
        let marker = source.resolve("format.json", false)?;
        entries.insert(
            "data/format.json".into(),
            Stamp::File {
                sha256: file_revision(&marker)?,
                bytes: std::fs::metadata(marker)?.len(),
            },
        );
        let mut paths: Vec<String> = entries
            .iter()
            .filter_map(|(path, stamp)| matches!(stamp, Stamp::File { .. }).then_some(path.clone()))
            .collect();
        paths.extend([DATABASE.into(), "manifest.json".into()]);
        let mut import = Import::begin(&parent, &name, &paths)?;
        for (path, stamp) in &entries {
            match stamp {
                Stamp::Directory => import.directory(path)?,
                Stamp::File { sha256, bytes } => import.copy_file(
                    path,
                    &source,
                    path.strip_prefix("data/").ok_or_else(invalid)?,
                    sha256,
                    *bytes,
                )?,
            }
        }
        let database = import.generated_path(DATABASE)?;
        // SQLite reads committed WAL content. Raw copying server.sqlite alone is unsafe.
        self.connection()?
            .execute("VACUUM INTO ?1", [database.to_str().ok_or_else(invalid)?])?;
        check_database(&database, migrations::SCHEMA_VERSION)?;
        import.record_generated(DATABASE)?;
        entries.insert(
            DATABASE.into(),
            Stamp::File {
                sha256: file_revision(&database)?,
                bytes: std::fs::metadata(&database)?.len(),
            },
        );
        let manifest = Manifest {
            format_version: 1,
            server_version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: aether_protocol::PROTOCOL_VERSION,
            schema_version: migrations::SCHEMA_VERSION,
            created_at: now()?,
            entries,
        };
        let json = serde_json::to_vec_pretty(&manifest)?;
        if json.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(invalid());
        }
        import.file("manifest.json", &json, &aether_core::files::revision(&json))?;
        if self.check_integrity_locked(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let published = import.finish()?;
        verify(published.root())
    }

    pub fn export_vault(&self, vault: &aether_protocol::VaultId, output: &Path) -> Result<()> {
        self.require_owner()?;
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        if self.check_integrity_locked(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let exists: bool = self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM vaults WHERE id=?1)",
            [vault.as_str()],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(invalid());
        }
        let (parent, name) = destination(output, &self.layout.root)?;
        let source = Vault::open(&self.layout.files.join(vault.as_str()))?;
        let entries = source.inventory()?;
        let paths = entries
            .iter()
            .filter_map(|(path, stamp)| matches!(stamp, Stamp::File { .. }).then_some(path.clone()))
            .collect::<Vec<_>>();
        let mut import = Import::begin(&parent, &name, &paths)?;
        copy_entries(&mut import, &source, &entries, "")?;
        if source.inventory()? != entries {
            return Err(Error::IntegrityBlocked);
        }
        let published = import.finish()?;
        if published.inventory()? != entries {
            return Err(Error::IntegrityBlocked);
        }
        Ok(())
    }
}

/// Restore to a new directory. Existing data and the backup itself are immutable.
/// Preserving native credentials requires an explicit administrative choice.
pub fn restore(source: &Path, output: &Path, preserve_devices: bool) -> Result<()> {
    let manifest = verify(source)?;
    let backup = directory(source)?;
    let (parent, name) = destination(output, backup.root())?;
    let entries: BTreeMap<_, _> = manifest
        .entries
        .iter()
        .filter(|(path, _)| path.as_str() != "data")
        .map(|(path, stamp)| (path.clone(), stamp.clone()))
        .collect();
    let mut paths = entries
        .iter()
        .filter(|(_, stamp)| matches!(stamp, Stamp::File { .. }))
        .map(|(path, _)| path.strip_prefix("data/").map(str::to_owned))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(invalid)?;
    paths.push("writer.lock".into());
    let mut import = Import::begin(&parent, &name, &paths)?;
    copy_entries(&mut import, &backup, &entries, "data/")?;
    let lock = import.generated_path("writer.lock")?;
    let root = lock.parent().ok_or_else(invalid)?;
    {
        let restored = Store::open(root)?;
        restored.require_owner()?;
        if restored.check_integrity(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let mut db = restored.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let vaults = tx
            .prepare("SELECT id FROM vaults")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for vault in vaults {
            tx.execute(
                "UPDATE vaults SET epoch=?2,journal_sequence=0 WHERE id=?1",
                rusqlite::params![vault, auth::random_id("epc")?],
            )?;
        }
        tx.execute(
            "UPDATE browser_sessions SET revoked_at=coalesce(revoked_at,?1)",
            [now()?],
        )?;
        tx.execute("UPDATE devices SET revoked_at=coalesce(revoked_at,?1) WHERE id IN (SELECT device_id FROM browser_sessions)", [now()?])?;
        if !preserve_devices {
            tx.execute(
                "UPDATE devices SET revoked_at=coalesce(revoked_at,?1)",
                [now()?],
            )?;
        }
        tx.execute("DELETE FROM initial_snapshot_files", [])?;
        tx.execute("DELETE FROM snapshot_directories", [])?;
        tx.execute("UPDATE initial_snapshots SET expires_at=0", [])?;
        tx.execute("DELETE FROM initial_blobs", [])?;
        tx.commit()?;
        drop(db);
        if restored.check_integrity(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
    }
    import.record_generated("writer.lock")?;
    // Detect backup mutation during copying before the restored tree is exposed.
    verify(source)?;
    import.finish()?;
    Ok(())
}
