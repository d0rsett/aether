use crate::{
    auth,
    layout::{check_entry, Layout},
    migrations, Error, Result,
};
use aether_core::{inventory::Stamp, vault::Vault};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs::File,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};

pub struct Store {
    pub(crate) content_quota_bytes: u64,
    pub layout: Layout,
    db: Mutex<Connection>,
    pub(crate) gate: Mutex<()>,
    #[cfg(test)]
    pub(crate) write_hook: Mutex<Option<crate::writes::TestHook>>,
    _writer_lock: File,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrityIssue {
    pub path: String,
    pub reason: &'static str,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrityReport {
    pub consistent: bool,
    pub blocked: bool,
    pub issues: Vec<IntegrityIssue>,
}

pub(crate) fn now() -> Result<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|t| i64::try_from(t.as_secs()).ok())
        .ok_or_else(|| Error::Configuration("System clock is outside the supported range".into()))
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with_quota(path, crate::operations::DEFAULT_CONTENT_QUOTA_BYTES)
    }

    pub fn open_with_quota(path: &Path, content_quota_bytes: u64) -> Result<Self> {
        if !(1..=1024 * 1024 * 1024 * 1024).contains(&content_quota_bytes) {
            return Err(Error::Configuration(
                "Content quota must be 1 byte..1 TiB".into(),
            ));
        }
        let (layout, lock) = Layout::open(path)?;
        let mut db = Connection::open(layout.metadata.join("server.sqlite"))?;
        migrations::migrate(&mut db)?;
        let store = Self {
            content_quota_bytes,
            layout,
            db: Mutex::new(db),
            gate: Mutex::new(()),
            #[cfg(test)]
            write_hook: Mutex::new(None),
            _writer_lock: lock,
        };
        store.recover_initial_vaults()?;
        store.recover_writes()?;
        Ok(store)
    }
    pub(crate) fn connection(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db.lock().map_err(|_| Error::Task)
    }
    pub fn has_owner(&self) -> Result<bool> {
        Ok(self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM owners WHERE singleton=1)",
            [],
            |r| r.get(0),
        )?)
    }
    pub fn require_owner(&self) -> Result<()> {
        if !self.has_owner()? {
            return Err(Error::OwnerRequired);
        }
        Ok(())
    }
    pub fn initialize_owner(&self, username: &str, password: &str) -> Result<String> {
        if self.has_owner()? {
            return Err(Error::AlreadyInitialized);
        }
        if username.is_empty()
            || username.chars().count() > 64
            || username.len() > 256
            || username
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(Error::Configuration(
                "Username must have 1..64 non-whitespace characters".into(),
            ));
        }
        if self.check_integrity(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let phc = auth::hash_password(password)?;
        let id = auth::random_id("own")?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let count: i64 = tx.query_row("SELECT count(*) FROM owners", [], |r| r.get(0))?;
        if count != 0 {
            return Err(Error::AlreadyInitialized);
        }
        tx.execute(
            "INSERT INTO owners VALUES (1,?1,?2,?3,?4)",
            params![id, username, phc, now()?],
        )?;
        tx.commit()?;
        Ok(id)
    }
    pub fn ensure_writable(&self) -> Result<()> {
        self.require_owner()?;
        if self.check_integrity(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        Ok(())
    }

    /// Latches mismatches. Only explicit offline recovery may clear the block,
    /// and only when the saved identities/hashes match again. No file is written.
    pub fn check_integrity(&self, clear: bool) -> Result<IntegrityReport> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        self.check_integrity_locked(clear)
    }

    pub(crate) fn check_integrity_locked(&self, clear: bool) -> Result<IntegrityReport> {
        self.finish_initial_vaults()?;
        let db = self.connection()?;
        let pending: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM write_intent)", [], |r| {
            r.get(0)
        })?;
        if pending {
            return Err(Error::RecoveryRequired);
        }
        let mut issues = Vec::new();
        let mut issue = |path: String, reason| {
            if issues.len() < 100 {
                issues.push(IntegrityIssue { path, reason });
            }
        };
        for entry in std::fs::read_dir(&self.layout.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !matches!(
                name.as_ref(),
                "format.json" | "writer.lock" | "files" | "history" | "uploads" | "metadata"
            ) || check_entry(&entry.path()).is_err()
            {
                issue(name.to_string(), "unexpected_or_unsafe_entry");
            }
        }
        let mut unsafe_layout = false;
        for area in [
            &self.layout.files,
            &self.layout.history,
            &self.layout.uploads,
            &self.layout.metadata,
        ] {
            if check_entry(area).is_err() || !area.is_dir() {
                issue(
                    area.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    "missing_or_unsafe_directory",
                );
                unsafe_layout = true;
            }
        }
        if unsafe_layout {
            return finish_integrity(&db, issues, false);
        }
        let vault_ids: Vec<String> = db
            .prepare("SELECT id FROM vaults ORDER BY id")?
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        for entry in std::fs::read_dir(&self.layout.files)? {
            let entry = entry?;
            if !vault_ids.iter().any(|id| entry.file_name() == id.as_str()) {
                issue(
                    format!("files/{}", entry.file_name().to_string_lossy()),
                    "unregistered_vault_entry",
                );
            }
        }
        for vault in vault_ids {
            if aether_protocol::VaultId::try_from(vault.clone()).is_err() {
                issue("metadata/vaults".into(), "invalid_identity");
                continue;
            }
            let root = self.layout.files.join(&vault);
            let mut expected = BTreeMap::new();
            let directories: Vec<String> = db
                .prepare("SELECT path FROM directories WHERE vault_id=?1")?
                .query_map([&vault], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            for path in directories {
                expected.insert(path, Stamp::Directory);
            }
            let rows: Vec<(String, String, u64)> = db
                .prepare(
                    "SELECT path,sha256,byte_length FROM files WHERE vault_id=?1 AND deleted=0",
                )?
                .query_map([&vault], |r| Ok((r.get(0)?, r.get(1)?, db_bytes(r, 2)?)))?
                .collect::<std::result::Result<_, _>>()?;
            for (path, sha256, bytes) in rows {
                expected.insert(path, Stamp::File { sha256, bytes });
            }
            compare(&root, &format!("files/{vault}"), &expected, &mut issue);
        }
        let history: BTreeMap<String, Stamp> = db
            .prepare("SELECT object_key,sha256,byte_length FROM history_objects")?
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    Stamp::File {
                        sha256: r.get(1)?,
                        bytes: db_bytes(r, 2)?,
                    },
                ))
            })?
            .collect::<std::result::Result<_, _>>()?;
        compare(&self.layout.history, "history", &history, &mut issue);
        let uploads: BTreeMap<String, Stamp> = db
            .prepare("SELECT id,sha256,byte_length FROM uploads WHERE state='ready'")?
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    Stamp::File {
                        sha256: r.get(1)?,
                        bytes: db_bytes(r, 2)?,
                    },
                ))
            })?
            .collect::<std::result::Result<_, _>>()?;
        // Receiving uploads have no runtime producer yet. Stage 7 must coordinate
        // their staged manifests with this audit before exposing upload endpoints.
        compare(&self.layout.uploads, "uploads", &uploads, &mut issue);
        finish_integrity(&db, issues, clear)
    }
}

