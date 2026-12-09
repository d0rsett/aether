//! Serialized storage use cases shared by the authenticated HTTP boundary.
mod browsing;
mod directories;
mod initial;
mod knowledge;
mod planning;
mod queries;
mod recovery;
pub use browsing::{AttachmentImport, FilePage};
pub use knowledge::KnowledgeQuery;
#[cfg(test)]
mod tests;

use crate::{
    storage::{now, Store},
    Error, Result,
};
use aether_core::files::revision;
use aether_protocol::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Constructed only after a stored credential has been checked. Authorization is
/// rechecked against SQLite on every call, including retries and reads.
#[derive(Clone)]
pub struct Actor {
    pub(crate) owner: String,
    pub(crate) device: String,
}

#[derive(Debug)]
pub struct StoredFile {
    pub state: FileState,
    pub bytes: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PlannedChange {
    before: Option<FileState>,
    after: FileState,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    operation: Operation,
    result: OperationResult,
    changes: Vec<PlannedChange>,
    directories: Vec<String>,
    #[serde(default)]
    removed_directories: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Boundary {
    Prepared,
    Staged,
    History,
    Removed(usize),
    DirectoryRemoved,
    Published(usize),
    Applied,
    Committed,
    Cleaned,
}
#[cfg(test)]
pub(crate) type TestHook = Box<dyn Fn(Boundary) -> Result<()> + Send>;

fn protocol<T>(error: ProtocolError) -> Result<T> {
    Err(Error::Protocol(error))
}
fn invalid<T>() -> Result<T> {
    protocol(ProtocolError::InvalidRequest {})
}
pub(crate) fn decode_error(error: DecodeError) -> Error {
    Error::Protocol(match error {
        DecodeError::UnsupportedProtocol(_) => ProtocolError::UnsupportedProtocol {
            supported_versions: vec![PROTOCOL_VERSION],
        },
        DecodeError::InvalidMessage(_) => ProtocolError::InvalidRequest {},
    })
}
fn state_path(state: &FileState) -> &str {
    match state {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
fn state_hash(state: &FileState) -> Option<&str> {
    match state {
        FileState::Live { sha256, .. } => Some(sha256.as_str()),
        _ => None,
    }
}
fn state_revision(state: &FileState) -> &Revision {
    match state {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => revision,
    }
}
fn scalar<T: TryFrom<String>>(value: impl Into<String>) -> Result<T> {
    T::try_from(value.into()).map_err(|_| Error::Schema)
}

fn authorize(db: &Connection, actor: &Actor, vault: &VaultId) -> Result<()> {
    crate::access::active_actor(db, actor)?;
    let allowed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM devices d JOIN vaults v ON v.owner_id=d.owner_id WHERE d.id=?1 AND d.owner_id=?2 AND d.revoked_at IS NULL AND v.id=?3 AND NOT EXISTS(SELECT 1 FROM initial_vaults i WHERE i.vault_id=v.id AND i.ready=0))",
        params![actor.device, actor.owner, vault.as_str()], |r| r.get(0))?;
    if !allowed {
        return protocol(ProtocolError::Forbidden {});
    }
    Ok(())
}

impl Store {
    pub fn device_actor(&self, credential: &str) -> Result<Actor> {
        if credential.len() != 64
            || !credential
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        {
            return protocol(ProtocolError::Unauthenticated {});
        }
        self.connection()?
            .query_row(
                "SELECT owner_id,id FROM devices d WHERE credential_hash=?1 AND revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM browser_sessions s WHERE s.device_id=d.id)",
                [revision(credential.as_bytes())],
                |r| {
                    Ok(Actor {
                        owner: r.get(0)?,
                        device: r.get(1)?,
                    })
                },
            )
            .optional()?
            .ok_or(Error::Protocol(ProtocolError::Unauthenticated {}))
    }

    /// Strict bounded wire decoding is shared with the protocol crate.
    pub fn apply_json(&self, actor: &Actor, json: &str) -> Result<OperationResult> {
        let envelope = decode_json(json).map_err(decode_error)?;
        match envelope.message {
            Message::Operation(operation) => self.apply(actor, operation),
            _ => invalid(),
        }
    }

    pub fn apply(&self, actor: &Actor, operation: Operation) -> Result<OperationResult> {
        self.apply_with_hook(actor, operation, &mut |point| {
            #[cfg(test)]
            if let Some(hook) = self.write_hook.lock().map_err(|_| Error::Task)?.as_ref() {
                hook(point)?;
            }
            #[cfg(not(test))]
            let _ = point;
            Ok(())
        })
    }

    fn apply_with_hook(
        &self,
        actor: &Actor,
        operation: Operation,
        hook: &mut impl FnMut(Boundary) -> Result<()>,
    ) -> Result<OperationResult> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        // Lock order: data-directory OS lock -> gate -> SQLite. No per-file locks:
        // a whole group holds the gate, so opposing renames cannot deadlock.
        {
            let db = self.connection()?;
            authorize(&db, actor, &operation.vault_id)?;
            if actor.device != operation.device_id.as_str() {
                return protocol(ProtocolError::Forbidden {});
            }
        }
        encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::Operation(operation.clone()),
        })
        .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))?;
        let digest = revision(&serde_json::to_vec(&operation)?);
        {
            let db = self.connection()?;
            check_epoch(&db, &operation)?;
            if let Some(result) = receipt(&db, &operation, &digest)? {
                return Ok(result);
            }
        }
        self.recover_locked(&mut |_| Ok(()))?;
        {
            let db = self.connection()?;
            if let Some(result) = receipt(&db, &operation, &digest)? {
                return Ok(result);
            }
        }
        if self.check_integrity_locked(false)?.blocked {
            return Err(Error::IntegrityBlocked);
        }
        let mut db = self.connection()?;
        let planned = self.plan(&db, operation.clone());
        let (plan, objects) = match planned {
            Ok(planned) => planned,
            Err(Error::Protocol(error)) => {
                if matches!(
                    error,
                    ProtocolError::UploadNotReady { .. }
                        | ProtocolError::QuotaExceeded {}
                        | ProtocolError::TemporarilyUnavailable { .. }
                        | ProtocolError::RateLimited { .. }
                ) {
                    return protocol(error);
                }
                let result = OperationResult {
                    vault_id: operation.vault_id.clone(),
                    device_id: operation.device_id.clone(),
                    operation_id: operation.operation_id.clone(),
                    outcome: OperationOutcome::Rejected { error },
                };
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                insert_receipt(&tx, &operation, &digest, "rejected", Some(&result))?;
                tx.commit()?;
                return Ok(result);
            }
            Err(error) => return Err(error),
        };
        // Reserve conservatively for both current and historical publication.
        // Existing receipts remain readable even when new writes are at quota.
        self.check_content_quota(
            &db,
            objects
                .values()
                .map(|bytes| bytes.len() as u64)
                .sum::<u64>()
                * 2,
        )?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        insert_receipt(&tx, &operation, &digest, "prepared", None)?;
        tx.execute(
            "INSERT INTO write_intent VALUES (1,?1)",
            [serde_json::to_string(&plan)?],
        )?;
        for (hash, bytes) in objects {
            tx.execute(
                "INSERT INTO write_objects VALUES (?1,?2)",
                params![hash, bytes],
            )?;
        }
        tx.commit()?;
        drop(db);
        hook(Boundary::Prepared)?;
        self.recover_locked(hook)?;
        Ok(plan.result)
    }
}

