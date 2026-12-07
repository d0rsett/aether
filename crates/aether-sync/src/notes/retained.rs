use super::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteConflict {
    pub id: String,
    pub path: String,
    pub server: FileState,
    pub has_draft: bool,
}
/// Private recovery payload. UI adapters request one version deliberately rather
/// than including note bodies in status events or conflict lists.
pub struct NoteVersions {
    pub base: Base,
    pub base_bytes: Option<Vec<u8>>,
    pub common_base: bool,
    pub base_issue: Option<BaseIssue>,
    pub server_epoch: Epoch,
    pub server: FileState,
    pub server_bytes: Option<Vec<u8>>,
    pub local_bytes: Option<Vec<u8>>,
    pub draft_bytes: Option<Vec<u8>>,
    pub observed_bytes: Option<Vec<u8>>,
}
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BaseIssue {
    Missing,
    Corrupt,
    Unreadable,
    DifferentEpoch,
}
struct VersionBytes {
    server: Option<Vec<u8>>,
    local: Option<Vec<u8>>,
    draft: Option<Vec<u8>>,
    observed: Option<Vec<u8>>,
}

impl Store {
    pub fn has_note_conflicts(&self, binding: &Binding) -> Result<bool> {
        self.require(binding)?;
        Ok(self.db.query_row("SELECT EXISTS(SELECT 1 FROM note_incoming WHERE binding_id=?1 AND state='conflict' AND resolved=0 AND json_extract(cursor_json,'$.epoch')=?2)",params![binding.id,binding.epoch.as_str()],|row|row.get(0))?)
    }
    pub fn pending_note_updates(&self, binding: &Binding, path: &str) -> Result<Vec<String>> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT id FROM note_incoming WHERE binding_id=?1 AND path=?2 AND state='prepared' ORDER BY rowid")?;
        let rows = query
            .query_map(params![binding.id, path], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    pub fn note_conflicts(&self, binding: &Binding, path: &str) -> Result<Vec<NoteConflict>> {
        self.require(binding)?;
        let mut query=self.db.prepare("SELECT id,path,state_json,draft_bytes IS NOT NULL FROM note_incoming WHERE binding_id=?1 AND path=?2 AND state='conflict' AND resolved=0 AND json_extract(cursor_json,'$.epoch')=?3 ORDER BY rowid DESC")?;
        let rows = query.query_map(params![binding.id, path, binding.epoch.as_str()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, bool>(3)?,
            ))
        })?;
        let mut conflicts = rows
            .map(|row| {
                let (id, path, state, has_draft) = row?;
                Ok(NoteConflict {
                    id,
                    path,
                    server: decode(&state)?,
                    has_draft,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        conflicts.sort_by_key(|conflict| std::cmp::Reverse(file_revision(&conflict.server)));
        Ok(conflicts)
    }
    pub fn note_versions(&self, binding: &Binding, id: &str) -> Result<NoteVersions> {
        self.require(binding)?;
        let (base,state,cursor,bytes):(String,String,String,VersionBytes)=self.db.query_row("SELECT base_json,state_json,cursor_json,bytes,local_bytes,draft_bytes,observed_bytes FROM note_incoming WHERE id=?1 AND binding_id=?2",params![id,binding.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,VersionBytes{server:r.get(3)?,local:r.get(4)?,draft:r.get(5)?,observed:r.get(6)?})))?;
        let server: FileState = decode(&state)?;
        let base: Base = decode(&base)?;
        let epoch_source =
            base.epoch == binding.epoch || self.retained_epoch_source(binding, id, &base.epoch)?;
        if !epoch_source || base.file.file_id() != server.file_id() {
            return Err(Error::Binding);
        }
        verify(&server, bytes.server.as_deref())?;
        let (base_bytes, mut base_issue) = match super::baseline::content(&self.db, binding, &base)
        {
            Ok(Some(bytes)) => (Some(bytes), None),
            Ok(None) => (None, Some(BaseIssue::Missing)),
            Err(Error::Invalid) => (None, Some(BaseIssue::Corrupt)),
            Err(Error::Database(_)) => (None, Some(BaseIssue::Unreadable)),
            Err(error) => return Err(error),
        };
        let cursor: Cursor = decode(&cursor)?;
        let common_base = base_bytes.is_some() && base.epoch == cursor.epoch;
        if base.epoch != cursor.epoch {
            base_issue = Some(BaseIssue::DifferentEpoch);
        }
        Ok(NoteVersions {
            base,
            base_bytes,
            common_base,
            base_issue,
            server_epoch: cursor.epoch,
            server,
            server_bytes: bytes.server,
            local_bytes: bytes.local,
            draft_bytes: bytes.draft,
            observed_bytes: bytes.observed,
        })
    }
}
