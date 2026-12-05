//! A saved candidate already present on the server needs no additional write.
//! In-flight/unknown requests retain their exact identity until an outcome exists.
use super::*;

pub(crate) fn settle(
    db: &rusqlite::Connection,
    binding: &Binding,
    state: &FileState,
    operation: Option<&OperationId>,
) -> Result<()> {
    let FileState::Live {
        file_id,
        path,
        sha256,
        byte_length,
        ..
    } = state
    else {
        return Ok(());
    };
    if crate::reconcile::mapping_held(db, binding, file_id)? {
        return Ok(());
    }
    let ids = {
        let mut query = db.prepare("SELECT id FROM local_saves s WHERE binding_id=?1 AND file_id=?2 AND path=?3 AND state='saved' AND after_hash=?4 AND (?5 IS NULL OR coalesce(operation_id,'op_'||id)=?5) AND NOT EXISTS(SELECT 1 FROM epoch_held_saves h WHERE h.save_id=s.id) ORDER BY rowid")?;
        let rows = query
            .query_map(
                params![
                    binding.id,
                    file_id.as_str(),
                    path.as_str(),
                    sha256.as_str(),
                    operation.map(OperationId::as_str)
                ],
                |row| row.get::<_, String>(0),
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows
    };
    for id in ids {
        let (bytes, operation): (Vec<u8>, Option<String>) = db.query_row(
            "SELECT bytes,operation_id FROM local_saves WHERE id=?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        verify(state, Some(&bytes))?;
        let operation = operation.unwrap_or_else(|| format!("op_{id}"));
        let queued: Option<(String, String)> = db
            .query_row(
                "SELECT state,body FROM queue WHERE binding_id=?1 AND operation_id=?2",
                params![binding.id, operation],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((phase, body)) = queued {
            if !matches!(phase.as_str(), "waiting" | "conflict" | "confirmed") {
                continue;
            }
            let envelope = decode_json(&body).map_err(|_| Error::Invalid)?;
            let Message::Operation(request) = envelope.message else {
                return Err(Error::Invalid);
            };
            if request.vault_id != binding.vault_id
                || request.device_id != binding.device_id
                || request.epoch != binding.epoch
                || request.operation_id.as_str() != operation
            {
                return Err(Error::Binding);
            }
            let [Change::Update {
                file_id: candidate,
                content,
                ..
            }] = request.changes.as_slice()
            else {
                continue;
            };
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
            if candidate != file_id || hash != sha256 || length != byte_length {
                return Err(Error::Invalid);
            }
            db.execute(
                "INSERT OR IGNORE INTO resolved_operations VALUES(?1,?2)",
                params![binding.id, operation],
            )?;
        }
        db.execute(
            "UPDATE local_saves SET state='confirmed' WHERE id=?1 AND state='saved'",
            [&id],
        )?;
    }
    Ok(())
}
