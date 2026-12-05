//! Only a known rejected, independent group can be bypassed. Unknown results,
//! waiting predecessors and shared identities/destinations remain barriers.
use super::*;
use std::collections::HashSet;

fn resources(
    db: &rusqlite::Connection,
    binding: &Binding,
    op: &Operation,
) -> Result<HashSet<String>> {
    let mut keys = HashSet::new();
    for change in &op.changes {
        let file = change.file_id();
        keys.insert(format!("id:{}", file.as_str()));
        let base: Option<String> = db
            .query_row(
                "SELECT json FROM bases WHERE binding_id=?1 AND file_id=?2",
                params![binding.id, file.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(base) = base {
            let base: Base = decode(&base)?;
            let path = match &base.file {
                FileState::Live { path, .. } | FileState::Deleted { path, .. } => path,
            };
            keys.insert(format!("path:{}", path.as_str().to_lowercase()));
        }
        if let Change::Create { path, .. } | Change::Rename { path, .. } = change {
            keys.insert(format!("path:{}", path.as_str().to_lowercase()));
        }
    }
    Ok(keys)
}

pub(crate) fn can_follow_conflicts(
    db: &rusqlite::Connection,
    binding: &Binding,
    candidate: &Operation,
) -> Result<bool> {
    let resources = resources(db, binding, candidate)?;
    let mut query = db.prepare("SELECT body,state,receipt FROM queue q WHERE binding_id=?1 AND state!='confirmed' AND ordinal<coalesce((SELECT ordinal FROM queue WHERE binding_id=?1 AND operation_id=?2),9223372036854775807) AND NOT EXISTS(SELECT 1 FROM resolved_operations r WHERE r.binding_id=q.binding_id AND r.operation_id=q.operation_id) AND NOT EXISTS(SELECT 1 FROM epoch_held_operations h WHERE h.binding_id=q.binding_id AND h.operation_id=q.operation_id) ORDER BY ordinal")?;
    let rows = query.query_map(params![binding.id, candidate.operation_id.as_str()], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<String>>(2)?,
        ))
    })?;
    for row in rows {
        let (body, state, receipt) = row?;
        if state != "conflict" {
            return Ok(false);
        }
        let prior = crate::records::operation(binding, &body)?;
        let Some(receipt) = receipt else {
            return Ok(false);
        };
        let Message::OperationResult(result) =
            decode_json(&receipt).map_err(|_| Error::Invalid)?.message
        else {
            return Err(Error::Invalid);
        };
        if result.vault_id != prior.vault_id
            || result.device_id != prior.device_id
            || result.operation_id != prior.operation_id
        {
            return Err(Error::Binding);
        }
        if !matches!(&result.outcome,OperationOutcome::Rejected{error:ProtocolError::Conflict{file_id,..}} if prior.changes.iter().any(|change|change.file_id()==file_id))
        {
            return Ok(false);
        }
        if !resources.is_disjoint(&self::resources(db, binding, &prior)?) {
            return Ok(false);
        }
    }
    Ok(true)
}
