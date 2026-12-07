//! Common-base bytes are private recovery data. A hash or filename alone is not
//! a three-way merge base; return absence explicitly when bytes are unavailable.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

pub(crate) fn retain(
    db: &rusqlite::Connection,
    binding: &Binding,
    base: &Base,
    bytes: &[u8],
) -> Result<()> {
    verify(&base.file, Some(bytes))?;
    let FileState::Live {
        file_id, revision, ..
    } = &base.file
    else {
        return Err(Error::Invalid);
    };
    let prior: Option<(String, Vec<u8>)> = db.query_row(
        "SELECT state_json,bytes FROM note_bases WHERE binding_id=?1 AND file_id=?2 AND epoch=?3 AND revision=?4",
        params![binding.id,file_id.as_str(),base.epoch.as_str(),revision.as_str()], |row| Ok((row.get(0)?,row.get(1)?)),
    ).optional()?;
    if let Some((state, prior)) = prior {
        if decode::<FileState>(&state).is_ok_and(|state| state == base.file) && prior == bytes {
            return Ok(());
        }
        if decode::<FileState>(&state).is_ok_and(|state| verify(&state, Some(&prior)).is_ok()) {
            return Err(Error::Invalid);
        }
        // The freshly observed original independently matches the authoritative
        // base. Repair only an invalid optional cache, never a conflicting valid
        // version, within the caller's intent transaction.
        db.execute("UPDATE note_bases SET state_json=?5,bytes=?6 WHERE binding_id=?1 AND file_id=?2 AND epoch=?3 AND revision=?4",params![binding.id,file_id.as_str(),base.epoch.as_str(),revision.as_str(),json(&base.file)?,bytes])?;
        return Ok(());
    }
    db.execute(
        "INSERT INTO note_bases VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            binding.id,
            file_id.as_str(),
            base.epoch.as_str(),
            revision.as_str(),
            json(&base.file)?,
            bytes
        ],
    )?;
    Ok(())
}

pub(super) fn content(
    db: &rusqlite::Connection,
    binding: &Binding,
    base: &Base,
) -> Result<Option<Vec<u8>>> {
    let FileState::Live {
        file_id,
        revision: rev,
        sha256,
        ..
    } = &base.file
    else {
        return Ok(None);
    };
    let cached: Option<(String, Vec<u8>)> = db.query_row(
        "SELECT state_json,bytes FROM note_bases WHERE binding_id=?1 AND file_id=?2 AND epoch=?3 AND revision=?4",
        params![binding.id,file_id.as_str(),base.epoch.as_str(),rev.as_str()], |row| Ok((row.get(0)?,row.get(1)?)),
    ).optional()?;
    let mut corrupt = false;
    if let Some((state, bytes)) = cached {
        if decode::<FileState>(&state).is_ok_and(|state| state == base.file)
            && verify(&base.file, Some(&bytes)).is_ok()
        {
            return Ok(Some(bytes));
        }
        corrupt = true;
    }
    if let Some(Content::Inline { base64, .. }) = &base.content {
        if base64.len() <= (MAX_FILE_BYTES as usize).div_ceil(3) * 4 {
            if let Ok(bytes) = STANDARD.decode(base64) {
                if verify(&base.file, Some(&bytes)).is_ok() {
                    return Ok(Some(bytes));
                }
            }
        }
        corrupt = true;
    }
    // Older schemas already retain many bases as initial/incoming/queued bytes.
    // Scope candidates by binding and file identity, then verify exact content
    // against the retained base state rather than guessing a server revision.
    let sql = "SELECT f.bytes FROM initial_files f JOIN initial_transfers t ON t.id=f.transfer_id WHERE (t.binding_id=?1 OR t.output_binding=?1) AND f.file_id=?2 AND f.bytes IS NOT NULL AND json_extract(f.state_json,'$.sha256')=?3
        UNION ALL SELECT f.bytes FROM reconciliation_files f JOIN reconciliation_runs r ON r.id=f.run_id WHERE r.binding_id=?1 AND f.file_id=?2 AND json_extract(f.state_json,'$.sha256')=?3
        UNION ALL SELECT bytes FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND bytes IS NOT NULL AND json_extract(state_json,'$.sha256')=?3
        UNION ALL SELECT bytes FROM local_saves WHERE binding_id=?1 AND file_id=?2 AND after_hash=?3
        UNION ALL SELECT o.bytes FROM namespace_objects o JOIN namespace_jobs j ON j.id=o.job_id JOIN json_each(j.remote_json,'$.files') f WHERE j.binding_id=?1 AND json_extract(f.value,'$.fileId')=?2 AND o.sha256=?3 AND json_extract(f.value,'$.sha256')=?3";
    let mut query = db.prepare(sql)?;
    for row in query.query_map(
        params![binding.id, file_id.as_str(), sha256.as_str()],
        |row| row.get::<_, Vec<u8>>(0),
    )? {
        let bytes = row?;
        if verify(&base.file, Some(&bytes)).is_ok() {
            return Ok(Some(bytes));
        }
        corrupt = true;
    }
    if corrupt {
        Err(Error::Invalid)
    } else {
        Ok(None)
    }
}
