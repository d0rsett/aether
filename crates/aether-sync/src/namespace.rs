//! Durable complete filesystem groups; note exchange keeps its independent cursor.
mod incoming;
mod outgoing;
mod snapshot;
use crate::{Binding, Error, Result, Store};
use aether_core::{
    files::revision,
    inventory::Stamp,
    namespace::{Group, Prepared},
    vault::Vault,
};
use aether_protocol::*;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

fn scalar<T: TryFrom<String>>(s: impl Into<String>) -> Result<T> {
    T::try_from(s.into()).map_err(|_| Error::Invalid)
}
fn json<T: Serialize>(v: &T) -> Result<String> {
    serde_json::to_string(v).map_err(|_| Error::Invalid)
}
fn decode<T: serde::de::DeserializeOwned>(v: &str) -> Result<T> {
    serde_json::from_str(v).map_err(|_| Error::Invalid)
}
fn path(state: &FileState) -> &str {
    match state {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
fn rev(state: &FileState) -> &Revision {
    match state {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => revision,
    }
}
fn next(revision: &Revision) -> Result<Revision> {
    scalar(
        revision
            .as_str()
            .parse::<i64>()
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or(Error::Invalid)?
            .to_string(),
    )
}
fn stamp(state: &FileState) -> Option<Stamp> {
    match state {
        FileState::Live {
            sha256,
            byte_length,
            ..
        } => Some(Stamp::File {
            sha256: sha256.as_str().into(),
            bytes: u64::from(*byte_length),
        }),
        _ => None,
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub id: String,
    pub direction: String,
    pub paths: Vec<String>,
    pub phase: String,
}
struct NewJob<'a> {
    id: &'a str,
    direction: &'a str,
    phase: &'a str,
    operation: Option<&'a Operation>,
    remote: Option<&'a CommittedGroup>,
    cursor: Option<&'a Cursor>,
    bases: &'a [crate::records::Base],
    directories: &'a [DirectoryState],
    snapshot_run: Option<&'a str>,
}
fn paths_overlap(a: &str, b: &str) -> bool {
    let a = a.to_lowercase();
    let b = b.to_lowercase();
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}
fn same_bases(a: &[crate::records::Base], b: &[crate::records::Base]) -> bool {
    let rows = |items: &[crate::records::Base]| {
        items
            .iter()
            .map(|b| {
                (
                    b.file.file_id().as_str().to_owned(),
                    (b.file.clone(), b.epoch.clone()),
                )
            })
            .collect::<BTreeMap<_, _>>()
    };
    rows(a) == rows(b)
}

pub(crate) fn acknowledge_directories(
    db: &rusqlite::Connection,
    binding: &Binding,
    states: &[DirectoryState],
) -> Result<()> {
    for state in states {
        let prior: Option<String> = db
            .query_row(
                "SELECT json FROM directory_bases WHERE binding_id=?1 AND path=?2",
                params![binding.id, state.path.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prior) = prior {
            let prior: DirectoryState = decode(&prior)?;
            let before = prior
                .revision
                .as_str()
                .parse::<i64>()
                .map_err(|_| Error::Invalid)?;
            let after = state
                .revision
                .as_str()
                .parse::<i64>()
                .map_err(|_| Error::Invalid)?;
            if before == after && prior != *state {
                return Err(Error::Invalid);
            }
            if before >= after {
                continue;
            }
        }
        db.execute("INSERT INTO directory_bases VALUES(?1,?2,?3) ON CONFLICT(binding_id,path) DO UPDATE SET json=excluded.json",params![binding.id,state.path.as_str(),json(state)?])?;
    }
    Ok(())
}
pub(crate) fn held(db: &rusqlite::Connection, binding: &Binding, file: &FileId) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs j,json_each(j.remote_json,'$.files') f WHERE j.binding_id=?1 AND j.epoch=?2 AND j.direction='incoming' AND j.phase NOT IN ('applied','cancelled') AND json_extract(f.value,'$.fileId')=?3)",params![binding.id,binding.epoch.as_str(),file.as_str()],|r|r.get(0))?)
}
pub(crate) fn structural(group: &CommittedGroup, bases: &[crate::records::Base]) -> bool {
    group.directories.iter().any(|d|d.deleted || !group.files.iter().any(|f|matches!(f,FileState::Live{path,..} if path.as_str().starts_with(&format!("{}/",d.path.as_str())))))
        || group.files.iter().any(|f|match f {
            FileState::Deleted{..}=>true,
            FileState::Live{path:new,..}=>match bases.iter().find(|b|b.file.file_id()==f.file_id()) {
                Some(b)=>path(&b.file)!=new.as_str(),None=>!crate::attachments::attachment(new.as_str()),
            },
        })
}

impl Store {
    pub fn namespace_recovery_pending(&self, binding: &Binding) -> Result<bool> {
        self.require(binding)?;
        Ok(self.db.query_row("SELECT EXISTS(SELECT 1 FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND phase IN ('applying','rolling_back'))",params![binding.id,binding.epoch.as_str()],|r|r.get(0))?)
    }
    pub fn recover_applying_namespaces(&mut self, vault: &Vault, binding: &Binding) -> Result<()> {
        let rows=self.db.prepare("SELECT id,direction,phase FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND phase IN ('applying','rolling_back') ORDER BY rowid")?.query_map(params![binding.id,binding.epoch.as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
        for (id, direction, phase) in rows {
            if direction == "incoming" {
                if !self.apply_namespace_group(
                    vault,
                    binding,
                    &id,
                    &BTreeMap::new(),
                    true,
                    &mut |_| Ok(()),
                )? {
                    return Err(Error::Core(aether_core::Error::Conflict));
                }
            } else if phase == "rolling_back" {
                self.rollback_namespace_change(vault, binding, &id)?;
            }
            if self.binding(vault)?.as_ref() != Some(binding) {
                break;
            }
        }
        Ok(())
    }
    pub fn directory_bases(&self, binding: &Binding) -> Result<Vec<DirectoryState>> {
        self.require(binding)?;
        self.db
            .prepare("SELECT json FROM directory_bases WHERE binding_id=?1 ORDER BY path")?
            .query_map([&binding.id], |r| r.get::<_, String>(0))?
            .map(|r| decode(&r?))
            .collect()
    }
    pub fn namespace_issues(&self, binding: &Binding) -> Result<Vec<Issue>> {
        self.require(binding)?;
        let rows=self.db.prepare("SELECT id,direction,group_json,phase FROM namespace_jobs WHERE binding_id=?1 AND epoch=?2 AND phase NOT IN ('applied','cancelled') ORDER BY rowid")?
            .query_map(params![binding.id,binding.epoch.as_str()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
        rows.into_iter()
            .map(|(id, direction, group, phase)| {
                let group: Group = decode(&group)?;
                Ok(Issue {
                    id,
                    direction,
                    paths: group.changed_paths().into_iter().collect(),
                    phase,
                })
            })
            .collect()
    }
    fn retain_namespace(
        &mut self,
        binding: &Binding,
        prepared: Prepared,
        record: NewJob<'_>,
    ) -> Result<()> {
        self.require(binding)?;
        if prepared.objects.values().map(Vec::len).sum::<usize>() > 128 * 1024 * 1024 {
            return Err(Error::Invalid);
        }
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO namespace_jobs VALUES(?1,?2,?3,?4,?5,?6,?7,?8,NULL,?9,?10,?11)",
            params![
                record.id,
                binding.id,
                binding.epoch.as_str(),
                record.direction,
                json(&prepared.group)?,
                record.operation.map(json).transpose()?,
                record.remote.map(json).transpose()?,
                record.phase,
                json(&record.bases)?,
                json(&record.directories)?,
                record.snapshot_run
            ],
        )?;
        for (hash, bytes) in prepared.objects {
            if revision(&bytes) != hash {
                return Err(Error::Invalid);
            }
            tx.execute(
                "INSERT INTO namespace_objects VALUES(?1,?2,?3)",
                params![record.id, hash, bytes],
            )?;
        }
        if let Some(cursor) = record.cursor {
            tx.execute("INSERT INTO namespace_cursors VALUES(?1,?2,?3) ON CONFLICT(binding_id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence",params![binding.id,cursor.epoch.as_str(),cursor.sequence.as_str()])?;
        }
        tx.commit()?;
        Ok(())
    }
    fn namespace_group(&self, binding: &Binding, id: &str) -> Result<Group> {
        self.require(binding)?;
        let value = self.db.query_row(
            "SELECT group_json FROM namespace_jobs WHERE id=?1 AND binding_id=?2 AND epoch=?3",
            params![id, binding.id, binding.epoch.as_str()],
            |r| r.get::<_, String>(0),
        )?;
        decode(&value)
    }
    fn namespace_objects(&self, id: &str) -> Result<BTreeMap<String, Vec<u8>>> {
        Ok(self
            .db
            .prepare("SELECT sha256,bytes FROM namespace_objects WHERE job_id=?1")?
            .query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?)
    }
}
