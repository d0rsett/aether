use crate::{Error, Result};
use rusqlite::Connection;

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_access.sql"),
    include_str!("../migrations/002_vaults.sql"),
    include_str!("../migrations/003_writes.sql"),
    include_str!("../migrations/004_sessions.sql"),
    include_str!("../migrations/005_initial.sql"),
    include_str!("../migrations/006_directories.sql"),
];
pub const SCHEMA_VERSION: usize = MIGRATIONS.len();

pub fn migrate(db: &mut Connection) -> Result<()> {
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "synchronous", "FULL")?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    if mode != "wal" && mode != "memory" {
        return Err(Error::Schema);
    }
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < 0 || version > SCHEMA_VERSION as i64 {
        return Err(Error::Schema);
    }
    let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')",[],|r|r.get(0))?;
    if !exists {
        let tables: i64 = db.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;
        if tables != 0 || version != 0 {
            return Err(Error::Schema);
        }
        db.execute_batch(
            "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL)",
        )?;
    }
    verify_recorded(db)?;
    for (index, sql) in MIGRATIONS
        .iter()
        .enumerate()
        .skip(usize::try_from(version).map_err(|_| Error::Schema)?)
    {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO schema_migrations VALUES (?1,?2)",
            rusqlite::params![
                i64::try_from(index + 1).map_err(|_| Error::Schema)?,
                aether_core::files::revision(sql.as_bytes())
            ],
        )?;
        tx.pragma_update(
            None,
            "user_version",
            i64::try_from(index + 1).map_err(|_| Error::Schema)?,
        )?;
        tx.commit()?;
    }
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        return Err(Error::Schema);
    }
    let violations: i64 =
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })?;
    if violations != 0 {
        return Err(Error::Schema);
    }
    Ok(())
}

/// Read-only verification shared by startup and backup validation.
pub(crate) fn verify_recorded(db: &Connection) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version < 0 || version > SCHEMA_VERSION as i64 {
        return Err(Error::Schema);
    }
    let recorded: Vec<(i64, String)> = db
        .prepare("SELECT version,checksum FROM schema_migrations ORDER BY version")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<std::result::Result<_, _>>()?;
    if recorded.len() as i64 != version {
        return Err(Error::Schema);
    }
    for (index, (version, checksum)) in recorded.iter().enumerate() {
        if *version != (index + 1) as i64
            || *checksum != aether_core::files::revision(MIGRATIONS[index].as_bytes())
        {
            return Err(Error::Schema);
        }
    }
    Ok(())
}
