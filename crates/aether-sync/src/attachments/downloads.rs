//! Verified per-file acquisition; no whole-note set of binary bytes in memory.
use super::*;

impl Store {
    pub(crate) fn stage_attachment_bytes(
        &self,
        binding: &Binding,
        state: &FileState,
        bytes: &[u8],
    ) -> Result<()> {
        self.require_saved_binding(binding)?;
        let FileState::Live {
            file_id,
            revision: rev,
            sha256,
            byte_length,
            ..
        } = state
        else {
            return Err(Error::Invalid);
        };
        if *byte_length > MAX_FILE_BYTES
            || bytes.len() != *byte_length as usize
            || revision(bytes) != sha256.as_str()
        {
            return Err(Error::Invalid);
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        // Retired bindings/epochs cannot consume these temporary downloads. Recovery
        // originals and conflicts live separately in incoming_attachments.
        tx.execute("DELETE FROM received_attachment_contents WHERE NOT EXISTS(SELECT 1 FROM bindings b WHERE b.id=binding_id AND b.connected=1 AND json_extract(b.json,'$.epoch')=epoch)", [])?;
        let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM received_attachment_contents WHERE binding_id=?1 AND epoch=?2 AND file_id=?3 AND revision=?4)",params![binding.id,binding.epoch.as_str(),file_id.as_str(),rev.as_str()],|r|r.get(0))?;
        if !exists {
            let used: i64 = tx.query_row(
                "SELECT coalesce(sum(length(bytes)),0) FROM received_attachment_contents",
                [],
                |r| r.get(0),
            )?;
            if used as u64 + bytes.len() as u64 > 512 * 1024 * 1024 {
                return Err(Error::Invalid);
            }
            tx.execute(
                "INSERT INTO received_attachment_contents VALUES(?1,?2,?3,?4,?5,?6)",
                params![
                    binding.id,
                    binding.epoch.as_str(),
                    file_id.as_str(),
                    rev.as_str(),
                    serde_json::to_string(state).map_err(|_| Error::Invalid)?,
                    bytes
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn received_attachment_bytes(
        &self,
        binding: &Binding,
        state: &FileState,
    ) -> Result<Option<Vec<u8>>> {
        self.require_saved_binding(binding)?;
        let FileState::Live {
            file_id,
            revision: rev,
            sha256,
            byte_length,
            ..
        } = state
        else {
            return Err(Error::Invalid);
        };
        let row:Option<(String,Vec<u8>)>=self.db.query_row("SELECT state_json,bytes FROM received_attachment_contents WHERE binding_id=?1 AND epoch=?2 AND file_id=?3 AND revision=?4",params![binding.id,binding.epoch.as_str(),file_id.as_str(),rev.as_str()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        row.map(|(saved, bytes)| {
            let saved: FileState = serde_json::from_str(&saved).map_err(|_| Error::Invalid)?;
            if saved != *state
                || bytes.len() != *byte_length as usize
                || revision(&bytes) != sha256.as_str()
            {
                return Err(Error::Invalid);
            }
            Ok(bytes)
        })
        .transpose()
    }
}
