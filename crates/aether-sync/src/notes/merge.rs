//! Recovery buffers are separate from original notes and immutable requests.
//! Keep prior buffer snapshots so a stale writer can never destroy newer work.
use super::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeDraft {
    pub source_id: String,
    pub content: String,
    pub version: u32,
}

impl Store {
    pub fn note_retained_list(&self, binding: &Binding) -> Result<Vec<NoteConflict>> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT id,path,state_json,draft_bytes IS NOT NULL FROM note_incoming WHERE binding_id=?1 AND state='conflict' ORDER BY rowid DESC")?;
        let rows = query.query_map([&binding.id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, bool>(3)?,
            ))
        })?;
        let mut seen = std::collections::HashSet::new();
        let mut entries = Vec::new();
        for row in rows {
            let (id, path, state, has_draft) = row?;
            let server: FileState = decode(&state)?;
            if seen.insert(server.file_id().as_str().to_owned()) {
                entries.push(NoteConflict {
                    id,
                    path,
                    server,
                    has_draft,
                });
            }
        }
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }
    pub fn note_version_history(&self, binding: &Binding, id: &str) -> Result<Vec<NoteConflict>> {
        let versions = self.note_versions(binding, id)?;
        let mut query=self.db.prepare("SELECT id,path,state_json,draft_bytes IS NOT NULL FROM note_incoming WHERE binding_id=?1 AND file_id=?2 AND state='conflict' ORDER BY rowid DESC")?;
        let rows = query.query_map(
            params![binding.id, versions.server.file_id().as_str()],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )?;
        rows.map(|row| {
            let (id, path, server, has_draft) = row?;
            Ok(NoteConflict {
                id,
                path,
                server: decode(&server)?,
                has_draft,
            })
        })
        .collect()
    }
    /// Preserve editor text displaced by an explicit merged result. This private
    /// resolved record must commit before the original file can be replaced.
    pub fn retain_conflict_draft(&self, binding: &Binding, id: &str, draft: &str) -> Result<()> {
        self.require(binding)?;
        if draft.len() > MAX_FILE_BYTES as usize {
            return Err(Error::Invalid);
        }
        let next = crate::identifier()?;
        let tx = rusqlite::Transaction::new_unchecked(
            &self.db,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let changed = tx.execute("INSERT INTO note_incoming(id,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,draft_bytes,observed_bytes,cursor_json,state,resolved) SELECT ?3,binding_id,file_id,path,state_json,base_json,bytes,expected_hash,local_bytes,?4,observed_bytes,cursor_json,'conflict',1 FROM note_incoming WHERE id=?1 AND binding_id=?2 AND state='conflict'",params![id,binding.id,next,draft.as_bytes()])?;
        if changed != 1 {
            return Err(Error::Binding);
        }
        tx.execute(
            "INSERT INTO retained_note_sources VALUES(?1,?2)",
            params![next, id],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub fn merge_draft(&self, binding: &Binding, id: &str) -> Result<Option<MergeDraft>> {
        let versions = self.note_versions(binding, id)?;
        Ok(self.db.query_row(
            "SELECT source_id,content,version FROM merge_drafts WHERE binding_id=?1 AND file_id=?2 ORDER BY version DESC LIMIT 1",
            params![binding.id,versions.server.file_id().as_str()],
            |r| Ok(MergeDraft{source_id:r.get(0)?,content:r.get(1)?,version:r.get(2)?}),
        ).optional()?)
    }

    pub fn save_merge_draft(
        &mut self,
        binding: &Binding,
        id: &str,
        content: &str,
        expected: u32,
    ) -> Result<MergeDraft> {
        if content.len() > MAX_FILE_BYTES as usize {
            return Err(Error::Invalid);
        }
        let versions = self.note_versions(binding, id)?;
        let file = versions.server.file_id().as_str();
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let prior: u32 = tx.query_row(
            "SELECT coalesce(max(version),0) FROM merge_drafts WHERE binding_id=?1 AND file_id=?2",
            params![binding.id, file],
            |r| r.get(0),
        )?;
        if prior != expected {
            return Err(aether_core::Error::Conflict.into());
        }
        let version = prior.checked_add(1).ok_or(Error::Invalid)?;
        tx.execute(
            "INSERT INTO merge_drafts VALUES(?1,?2,?3,?4,?5)",
            params![binding.id, file, version, id, content],
        )?;
        tx.commit()?;
        Ok(MergeDraft {
            source_id: id.to_owned(),
            content: content.to_owned(),
            version,
        })
    }

    /// One current entry per file, while all earlier conflict variants stay retained.
    pub fn note_conflict_list(&self, binding: &Binding) -> Result<Vec<NoteConflict>> {
        self.require(binding)?;
        let paths = {
            let mut query = self.db.prepare("SELECT DISTINCT path FROM note_incoming WHERE binding_id=?1 AND state='conflict' AND resolved=0 AND json_extract(cursor_json,'$.epoch')=?2 ORDER BY path")?;
            let rows = query
                .query_map(params![binding.id, binding.epoch.as_str()], |r| {
                    r.get::<_, String>(0)
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            rows
        };
        let mut files = std::collections::HashSet::new();
        let mut result = Vec::new();
        for path in paths {
            for entry in self.note_conflicts(binding, &path)? {
                if files.insert(entry.server.file_id().as_str().to_owned()) {
                    result.push(entry);
                }
            }
        }
        Ok(result)
    }
}
