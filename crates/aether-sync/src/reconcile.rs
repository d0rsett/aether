//! Observational reconciliation of saved files. Never writes an original or a draft.
mod apply;
mod epoch;
mod snapshot;
use crate::{records::Base, Binding, Error, Result, Store};
use aether_core::{files::revision, inventory::SavedFile, vault::Vault};
use aether_protocol::{FileState, MAX_FILE_BYTES};
pub use apply::{PublishedNote, ReconciliationIssue, ReconciliationProgress};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
pub use snapshot::ReconciliationSnapshot;
use std::collections::BTreeSet;

pub const QUIET_INTERVAL_MS: i64 = 1500;

pub(crate) fn mapping_held(
    db: &rusqlite::Connection,
    binding: &Binding,
    file: &aether_protocol::FileId,
) -> Result<bool> {
    Ok(mapping_hold(db, binding, file)?.is_some() || crate::namespace::held(db, binding, file)?)
}

pub(crate) fn mapping_hold(
    db: &rusqlite::Connection,
    binding: &Binding,
    file: &aether_protocol::FileId,
) -> Result<Option<String>> {
    let row: Option<(String, Option<String>)> = db.query_row("SELECT r.id,p.issue FROM reconciliation_progress p JOIN reconciliation_runs r ON r.id=p.run_id JOIN reconciliation_adoptions a ON a.run_id=r.id WHERE r.binding_id=?1 AND p.file_id=?2 AND p.done=1 AND r.expired=0 AND (r.source_json=?3 OR a.binding_json=?3) ORDER BY r.rowid DESC LIMIT 1", params![binding.id,file.as_str(),serde_json::to_string(binding).map_err(|_|Error::Invalid)?], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
    Ok(row.and_then(|(id, issue)| issue.map(|_| id)))
}

// The historical table names also cover unsupported same-epoch mappings.
pub(crate) fn hold_file(
    db: &rusqlite::Connection,
    binding: &Binding,
    run: &str,
    file: &aether_protocol::FileId,
) -> Result<()> {
    db.execute("INSERT OR IGNORE INTO epoch_held_operations SELECT DISTINCT q.binding_id,q.operation_id,?3 FROM queue q,json_each(q.body,'$.message.changes') c WHERE q.binding_id=?1 AND q.state!='confirmed' AND json_extract(c.value,'$.fileId')=?2",params![binding.id,file.as_str(),run])?;
    db.execute("INSERT OR IGNORE INTO epoch_held_saves SELECT id,?3 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain')",params![binding.id,file.as_str(),run])?;
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    #[serde(skip)]
    pub binding: Option<Binding>,
    pub captured: u64,
    pub settling: u64,
    pub issues: Vec<ScanIssue>,
}
impl Scan {
    pub fn append(&mut self, next: Scan) {
        self.captured += next.captured;
        self.settling += next.settling;
        self.issues.extend(next.issues);
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanIssue {
    pub path: String,
    pub kind: ScanIssueKind,
}
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScanIssueKind {
    Missing,
    Unreadable,
    Untracked,
    Unsupported,
    Ambiguous,
}

pub struct ScanFile {
    base: Base,
    ambiguous: bool,
}
enum Observation {
    Ignore,
    Issue(ScanIssueKind),
    Settling,
    File {
        saved: SavedFile,
        hash: String,
        fingerprint: String,
    },
}
/// Observation tokens belong to the Store handle that prepared them. No network
/// or original-file write occurs between observation and the metadata commit.
pub struct ObservedFile {
    file: ScanFile,
    version: (i64, u64),
    observation: Observation,
    observed_at: i64,
}

fn markdown(path: &str) -> bool {
    let path = path.to_lowercase();
    path.ends_with(".md") || path.ends_with(".markdown")
}
fn observe(vault: &Vault, file: &ScanFile) -> Observation {
    let FileState::Live { path, sha256, .. } = &file.base.file else {
        return Observation::Ignore;
    };
    if file.ambiguous {
        return Observation::Issue(ScanIssueKind::Ambiguous);
    }
    let saved = match vault.observe_saved_file(path.as_str(), u64::from(MAX_FILE_BYTES)) {
        Ok(Some(saved)) => saved,
        Ok(None) => return Observation::Issue(ScanIssueKind::Missing),
        Err(aether_core::Error::Conflict) => return Observation::Settling,
        Err(_) => return Observation::Issue(ScanIssueKind::Unreadable),
    };
    let hash = revision(&saved.bytes);
    if !markdown(path.as_str()) || std::str::from_utf8(&saved.bytes).is_err() {
        return if hash == sha256.as_str() {
            Observation::Ignore
        } else {
            Observation::Issue(ScanIssueKind::Unsupported)
        };
    }
    let Ok(modified) = saved.modified.duration_since(std::time::UNIX_EPOCH) else {
        return Observation::Issue(ScanIssueKind::Unreadable);
    };
    let fingerprint = format!("{hash}:{}", modified.as_nanos());
    // Both reads are outside the host's active-vault guard. The durable quiet
    // window is checked at commit, and intervening local commits invalidate it.
    match vault.observe_saved_file(path.as_str(), u64::from(MAX_FILE_BYTES)) {
        Ok(Some(check)) if check == saved => Observation::File {
            saved,
            hash,
            fingerprint,
        },
        _ => Observation::Settling,
    }
}
impl Store {
    pub fn note_exchange_supported(&self, binding: &Binding, path: &str) -> Result<bool> {
        let base = match self.note_base(binding, path) {
            Ok(base) => base,
            Err(Error::Binding) => return Ok(false),
            Err(error) => return Err(error),
        };
        Ok(!mapping_held(&self.db, binding, base.file.file_id())?)
    }
    /// Unknown local paths remain local and visible. Do not invent server IDs
    /// or infer a rename from matching display names or bytes.
    pub fn scan_untracked_files(&self, vault: &Vault, binding: &Binding) -> Result<Scan> {
        if self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let known: BTreeSet<_> = self
            .bases(binding)?
            .into_iter()
            .filter_map(|base| match base.file {
                FileState::Live { path, .. } => Some(path.as_str().to_lowercase()),
                _ => None,
            })
            .collect();
        let mut scan = Scan::default();
        let found = vault.transfer_paths();
        for path in found.unavailable {
            scan.issues.push(ScanIssue {
                path,
                kind: ScanIssueKind::Unreadable,
            });
        }
        for path in found.paths {
            if !known.contains(&path.to_lowercase()) {
                scan.issues.push(ScanIssue {
                    path,
                    kind: ScanIssueKind::Untracked,
                });
            }
        }
        Ok(scan)
    }
    fn scan_version(&self) -> Result<(i64, u64)> {
        Ok((
            self.db
                .query_row("PRAGMA data_version", [], |row| row.get(0))?,
            self.db.total_changes(),
        ))
    }
    pub fn saved_scan_plan(&self, binding: &Binding) -> Result<Vec<ScanFile>> {
        let bases = self.bases(binding)?;
        let mut paths = BTreeSet::new();
        let duplicates: BTreeSet<_> = bases
            .iter()
            .filter_map(|base| match &base.file {
                FileState::Live { path, .. } if !paths.insert(path.as_str().to_lowercase()) => {
                    Some(path.as_str().to_lowercase())
                }
                _ => None,
            })
            .collect();
        Ok(bases.into_iter().map(|base| {
            let ambiguous = matches!(&base.file, FileState::Live {path,..} if duplicates.contains(&path.as_str().to_lowercase()));
            ScanFile { base, ambiguous }
        }).collect())
    }
    /// Performs potentially slow cloud/filesystem reads without the host's guard.
    /// The caller checks generation/binding again when committing this token.
    pub fn observe_scan_file(&self, vault: &Vault, file: ScanFile) -> Result<ObservedFile> {
        self.observe_scan_file_clock(vault, file, crate::queue::now_ms)
    }
    pub fn observe_scan_file_at(
        &self,
        vault: &Vault,
        file: ScanFile,
        now: i64,
    ) -> Result<ObservedFile> {
        self.observe_scan_file_clock(vault, file, || Ok(now))
    }
    fn observe_scan_file_clock(
        &self,
        vault: &Vault,
        file: ScanFile,
        clock: impl FnOnce() -> Result<i64>,
    ) -> Result<ObservedFile> {
        let version = self.scan_version()?;
        let observation = observe(vault, &file);
        Ok(ObservedFile {
            file,
            version,
            observation,
            observed_at: clock()?,
        })
    }
    /// Hold the active-vault guard only for this bounded per-file metadata commit.
    /// No original-file reads/hashes occur here. All metadata transitions during
    /// the unlocked observation invalidate its token, including same-handle writes.
    pub fn commit_scan_file(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        observed: ObservedFile,
    ) -> Result<Scan> {
        // All guards and the consuming observation update share one write lock,
        // including competing processes using this application profile.
        self.require(binding)?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_saved_binding(binding)?;
        let result = self.commit_scan_file_inner(vault, binding, observed)?;
        tx.commit()?;
        Ok(result)
    }
    fn commit_scan_file_inner(
        &self,
        vault: &Vault,
        binding: &Binding,
        observed: ObservedFile,
    ) -> Result<Scan> {
        let now = observed.observed_at;
        if now < 0 || self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        let mut scan = Scan::default();
        if self.scan_version()? != observed.version {
            scan.settling = 1;
            return Ok(scan);
        }
        let FileState::Live {
            file_id,
            path,
            sha256,
            ..
        } = &observed.file.base.file
        else {
            return Ok(scan);
        };
        let publishing: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='prepared') OR EXISTS(SELECT 1 FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND state='prepared') OR EXISTS(SELECT 1 FROM local_resolutions r JOIN local_saves s ON s.id=r.job_id WHERE s.binding_id=?1 AND s.file_id=?2 AND r.state='prepared')",
            params![binding.id,file_id.as_str()], |row| row.get(0),
        )?;
        let base: Option<String> = self
            .db
            .query_row(
                "SELECT json FROM bases WHERE binding_id=?1 AND file_id=?2",
                params![binding.id, file_id.as_str()],
                |row| row.get(0),
            )
            .optional()?;
        let base: Option<Base> = base
            .map(|json| serde_json::from_str(&json).map_err(|_| Error::Invalid))
            .transpose()?;
        if publishing
            || base.is_none_or(|base| {
                base.file != observed.file.base.file || base.epoch != observed.file.base.epoch
            })
        {
            self.clear_observation(binding, file_id.as_str())?;
            scan.settling = 1;
            return Ok(scan);
        }
        let (saved, hash, stamp) = match observed.observation {
            Observation::Ignore => return Ok(scan),
            Observation::Issue(kind) => {
                self.clear_observation(binding, file_id.as_str())?;
                scan.issues.push(ScanIssue {
                    path: path.as_str().into(),
                    kind,
                });
                return Ok(scan);
            }
            Observation::Settling => {
                self.clear_observation(binding, file_id.as_str())?;
                scan.settling = 1;
                return Ok(scan);
            }
            Observation::File {
                saved,
                hash,
                fingerprint,
            } => (saved, hash, fingerprint),
        };
        let latest: Option<String> = self.db.query_row(
            "SELECT after_hash FROM local_saves s WHERE binding_id=?1 AND file_id=?2 AND state IN ('prepared','saved','uncertain') AND NOT EXISTS(SELECT 1 FROM queue q WHERE q.binding_id=s.binding_id AND q.operation_id='op_'||s.id AND q.state='confirmed') ORDER BY rowid DESC LIMIT 1",
            params![binding.id,file_id.as_str()], |row| row.get(0),
        ).optional()?;
        let before = latest.as_deref().unwrap_or(sha256.as_str());
        if hash == before {
            self.clear_observation(binding, file_id.as_str())?;
            return Ok(scan);
        }
        let previous: Option<(String, i64)> = self.db.query_row(
            "SELECT fingerprint,first_seen_ms FROM external_observations WHERE binding_id=?1 AND file_id=?2",
            params![binding.id,file_id.as_str()], |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional()?;
        if !previous.is_some_and(|(previous, since)| {
            previous == stamp
                && now
                    .checked_sub(since)
                    .is_some_and(|age| age >= QUIET_INTERVAL_MS)
        }) {
            self.db.execute("INSERT INTO external_observations VALUES(?1,?2,?3,?4) ON CONFLICT(binding_id,file_id) DO UPDATE SET fingerprint=excluded.fingerprint,first_seen_ms=CASE WHEN fingerprint=excluded.fingerprint AND first_seen_ms<=excluded.first_seen_ms THEN first_seen_ms ELSE excluded.first_seen_ms END",params![binding.id,file_id.as_str(),stamp,now])?;
            scan.settling = 1;
            return Ok(scan);
        }
        let id = crate::identifier()?;
        self.db.execute("INSERT INTO local_saves(id,binding_id,file_id,path,before_hash,after_hash,bytes,state) VALUES(?1,?2,?3,?4,?5,?6,?7,'saved')",params![id,binding.id,file_id.as_str(),path.as_str(),before,hash,saved.bytes])?;
        if let Some(run) = mapping_hold(&self.db, binding, file_id)? {
            hold_file(&self.db, binding, &run, file_id)?;
        }
        self.db.execute(
            "DELETE FROM external_observations WHERE binding_id=?1 AND file_id=?2",
            params![binding.id, file_id.as_str()],
        )?;
        scan.captured = 1;
        Ok(scan)
    }
    fn clear_observation(&self, binding: &Binding, file: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM external_observations WHERE binding_id=?1 AND file_id=?2",
            params![binding.id, file],
        )?;
        Ok(())
    }
    /// Synchronous convenience for non-interactive callers/tests. The desktop
    /// worker uses observe/commit per file so reads never lock the UI.
    pub fn scan_saved_changes(
        &mut self,
        vault: &Vault,
        binding: &Binding,
        now: i64,
    ) -> Result<Scan> {
        self.require(binding)?;
        if now < 0 || self.binding(vault)?.as_ref() != Some(binding) {
            return Err(Error::Binding);
        }
        self.recover_local_saves(vault, binding)?;
        let mut scan = self.scan_untracked_files(vault, binding)?;
        for file in self.saved_scan_plan(binding)? {
            let observed = self.observe_scan_file_at(vault, file, now)?;
            scan.append(self.commit_scan_file(vault, binding, observed)?);
        }
        Ok(scan)
    }
}
