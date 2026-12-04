//! Durable retry controls. Queued request identity and bytes never change here.
use crate::{Binding, Error, Result, Store};
use aether_protocol::{OperationId, ProtocolError};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    Temporary,
    Authentication,
    Conflict,
    Incompatible,
    Quota,
    Permanent,
    Cancelled,
}
impl FailureKind {
    pub fn from_protocol(error: &ProtocolError) -> Self {
        match error {
            ProtocolError::Unauthenticated {} | ProtocolError::Forbidden {} => Self::Authentication,
            ProtocolError::Conflict { .. } => Self::Conflict,
            ProtocolError::UnsupportedProtocol { .. }
            | ProtocolError::EpochMismatch { .. }
            | ProtocolError::CursorExpired { .. } => Self::Incompatible,
            ProtocolError::QuotaExceeded {} | ProtocolError::LimitExceeded { .. } => Self::Quota,
            ProtocolError::RateLimited { .. }
            | ProtocolError::TemporarilyUnavailable { .. }
            | ProtocolError::UploadNotReady { .. } => Self::Temporary,
            _ => Self::Permanent,
        }
    }
    pub fn automatic_retry(self) -> bool {
        matches!(self, Self::Temporary | Self::Cancelled)
    }
}
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Waiting,
    Sending,
    Unknown,
    Confirmed,
    Conflict,
    Failed,
}
impl Phase {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "waiting" => Ok(Self::Waiting),
            "sending" => Ok(Self::Sending),
            "unknown" => Ok(Self::Unknown),
            "confirmed" => Ok(Self::Confirmed),
            "conflict" => Ok(Self::Conflict),
            "failed" => Ok(Self::Failed),
            _ => Err(Error::Invalid),
        }
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    pub operation_id: OperationId,
    pub phase: Phase,
    pub attempts: u32,
    pub next_attempt_at: Option<i64>,
    pub failure: Option<FailureKind>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueStatus {
    pub paused: bool,
    pub prepared: u64,
    pub pending: u64,
    pub held: u64,
    pub head: Option<Head>,
}

