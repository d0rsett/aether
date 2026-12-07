use crate::{Binding, Error, Result, Store};
use aether_protocol::{
    Change, CommittedGroup, Content, Envelope, Epoch, FileId, FileState, Message, Operation,
    OperationId, OperationOutcome, OperationResult, Revision, Sha256, MAX_FILE_BYTES,
    PROTOCOL_VERSION,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Base {
    pub file: FileState,
    pub epoch: Epoch,
    pub content: Option<Content>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Download {
    pub file_id: FileId,
    pub revision: Revision,
    pub sha256: Sha256,
    pub byte_length: u32,
    pub received: u32,
    pub temporary_id: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Conflict {
    pub file_id: FileId,
    pub base: Option<Base>,
    pub local: Content,
    pub server: FileState,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Incoming {
    pub group: CommittedGroup,
    pub applied: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Queued {
    pub operation_id: OperationId,
    pub body: String,
}
fn wire(message: Message) -> Result<String> {
    aether_protocol::encode_json(&Envelope {
        protocol_version: PROTOCOL_VERSION,
        message,
    })
    .map_err(|_| Error::Invalid)
}
pub(crate) fn operation(binding: &Binding, body: &str) -> Result<Operation> {
    let envelope = aether_protocol::decode_json(body).map_err(|_| Error::Invalid)?;
    let Message::Operation(op) = envelope.message else {
        return Err(Error::Invalid);
    };
    if op.device_id != binding.device_id
        || op.vault_id != binding.vault_id
        || op.epoch != binding.epoch
    {
        return Err(Error::Binding);
    }
    Ok(op)
}

fn receipt_matches(change: &Change, file: &FileState) -> bool {
    if change.file_id() != file.file_id() {
        return false;
    }
    let newer = |expected: &Revision, actual: &Revision| {
        expected
            .as_str()
            .parse::<u64>()
            .ok()
            .and_then(|n| n.checked_add(1))
            .is_some_and(|n| actual.as_str() == n.to_string())
    };
    let content_matches = |content: &Content, hash: &Sha256, length: u32| {
        let (expected, bytes) = match content {
            Content::Inline {
                sha256,
                byte_length,
                ..
            }
            | Content::Upload {
                sha256,
                byte_length,
                ..
            } => (sha256, *byte_length),
        };
        expected == hash && bytes == length
    };
    match (change, file) {
        (
            Change::Create { path, content, .. },
            FileState::Live {
                path: actual,
                revision,
                sha256,
                byte_length,
                ..
            },
        ) => {
            path == actual
                && revision.as_str() == "1"
                && content_matches(content, sha256, *byte_length)
        }
        (
            Change::Update {
                expected_revision,
                content,
                ..
            },
            FileState::Live {
                revision,
                sha256,
                byte_length,
                ..
            },
        ) => newer(expected_revision, revision) && content_matches(content, sha256, *byte_length),
        (
            Change::Delete {
                expected_revision, ..
            },
            FileState::Deleted { revision, .. },
        ) => newer(expected_revision, revision),
        (
            Change::Rename {
                expected_revision,
                path,
                content,
                ..
            },
            FileState::Live {
                path: actual,
                revision,
                sha256,
                byte_length,
                ..
            },
        ) => {
            path == actual
                && newer(expected_revision, revision)
                && content
                    .as_ref()
                    .is_none_or(|content| content_matches(content, sha256, *byte_length))
        }
        _ => false,
    }
}
impl Store {
    pub fn bases(&self, binding: &Binding) -> Result<Vec<Base>> {
        self.records(binding, "bases")
    }
    pub fn downloads(&self, binding: &Binding) -> Result<Vec<Download>> {
        self.records(binding, "downloads")
    }
    pub fn conflicts(&self, binding: &Binding) -> Result<Vec<Conflict>> {
        self.records(binding, "conflicts")
    }
    pub fn incoming_operations(&self, binding: &Binding) -> Result<Vec<Incoming>> {
        self.records(binding, "incoming")
    }
    fn records<T: serde::de::DeserializeOwned>(
        &self,
        binding: &Binding,
        table: &str,
    ) -> Result<Vec<T>> {
        self.require(binding)?;
        if !matches!(table, "bases" | "downloads" | "conflicts" | "incoming") {
            return Err(Error::Invalid);
        }
        let mut statement = self.db.prepare(&format!(
            "SELECT json FROM {table} WHERE binding_id=?1 ORDER BY rowid"
        ))?;
        let rows = statement.query_map([&binding.id], |r| r.get::<_, String>(0))?;
        rows.map(|row| serde_json::from_str(&row?).map_err(|_| Error::Invalid))
            .collect()
    }
    /// Persist the exact request before transport. Reusing an ID with another body is forbidden.
    pub fn enqueue(&mut self, binding: &Binding, body: &str) -> Result<()> {
        self.require(binding)?;
        let op = operation(binding, body)?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous: Option<String> = tx
            .query_row(
                "SELECT body FROM queue WHERE binding_id=?1 AND operation_id=?2",
                params![binding.id, op.operation_id.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(previous) = previous {
            if previous != body {
                return Err(Error::Invalid);
            }
        } else {
            tx.execute(
                "INSERT INTO queue(binding_id,operation_id,body,state) VALUES(?1,?2,?3,'waiting')",
                params![binding.id, op.operation_id.as_str(), body],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    /// Unknown outcomes retain conservative ordering. An explicitly requested
    /// independent note may bypass known rejected conflict groups.
    pub fn claim(&mut self, binding: &Binding) -> Result<Option<Queued>> {
        self.claim_expected(binding, None, crate::queue::now_ms()?)
    }
    pub fn claim_exact(&mut self, binding: &Binding, id: &OperationId) -> Result<Option<Queued>> {
        self.claim_expected(binding, Some(id), crate::queue::now_ms()?)
    }
    pub fn claim_at(&mut self, binding: &Binding, now: i64) -> Result<Option<Queued>> {
        self.claim_expected(binding, None, now)
    }
    fn claim_expected(
        &mut self,
        binding: &Binding,
        expected: Option<&OperationId>,
        now: i64,
    ) -> Result<Option<Queued>> {
        self.require(binding)?;
        if self.active_reconciliation(binding)?.is_some() {
            return Ok(None);
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row: Option<(String,String,String)> = tx.query_row("SELECT operation_id,body,state FROM queue q WHERE binding_id=?1 AND state!='confirmed' AND (?2 IS NULL OR operation_id=?2) AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) ORDER BY ordinal LIMIT 1", params![binding.id,expected.map(OperationId::as_str)], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let result = if let Some((id, body, state)) = row {
            if expected.is_some_and(|expected| expected.as_str() != id) {
                return Ok(None);
            }
            if !matches!(state.as_str(), "waiting" | "unknown") {
                return Ok(None);
            }
            if !crate::queue::eligible(&tx, binding, &id, now)? {
                return Ok(None);
            }
            let operation = operation(binding, &body)?;
            if !crate::notes::dependencies::can_follow_conflicts(&tx, binding, &operation)? {
                return Ok(None);
            }
            for change in operation.changes {
                if crate::reconcile::mapping_held(&tx, binding, change.file_id())? {
                    return Ok(None);
                }
            }
            tx.execute(
                "UPDATE queue SET state='sending' WHERE binding_id=?1 AND operation_id=?2",
                params![binding.id, id],
            )?;
            Some(Queued {
                operation_id: id.try_into().map_err(|_| Error::Invalid)?,
                body,
            })
        } else {
            None
        };
        tx.commit()?;
        Ok(result)
    }
    pub fn unknown(&self, binding: &Binding, id: &OperationId) -> Result<()> {
        self.require(binding)?;
        let changed = self.db.execute("UPDATE queue SET state='unknown' WHERE binding_id=?1 AND operation_id=?2 AND state='sending'", params![binding.id,id.as_str()])?;
        if changed != 1 {
            return Err(Error::Invalid);
        }
        Ok(())
    }
    pub fn receipt(&mut self, binding: &Binding, result: &OperationResult) -> Result<()> {
        self.receipt_with_initial(binding, result, None)
    }
    pub(crate) fn receipt_with_initial(
        &mut self,
        binding: &Binding,
        result: &OperationResult,
        job: Option<&str>,
    ) -> Result<()> {
        self.require(binding)?;
        let json = wire(Message::OperationResult(result.clone()))?;
        if result.vault_id != binding.vault_id || result.device_id != binding.device_id {
            return Err(Error::Binding);
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (body, state, previous): (String, String, Option<String>) = tx.query_row(
            "SELECT body,state,receipt FROM queue WHERE binding_id=?1 AND operation_id=?2",
            params![binding.id, result.operation_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if previous.as_ref().is_some_and(|previous| previous != &json) {
            return Err(Error::Invalid);
        }
        if previous.is_none() && !matches!(state.as_str(), "sending" | "unknown") {
            return Err(Error::Invalid);
        }
        let op = operation(binding, &body)?;
        let next = match &result.outcome {
            OperationOutcome::Committed { group } => {
                if group.cursor.epoch != binding.epoch
                    || group.group_id != op.group_id
                    || group.files.len() != op.changes.len()
                    || !op
                        .changes
                        .iter()
                        .all(|change| group.files.iter().any(|file| receipt_matches(change, file)))
                {
                    return Err(Error::Binding);
                }
                for directory in &op.directories {
                    let expected = directory
                        .expected_revision
                        .as_ref()
                        .map(|r| r.as_str().parse::<i64>())
                        .transpose()
                        .map_err(|_| Error::Invalid)?
                        .unwrap_or(0)
                        .checked_add(1)
                        .ok_or(Error::Invalid)?;
                    if !group.directories.iter().any(|s| {
                        s.path == directory.path
                            && s.deleted == directory.deleted
                            && s.revision.as_str() == expected.to_string()
                    }) {
                        return Err(Error::Binding);
                    }
                }
                "confirmed"
            }
            OperationOutcome::Rejected {
                error: aether_protocol::ProtocolError::Conflict { .. },
            } => "conflict",
            OperationOutcome::Rejected { .. } => "failed",
        };
        tx.execute(
            "UPDATE queue SET state=?3,receipt=?4 WHERE binding_id=?1 AND operation_id=?2",
            params![binding.id, result.operation_id.as_str(), next, json],
        )?;
        // An authoritative outcome supersedes earlier transport diagnostics.
        match &result.outcome {
            OperationOutcome::Rejected { error } => {
                let kind = crate::queue::FailureKind::from_protocol(error);
                tx.execute("INSERT INTO queue_attempts VALUES(?1,?2,0,0,?3) ON CONFLICT(binding_id,operation_id) DO UPDATE SET next_at_ms=0,failure_json=excluded.failure_json", params![binding.id,result.operation_id.as_str(),serde_json::to_string(&kind).map_err(|_|Error::Invalid)?])?;
            }
            OperationOutcome::Committed { .. } => {
                tx.execute(
                    "DELETE FROM queue_attempts WHERE binding_id=?1 AND operation_id=?2",
                    params![binding.id, result.operation_id.as_str()],
                )?;
            }
        }
        if let OperationOutcome::Rejected {
            error:
                aether_protocol::ProtocolError::Conflict {
                    file_id,
                    current_revision: Some(current_revision),
                },
        } = &result.outcome
        {
            if let [Change::Update {
                file_id: candidate,
                content,
                ..
            }] = op.changes.as_slice()
            {
                if candidate == file_id {
                    let known: Option<String> = tx
                        .query_row(
                            "SELECT json FROM bases WHERE binding_id=?1 AND file_id=?2",
                            params![binding.id, file_id.as_str()],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if let Some(known) = known {
                        let base: Base =
                            serde_json::from_str(&known).map_err(|_| Error::Invalid)?;
                        if let FileState::Live {
                            revision,
                            sha256,
                            byte_length,
                            ..
                        } = &base.file
                        {
                            let (hash, length) = match content {
                                Content::Inline {
                                    sha256,
                                    byte_length,
                                    ..
                                }
                                | Content::Upload {
                                    sha256,
                                    byte_length,
                                    ..
                                } => (sha256, byte_length),
                            };
                            if base.epoch == binding.epoch
                                && revision == current_revision
                                && hash == sha256
                                && length == byte_length
                            {
                                crate::notes::equality::settle(
                                    &tx,
                                    binding,
                                    &base.file,
                                    Some(&result.operation_id),
                                )?;
                            }
                        }
                    }
                }
            }
        }
        if let OperationOutcome::Committed { group } = &result.outcome {
            crate::namespace::acknowledge_directories(&tx, binding, &group.directories)?;
            // A write receipt acknowledges these files, not intervening journal events.
            let unread = aether_protocol::Cursor {
                epoch: binding.epoch.clone(),
                sequence: "0".to_owned().try_into().map_err(|_| Error::Invalid)?,
            };
            acknowledge(&tx, binding, &group.files, &unread)?;
            if let Some(job) = job {
                let saved:Option<String>=tx.query_row("SELECT cursor_json FROM initial_transfers WHERE id=?1 AND binding_id=?2 AND direction='upload'",params![job,binding.id],|r|r.get(0))?;
                let cursor = saved
                    .map(|s| {
                        serde_json::from_str::<aether_protocol::Cursor>(&s)
                            .map_err(|_| Error::Invalid)
                    })
                    .transpose()?;
                if cursor
                    .as_ref()
                    .is_none_or(|cursor| cursor.sequence.number() < group.cursor.sequence.number())
                {
                    tx.execute(
                        "UPDATE initial_transfers SET cursor_json=?2 WHERE id=?1",
                        params![
                            job,
                            serde_json::to_string(&group.cursor).map_err(|_| Error::Invalid)?
                        ],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    }
    // Typed recovery records are durable independently of transport. No note is written here.
    fn put_record<T: Serialize>(
        &self,
        binding: &Binding,
        table: &str,
        key: &str,
        value: &T,
    ) -> Result<()> {
        self.require(binding)?;
        let json = serde_json::to_string(value).map_err(|_| Error::Invalid)?;
        if json.len() > aether_protocol::MAX_JSON_BYTES {
            return Err(Error::Invalid);
        }
        let (sql, column) = match table {
            "bases" => ("bases", "file_id"),
            "downloads" => ("downloads", "file_id"),
            "conflicts" => ("conflicts", "file_id"),
            "incoming" => ("incoming", "group_id"),
            _ => return Err(Error::Invalid),
        };
        self.db.execute(&format!("INSERT INTO {sql}(binding_id,{column},json) VALUES(?1,?2,?3) ON CONFLICT(binding_id,{column}) DO UPDATE SET json=excluded.json"),params![binding.id,key,json])?;
        Ok(())
    }
    pub fn base(&self, binding: &Binding, value: &Base) -> Result<()> {
        if value.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        self.put_record(binding, "bases", value.file.file_id().as_str(), value)
    }
    pub fn download(&self, binding: &Binding, value: &Download) -> Result<()> {
        if value.byte_length > MAX_FILE_BYTES
            || value.received > value.byte_length
            || value.temporary_id.len() != 32
            || !value.temporary_id.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(Error::Invalid);
        }
        self.put_record(binding, "downloads", value.file_id.as_str(), value)
    }
    pub fn conflict(&self, binding: &Binding, value: &Conflict) -> Result<()> {
        if value.server.file_id() != &value.file_id
            || value
                .base
                .as_ref()
                .is_some_and(|b| b.file.file_id() != &value.file_id || b.epoch != binding.epoch)
        {
            return Err(Error::Binding);
        }
        self.put_record(binding, "conflicts", value.file_id.as_str(), value)
    }
    pub fn incoming(&self, binding: &Binding, value: &Incoming) -> Result<()> {
        wire(Message::OperationResult(OperationResult {
            vault_id: binding.vault_id.clone(),
            device_id: value.group.device_id.clone(),
            operation_id: value.group.operation_id.clone(),
            outcome: OperationOutcome::Committed {
                group: value.group.clone(),
            },
        }))?;
        if value.group.cursor.epoch != binding.epoch {
            return Err(Error::Binding);
        }
        self.put_record(binding, "incoming", value.group.group_id.as_str(), value)
    }
}

pub(crate) fn acknowledge(
    db: &rusqlite::Connection,
    binding: &Binding,
    files: &[FileState],
    cursor: &aether_protocol::Cursor,
) -> Result<()> {
    if cursor.epoch != binding.epoch {
        return Err(Error::Binding);
    }
    let number = |file: &FileState| match file {
        FileState::Live { revision, .. } | FileState::Deleted { revision, .. } => {
            revision.as_str().parse::<u64>().map_err(|_| Error::Invalid)
        }
    };
    for file in files {
        let previous: Option<String> = db
            .query_row(
                "SELECT json FROM bases WHERE binding_id=?1 AND file_id=?2",
                params![binding.id, file.file_id().as_str()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(previous) = previous {
            let previous: Base = serde_json::from_str(&previous).map_err(|_| Error::Invalid)?;
            if previous.epoch != binding.epoch {
                return Err(Error::Binding);
            }
            let before = number(&previous.file)?;
            let after = number(file)?;
            if before == after && previous.file != *file {
                return Err(Error::Invalid);
            }
            if before >= after {
                continue;
            }
        }
        let base = Base {
            file: file.clone(),
            epoch: binding.epoch.clone(),
            content: None,
        };
        db.execute("INSERT INTO bases(binding_id,file_id,json) VALUES(?1,?2,?3) ON CONFLICT(binding_id,file_id) DO UPDATE SET json=excluded.json",params![binding.id,file.file_id().as_str(),serde_json::to_string(&base).map_err(|_|Error::Invalid)?])?;
    }
    let before: Option<String> = db
        .query_row(
            "SELECT cursor_json FROM binding_cursors WHERE binding_id=?1",
            [&binding.id],
            |r| r.get(0),
        )
        .optional()?;
    let before = before
        .map(|s| serde_json::from_str::<aether_protocol::Cursor>(&s).map_err(|_| Error::Invalid))
        .transpose()?;
    if before
        .as_ref()
        .is_some_and(|before| before.epoch != cursor.epoch)
    {
        return Err(Error::Binding);
    }
    if before
        .as_ref()
        .is_none_or(|before| before.sequence.number() < cursor.sequence.number())
    {
        db.execute("INSERT INTO binding_cursors VALUES(?1,?2) ON CONFLICT(binding_id) DO UPDATE SET cursor_json=excluded.cursor_json",params![binding.id,serde_json::to_string(cursor).map_err(|_|Error::Invalid)?])?;
    }
    Ok(())
}
