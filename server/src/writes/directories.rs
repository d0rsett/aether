use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn states(db: &Connection, vault: &VaultId) -> Result<Vec<DirectoryState>> {
    let rows = db
        .prepare(
            "SELECT path,revision,deleted FROM directory_versions WHERE vault_id=?1 ORDER BY path",
        )?
        .query_map([vault.as_str()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, bool>(2)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    rows.into_iter()
        .map(|(path, revision, deleted)| {
            Ok(DirectoryState {
                path: scalar(path)?,
                revision: scalar(revision.to_string())?,
                deleted,
            })
        })
        .collect()
}

pub(super) struct Directories {
    pub created: Vec<String>,
    pub removed: Vec<String>,
    pub states: Vec<DirectoryState>,
}

pub(super) fn plan(
    db: &Connection,
    op: &Operation,
    files: &[PlannedChange],
) -> Result<Directories> {
    let old: BTreeMap<_, _> = states(db, &op.vault_id)?
        .into_iter()
        .map(|s| (s.path.as_str().to_owned(), s))
        .collect();
    let mut live: BTreeSet<String> = old
        .values()
        .filter(|s| !s.deleted)
        .map(|s| s.path.as_str().to_owned())
        .collect();
    let mut changed = BTreeMap::new();
    for change in &op.directories {
        let before = old.get(change.path.as_str());
        if before.map(|s| &s.revision) != change.expected_revision.as_ref()
            || before.is_some_and(|s| s.deleted == change.deleted)
            || (before.is_none() && change.deleted)
        {
            return protocol(ProtocolError::InvalidRequest {});
        }
        let next = match before {
            Some(s) => increment(&s.revision)?,
            None => 1,
        };
        let path = change.path.as_str().to_owned();
        if change.deleted {
            live.remove(&path);
        } else {
            live.insert(path.clone());
        }
        changed.insert(
            path,
            DirectoryState {
                path: change.path.clone(),
                revision: scalar(next.to_string())?,
                deleted: change.deleted,
            },
        );
    }
    let mut file_paths: BTreeMap<String, String> = db
        .prepare("SELECT id,path FROM files WHERE vault_id=?1 AND deleted=0")?
        .query_map([op.vault_id.as_str()], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<std::result::Result<_, _>>()?;
    for file in files {
        file_paths.remove(file.after.file_id().as_str());
        if state_hash(&file.after).is_some() {
            file_paths.insert(
                file.after.file_id().as_str().to_owned(),
                state_path(&file.after).to_owned(),
            );
        }
    }
    // Implicit parent creation remains supported; explicitly deleted parents may
    // never be recreated to hide an incomplete folder operation.
    let paths: Vec<_> = file_paths
        .values()
        .cloned()
        .chain(live.iter().cloned())
        .collect();
    for path in paths {
        let mut parent = path.as_str();
        while let Some((next, _)) = parent.rsplit_once('/') {
            if changed.get(next).is_some_and(|s| s.deleted) {
                return invalid();
            }
            if live.insert(next.to_owned()) {
                let revision = old
                    .get(next)
                    .map(|s| increment(&s.revision))
                    .transpose()?
                    .unwrap_or(1);
                changed.insert(
                    next.to_owned(),
                    DirectoryState {
                        path: scalar(next)?,
                        revision: scalar(revision.to_string())?,
                        deleted: false,
                    },
                );
            }
            parent = next;
        }
    }
    let mut names = BTreeSet::new();
    for path in live.iter().chain(file_paths.values()) {
        if !names.insert(path.to_lowercase()) {
            return invalid();
        }
    }
    let retained = old
        .keys()
        .chain(changed.keys())
        .collect::<BTreeSet<_>>()
        .len();
    if retained > 16384 || changed.len() + files.len() > MAX_GROUP_CHANGES {
        return protocol(ProtocolError::QuotaExceeded {});
    }
    let created = changed
        .values()
        .filter(|s| !s.deleted)
        .map(|s| s.path.as_str().to_owned())
        .collect();
    let mut removed: Vec<_> = changed
        .values()
        .filter(|s| s.deleted)
        .map(|s| s.path.as_str().to_owned())
        .collect();
    removed.sort_by_key(|s| std::cmp::Reverse(s.len()));
    Ok(Directories {
        created,
        removed,
        states: changed.into_values().collect(),
    })
}

fn increment(revision: &Revision) -> Result<i64> {
    revision
        .as_str()
        .parse::<i64>()
        .ok()
        .and_then(|n| n.checked_add(1))
        .ok_or(Error::Schema)
}
