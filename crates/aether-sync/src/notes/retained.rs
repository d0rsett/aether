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
    pub server: FileState,
    pub server_bytes: Option<Vec<u8>>,
    pub local_bytes: Option<Vec<u8>>,
    pub draft_bytes: Option<Vec<u8>>,
    pub observed_bytes: Option<Vec<u8>>,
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
        conflicts.sort_by(|a, b| file_revision(&b.server).cmp(&file_revision(&a.server)));
        Ok(conflicts)
    }
    pub fn note_versions(&self, binding: &Binding, id: &str) -> Result<NoteVersions> {
        self.require(binding)?;
        let (base,state,bytes):(String,String,VersionBytes)=self.db.query_row("SELECT base_json,state_json,bytes,local_bytes,draft_bytes,observed_bytes FROM note_incoming WHERE id=?1 AND binding_id=?2",params![id,binding.id],|r|Ok((r.get(0)?,r.get(1)?,VersionBytes{server:r.get(2)?,local:r.get(3)?,draft:r.get(4)?,observed:r.get(5)?})))?;
        let server: FileState = decode(&state)?;
        let base: Base = decode(&base)?;
        let epoch_source =
            base.epoch == binding.epoch || self.retained_epoch_source(binding, id, &base.epoch)?;
        if !epoch_source || base.file.file_id() != server.file_id() {
            return Err(Error::Binding);
        }
        verify(&server, bytes.server.as_deref())?;
        Ok(NoteVersions {
            base,
            server,
            server_bytes: bytes.server,
            local_bytes: bytes.local,
            draft_bytes: bytes.draft,
            observed_bytes: bytes.observed,
        })
    }
}
