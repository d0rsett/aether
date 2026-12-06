use super::*;
use aether_core::vault::Vault;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::{BTreeMap, BTreeSet};

type Objects = BTreeMap<String, Vec<u8>>;
type StateRow = (String, i64, bool, Option<String>, Option<u32>);
pub(super) const MAX_TRANSACTION_BYTES: usize = 128 * 1024 * 1024;

fn validate_path_error(error: aether_core::Error) -> Error {
    match error {
        aether_core::Error::InvalidPath(_) => Error::Protocol(ProtocolError::InvalidRequest {}),
        other => Error::Core(other),
    }
}

fn remember(objects: &mut Objects, bytes: Vec<u8>) -> Result<String> {
    let hash = revision(&bytes);
    if !objects.contains_key(&hash) {
        if objects.values().map(Vec::len).sum::<usize>() + bytes.len() > MAX_TRANSACTION_BYTES {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        objects.insert(hash.clone(), bytes);
    }
    Ok(hash)
}

pub(super) fn load_state(
    db: &Connection,
    vault: &VaultId,
    file: &FileId,
) -> Result<Option<FileState>> {
    let row: Option<StateRow> = db.query_row(
        "SELECT path,current_revision,deleted,sha256,byte_length FROM files WHERE vault_id=?1 AND id=?2",
        params![vault.as_str(), file.as_str()], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
    row.map(|(path, rev, deleted, hash, bytes)| {
        let path = scalar(path)?;
        let revision = scalar(rev.to_string())?;
        Ok(if deleted {
            FileState::Deleted {
                file_id: file.clone(),
                path,
                revision,
            }
        } else {
            FileState::Live {
                file_id: file.clone(),
                path,
                revision,
                sha256: scalar(hash.ok_or(Error::Schema)?)?,
                byte_length: bytes.ok_or(Error::Schema)?,
            }
        })
    })
    .transpose()
}

fn conflict<T>(change: &Change, before: Option<&FileState>) -> Result<T> {
    protocol(ProtocolError::Conflict {
        file_id: change.file_id().clone(),
        current_revision: before.map(|s| state_revision(s).clone()),
    })
}

pub(super) fn content_bytes(
    db: &Connection,
    vault: &VaultId,
    device: &DeviceId,
    content: &Content,
) -> Result<Vec<u8>> {
    match content {
        Content::Inline {
            base64,
            sha256,
            byte_length,
        } => {
            let bytes = STANDARD
                .decode(base64)
                .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?;
            if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                return invalid();
            }
            Ok(bytes)
        }
        Content::Upload {
            upload_id,
            sha256,
            byte_length,
        } => {
            let bytes:Option<Vec<u8>>=db.query_row("SELECT bytes FROM initial_blobs WHERE id=?1 AND vault_id=?2 AND device_id=?3 AND sha256=?4 AND byte_length=?5 AND expires_at>?6",params![upload_id.as_str(),vault.as_str(),device.as_str(),sha256.as_str(),byte_length,now()?],|r|r.get(0)).optional()?;
            let Some(bytes) = bytes else {
                return protocol(ProtocolError::UploadNotReady {
                    upload_id: upload_id.clone(),
                });
            };
            if bytes.len() != *byte_length as usize || revision(&bytes) != sha256.as_str() {
                return Err(Error::IntegrityBlocked);
            }
            Ok(bytes)
        }
    }
}

impl Store {
    pub(super) fn vault(&self, id: &VaultId) -> Result<Vault> {
        let root = self.layout.files.join(id.as_str());
        crate::layout::check_entry(&root)?;
        Ok(Vault::open(&root)?)
    }

    pub(super) fn plan(&self, db: &Connection, operation: Operation) -> Result<(Plan, Objects)> {
        let (epoch, sequence): (String, i64) = db.query_row(
            "SELECT epoch,journal_sequence FROM vaults WHERE id=?1",
            [operation.vault_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if epoch != operation.epoch.as_str() {
            return protocol(ProtocolError::EpochMismatch {
                current_epoch: scalar(epoch)?,
            });
        }
        let reused: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM operation_bindings WHERE vault_id=?1 AND epoch=?2 AND group_id=?3)",
            params![operation.vault_id.as_str(), operation.epoch.as_str(), operation.group_id.as_str()],
            |r| r.get(0),
        )?;
        if reused {
            return invalid();
        }
        let next = sequence.checked_add(1).ok_or(Error::Schema)?;
        let vault = self.vault(&operation.vault_id)?;
        crate::layout::check_entry(&self.layout.metadata)?;
        let scratch = Vault::open(&self.layout.metadata)?;
        self.history()?
            .ensure_same_filesystem("", &scratch)
            .map_err(validate_path_error)?;
        let mut objects = Objects::new();
        let mut changes = Vec::new();
        for change in &operation.changes {
            let before = load_state(db, &operation.vault_id, change.file_id())?;
            if let Change::Create { path, .. } | Change::Rename { path, .. } = change {
                if vault
                    .resolve(path.as_str(), false)
                    .map_err(validate_path_error)?
                    .exists()
                {
                    return conflict(change, before.as_ref());
                }
            }
            let previous_bytes = match before.as_ref() {
                Some(state @ FileState::Live { .. }) => {
                    vault
                        .ensure_same_filesystem(state_path(state), &scratch)
                        .map_err(validate_path_error)?;
                    let bytes = vault.read_bytes(state_path(state), u64::from(MAX_FILE_BYTES))?;
                    if Some(revision(&bytes).as_str()) != state_hash(state) {
                        return Err(Error::IntegrityBlocked);
                    }
                    remember(&mut objects, bytes.clone())?;
                    Some(bytes)
                }
                _ => None,
            };
            let (path, revision_number, bytes) = match change {
                Change::Create { path, content, .. } => {
                    // A tombstone reserves its identity permanently.
                    if before.is_some() {
                        return conflict(change, before.as_ref());
                    }
                    (
                        path.clone(),
                        1,
                        Some(content_bytes(
                            db,
                            &operation.vault_id,
                            &operation.device_id,
                            content,
                        )?),
                    )
                }
                Change::Update {
                    expected_revision,
                    content,
                    ..
                }
                | Change::Rename {
                    expected_revision,
                    content: Some(content),
                    ..
                } => {
                    let Some(state @ FileState::Live { revision, .. }) = before.as_ref() else {
                        return conflict(change, before.as_ref());
                    };
                    if revision != expected_revision {
                        return conflict(change, before.as_ref());
                    }
                    let path = match change {
                        Change::Rename { path, .. } => path.clone(),
                        _ => scalar(state_path(state))?,
                    };
                    (
                        path,
                        increment(revision)?,
                        Some(content_bytes(
                            db,
                            &operation.vault_id,
                            &operation.device_id,
                            content,
                        )?),
                    )
                }
                Change::Delete {
                    expected_revision, ..
                }
                | Change::Rename {
                    expected_revision,
                    content: None,
                    ..
                } => {
                    let Some(state @ FileState::Live { revision, .. }) = before.as_ref() else {
                        return conflict(change, before.as_ref());
                    };
                    if revision != expected_revision {
                        return conflict(change, before.as_ref());
                    }
                    let (path, bytes) = match change {
                        Change::Rename { path, .. } => (path.clone(), previous_bytes),
                        _ => (scalar(state_path(state))?, None),
                    };
                    (path, increment(revision)?, bytes)
                }
            };
            vault
                .resolve(path.as_str(), false)
                .map_err(validate_path_error)?;
            vault
                .ensure_same_filesystem(path.as_str(), &scratch)
                .map_err(validate_path_error)?;
            let rev = scalar(revision_number.to_string())?;
            let after = if let Some(bytes) = bytes {
                let byte_length = u32::try_from(bytes.len()).map_err(|_| Error::Schema)?;
                let hash = remember(&mut objects, bytes)?;
                FileState::Live {
                    file_id: change.file_id().clone(),
                    path,
                    revision: rev,
                    sha256: scalar(hash)?,
                    byte_length,
                }
            } else {
                FileState::Deleted {
                    file_id: change.file_id().clone(),
                    path,
                    revision: rev,
                }
            };
            changes.push(PlannedChange { before, after });
        }
        // All destinations refer to the initial state. Occupied-path swaps are
        // intentionally outside protocol v1, even when their source is deleted.
        let all: Vec<(String, String)> = db
            .prepare("SELECT id,path FROM files WHERE vault_id=?1 AND deleted=0")?
            .query_map([operation.vault_id.as_str()], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<std::result::Result<_, _>>()?;
        let mut paths: BTreeSet<String> = all
            .into_iter()
            .map(|(_, path)| path.to_lowercase())
            .collect();
        for (index, change) in changes.iter().enumerate() {
            if matches!(
                operation.changes[index],
                Change::Create { .. } | Change::Rename { .. }
            ) && !paths.insert(state_path(&change.after).to_lowercase())
            {
                return conflict(&operation.changes[index], change.before.as_ref());
            }
        }
        let existing: Vec<String> = db
            .prepare("SELECT path FROM directories WHERE vault_id=?1")?
            .query_map([operation.vault_id.as_str()], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let mut directories = BTreeSet::new();
        let mut directory_case = BTreeMap::new();
        for path in &existing {
            directory_case.insert(path.to_lowercase(), path.clone());
        }
        for path in changes
            .iter()
            .filter(|c| state_hash(&c.after).is_some())
            .map(|c| state_path(&c.after))
        {
            let mut prefix = String::new();
            let parts: Vec<_> = path.split('/').collect();
            for part in &parts[..parts.len() - 1] {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(part);
                let folded = prefix.to_lowercase();
                if paths.contains(&folded) {
                    return invalid();
                }
                if directory_case.get(&folded).is_some_and(|p| p != &prefix) {
                    return invalid();
                }
                directory_case.insert(folded, prefix.clone());
                if !existing.contains(&prefix) {
                    directories.insert(prefix.clone());
                }
            }
        }
        if directory_case.keys().any(|d| paths.contains(d)) {
            return invalid();
        }
        let destinations: Vec<String> = operation
            .changes
            .iter()
            .filter_map(|c| match c {
                Change::Create { path, .. } | Change::Rename { path, .. } => {
                    Some(path.as_str().to_owned())
                }
                _ => None,
            })
            .collect();
        vault
            .validate_new_paths(&destinations, &scratch)
            .map_err(|error| match error {
                aether_core::Error::Conflict
                | aether_core::Error::AlreadyExists
                | aether_core::Error::InvalidPath(_) => {
                    Error::Protocol(ProtocolError::InvalidRequest {})
                }
                other => Error::Core(other),
            })?;
        let group = CommittedGroup {
            group_id: operation.group_id.clone(),
            device_id: operation.device_id.clone(),
            operation_id: operation.operation_id.clone(),
            cursor: Cursor {
                epoch: operation.epoch.clone(),
                sequence: scalar(next.to_string())?,
            },
            files: changes.iter().map(|c| c.after.clone()).collect(),
        };
        let result = OperationResult {
            vault_id: operation.vault_id.clone(),
            device_id: operation.device_id.clone(),
            operation_id: operation.operation_id.clone(),
            outcome: OperationOutcome::Committed { group },
        };
        Ok((
            Plan {
                operation,
                result,
                changes,
                directories: directories.into_iter().collect(),
            },
            objects,
        ))
    }
}

fn increment(revision: &Revision) -> Result<i64> {
    revision
        .as_str()
        .parse::<i64>()
        .ok()
        .and_then(|v| v.checked_add(1))
        .ok_or(Error::Schema)
}