fn insert_receipt(
    db: &Connection,
    op: &Operation,
    digest: &str,
    state: &str,
    result: Option<&OperationResult>,
) -> Result<()> {
    let time = now()?;
    db.execute(
        "INSERT INTO operation_receipts VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            op.vault_id.as_str(),
            op.device_id.as_str(),
            op.operation_id.as_str(),
            digest,
            state,
            result.map(serde_json::to_string).transpose()?,
            time,
            time + i64::from(MIN_OPERATION_RETENTION_SECONDS)
        ],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO operation_bindings VALUES (?1,?2,?3,?4,?5)",
        params![
            op.vault_id.as_str(),
            op.epoch.as_str(),
            op.group_id.as_str(),
            op.device_id.as_str(),
            op.operation_id.as_str()
        ],
    )?;
    Ok(())
}

fn check_epoch(db: &Connection, op: &Operation) -> Result<()> {
    let epoch: String = db.query_row(
        "SELECT epoch FROM vaults WHERE id=?1",
        [op.vault_id.as_str()],
        |r| r.get(0),
    )?;
    if epoch != op.epoch.as_str() {
        return protocol(ProtocolError::EpochMismatch {
            current_epoch: scalar(epoch)?,
        });
    }
    Ok(())
}

fn receipt(db: &Connection, op: &Operation, digest: &str) -> Result<Option<OperationResult>> {
    let row: Option<(String,String,Option<String>,i64)> = db.query_row(
        "SELECT request_digest,state,result_json,result_expires_at FROM operation_receipts WHERE vault_id=?1 AND device_id=?2 AND operation_id=?3",
        params![op.vault_id.as_str(),op.device_id.as_str(),op.operation_id.as_str()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
    let Some((previous, state, result, expires)) = row else {
        return Ok(None);
    };
    if previous != digest {
        return protocol(ProtocolError::OperationIdReused {});
    }
    if state == "prepared" {
        return Ok(None);
    }
    if expires <= now()? || result.is_none() {
        return protocol(ProtocolError::OperationResultExpired {});
    }
    Ok(Some(serde_json::from_str(&result.ok_or(Error::Schema)?)?))
}