fn compare(
    root: &Path,
    label: &str,
    expected: &BTreeMap<String, Stamp>,
    issue: &mut impl FnMut(String, &'static str),
) {
    if check_entry(root).is_err() || !root.is_dir() {
        issue(label.into(), "missing_or_unsafe_directory");
        return;
    }
    let actual = match Vault::open(root).and_then(|v| v.inventory()) {
        Ok(actual) => actual,
        Err(_) => {
            issue(label.into(), "unreadable_or_unsafe_inventory");
            return;
        }
    };
    for (path, stamp) in expected {
        match actual.get(path) {
            None => issue(format!("{label}/{path}"), "missing_entry"),
            Some(actual) if actual != stamp => {
                issue(format!("{label}/{path}"), "content_or_type_changed")
            }
            _ => {}
        }
    }
    for path in actual.keys() {
        if !expected.contains_key(path) {
            issue(format!("{label}/{path}"), "unregistered_entry");
        }
    }
}

pub(crate) fn db_bytes(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Integer,
            Box::new(error),
        )
    })
}

fn finish_integrity(
    db: &Connection,
    issues: Vec<IntegrityIssue>,
    clear: bool,
) -> Result<IntegrityReport> {
    let consistent = issues.is_empty();
    db.execute("UPDATE integrity_state SET blocked=CASE WHEN ?1=0 THEN 1 WHEN ?2=1 THEN 0 ELSE blocked END,checked_at=?3 WHERE singleton=1",params![consistent,clear,now()?])?;
    let blocked = db.query_row(
        "SELECT blocked FROM integrity_state WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    Ok(IntegrityReport {
        consistent,
        blocked,
        issues,
    })
}