pub(crate) fn now_ms() -> Result<i64> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Error::Invalid)?
        .as_millis();
    i64::try_from(ms).map_err(|_| Error::Invalid)
}
/// Equal jitter: positive delay, capped exponential growth, no synchronized retries.
pub fn retry_delay_ms(attempt: u32, entropy: u64) -> u64 {
    let ceiling = (1000u64 << attempt.saturating_sub(1).min(5)).min(30_000);
    ceiling / 2 + entropy % (ceiling / 2 + 1)
}
pub(crate) fn eligible(db: &Connection, binding: &Binding, id: &str, now: i64) -> Result<bool> {
    if now < 0 {
        return Err(Error::Invalid);
    }
    let paused: bool = db.query_row(
        "SELECT coalesce((SELECT paused FROM queue_control WHERE binding_id=?1),0)",
        [&binding.id],
        |r| r.get(0),
    )?;
    let due:i64=db.query_row("SELECT coalesce((SELECT next_at_ms FROM queue_attempts WHERE binding_id=?1 AND operation_id=?2),0)",params![binding.id,id],|r|r.get(0))?;
    Ok(!paused && due <= now)
}
impl Store {
    pub fn record_transport_failure(
        &mut self,
        binding: &Binding,
        id: &OperationId,
        error: &Error,
    ) -> Result<()> {
        let (kind, delay) = match error {
            Error::ReconciliationRequired => (FailureKind::Incompatible, None),
            Error::Transport {
                kind,
                retry_after_ms,
            } => (*kind, *retry_after_ms),
            // Legacy/test adapters cannot prove a permanent server outcome.
            _ => (FailureKind::Temporary, None),
        };
        let mut entropy = [0; 8];
        getrandom::fill(&mut entropy).map_err(|_| Error::Invalid)?;
        self.queue_failure(
            binding,
            id,
            kind,
            now_ms()?,
            u64::from_le_bytes(entropy),
            delay,
        )
    }
    pub fn pause_queue(&self, binding: &Binding, paused: bool) -> Result<()> {
        self.require(binding)?;
        self.db.execute("INSERT INTO queue_control VALUES(?1,?2) ON CONFLICT(binding_id) DO UPDATE SET paused=excluded.paused",params![binding.id,paused])?;
        Ok(())
    }
    pub fn queue_status(&self, binding: &Binding) -> Result<QueueStatus> {
        self.require(binding)?;
        let paused = self.db.query_row(
            "SELECT coalesce((SELECT paused FROM queue_control WHERE binding_id=?1),0)",
            [&binding.id],
            |r| r.get(0),
        )?;
        let mut query=self.db.prepare("SELECT q.operation_id,q.state,coalesce(a.attempts,0),coalesce(a.next_at_ms,0),a.failure_json FROM queue q LEFT JOIN queue_attempts a ON a.binding_id=q.binding_id AND a.operation_id=q.operation_id WHERE q.binding_id=?1 AND q.state!='confirmed' AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) ORDER BY q.ordinal LIMIT 1")?;
        let row: Option<(String, String, u32, i64, Option<String>)> = query
            .query_row([&binding.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .optional()?;
        let head = row
            .map(|(id, phase, attempts, due, failure)| {
                Ok::<_, Error>(Head {
                    operation_id: id.try_into().map_err(|_| Error::Invalid)?,
                    phase: Phase::parse(&phase)?,
                    attempts,
                    next_attempt_at: (due > 0).then_some(due),
                    failure: failure
                        .map(|value| serde_json::from_str(&value).map_err(|_| Error::Invalid))
                        .transpose()?,
                })
            })
            .transpose()?;
        Ok(QueueStatus {
            paused,
            prepared: self.unsubmitted_saves(binding)?,
            pending: self.pending(binding)?,
            held: self.epoch_held_count(binding)?,
            head,
        })
    }
    pub fn epoch_held_count(&self, binding: &Binding) -> Result<u64> {
        self.require(binding)?;
        let count:i64=self.db.query_row("SELECT (SELECT count(*) FROM epoch_held_saves h JOIN local_saves s ON s.id=h.save_id WHERE s.binding_id=?1 AND s.state IN ('prepared','saved','uncertain'))+(SELECT count(*) FROM epoch_held_operations h WHERE h.binding_id=?1 AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=h.binding_id AND r.operation_id=h.operation_id) AND NOT EXISTS(SELECT 1 FROM local_saves s JOIN epoch_held_saves es ON es.save_id=s.id WHERE s.binding_id=h.binding_id AND s.operation_id=h.operation_id))",[&binding.id],|row|row.get(0))?;
        count.try_into().map_err(|_| Error::Invalid)
    }
    /// Only an in-flight/unknown request can acquire transport failure metadata.
    /// Known permanent failures stop automatic work but retain the exact request.
    pub fn queue_failure(
        &mut self,
        binding: &Binding,
        id: &OperationId,
        kind: FailureKind,
        now: i64,
        entropy: u64,
        retry_after_ms: Option<u64>,
    ) -> Result<()> {
        self.require_saved_binding(binding)?;
        if now < 0 {
            return Err(Error::Invalid);
        }
        let tx = self.db.transaction()?;
        let (state, receipt): (String, Option<String>) = tx.query_row(
            "SELECT state,receipt FROM queue WHERE binding_id=?1 AND operation_id=?2",
            params![binding.id, id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if !matches!(state.as_str(), "sending" | "unknown") || receipt.is_some() {
            return Err(Error::Invalid);
        }
        let attempts:u32=tx.query_row("SELECT coalesce((SELECT attempts FROM queue_attempts WHERE binding_id=?1 AND operation_id=?2),0)",params![binding.id,id.as_str()],|r|r.get(0))?;
        let attempts = attempts.saturating_add(1);
        let delay = if kind == FailureKind::Temporary {
            retry_delay_ms(attempts, entropy).max(retry_after_ms.unwrap_or(0).min(86_400_000))
        } else {
            0
        };
        let due = if kind == FailureKind::Temporary {
            now.checked_add(i64::try_from(delay).map_err(|_| Error::Invalid)?)
                .ok_or(Error::Invalid)?
        } else {
            0
        };
        let phase = match kind {
            FailureKind::Temporary | FailureKind::Cancelled => "unknown",
            FailureKind::Conflict => "conflict",
            _ => "failed",
        };
        tx.execute(
            "UPDATE queue SET state=?3 WHERE binding_id=?1 AND operation_id=?2",
            params![binding.id, id.as_str(), phase],
        )?;
        tx.execute("INSERT INTO queue_attempts VALUES(?1,?2,?3,?4,?5) ON CONFLICT(binding_id,operation_id) DO UPDATE SET attempts=excluded.attempts,next_at_ms=excluded.next_at_ms,failure_json=excluded.failure_json",params![binding.id,id.as_str(),attempts,due,serde_json::to_string(&kind).map_err(|_|Error::Invalid)?])?;
        tx.commit()?;
        Ok(())
    }
    /// A manual transport retry never changes a cached authoritative server outcome.
    pub fn retry_queue_head(&mut self, binding: &Binding) -> Result<()> {
        self.require(binding)?;
        let tx = self.db.transaction()?;
        let row:Option<(String,String,Option<String>)>=tx.query_row("SELECT operation_id,state,receipt FROM queue q WHERE binding_id=?1 AND state!='confirmed' AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) ORDER BY ordinal LIMIT 1",[&binding.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((id, state, receipt)) = row {
            if receipt.is_some() || matches!(state.as_str(), "sending" | "conflict") {
                return Err(Error::Invalid);
            }
            tx.execute("UPDATE queue SET state=CASE WHEN state='failed' THEN 'unknown' ELSE state END WHERE binding_id=?1 AND operation_id=?2",params![binding.id,id])?;
            tx.execute(
                "UPDATE queue_attempts SET next_at_ms=0 WHERE binding_id=?1 AND operation_id=?2",
                params![binding.id, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}
