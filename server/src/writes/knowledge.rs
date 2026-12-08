//! Disposable knowledge queries share the desktop index and never index unregistered files.
use super::{planning::load_state, *};
use aether_core::indexing::{Index, SearchQuery};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum KnowledgeQuery {
    Search { query: SearchQuery },
    Graph,
    Inspect { file_id: FileId },
    Suggestions { text: String },
}

impl Store {
    pub fn portable_settings(&self, actor: &Actor, vault: &VaultId) -> Result<serde_json::Value> {
        let _gate = self.read_gate(actor, vault)?;
        let snapshot = aether_core::portable_settings::load(&self.vault(vault)?)?;
        let db = self.connection()?;
        let id: Option<String> = db
            .query_row(
                "SELECT id FROM files WHERE vault_id=?1 AND path=?2 AND deleted=0",
                params![vault.as_str(), aether_core::portable_settings::PATH],
                |row| row.get(0),
            )
            .optional()?;
        let state = id
            .map(|id| load_state(&db, vault, &scalar(id)?))
            .transpose()?
            .flatten();
        let mut value = serde_json::to_value(snapshot).map_err(|_| Error::Task)?;
        value["file"] = serde_json::to_value(state).map_err(|_| Error::Task)?;
        Ok(value)
    }
    pub fn knowledge(
        &self,
        actor: &Actor,
        vault: &VaultId,
        query: KnowledgeQuery,
    ) -> Result<serde_json::Value> {
        let _gate = self.read_gate(actor, vault)?;
        match &query {
            KnowledgeQuery::Search { query } => {
                if [
                    &query.text,
                    &query.path,
                    &query.tag,
                    &query.property,
                    &query.value,
                ]
                .iter()
                .any(|value| value.len() > 8192)
                    || query.offset > 10_000
                {
                    return invalid();
                }
            }
            KnowledgeQuery::Suggestions { text } if text.len() > 4096 => return invalid(),
            _ => {}
        }
        let db = self.connection()?;
        let inspection_path = if let KnowledgeQuery::Inspect { file_id } = &query {
            let state = load_state(&db, vault, file_id)?
                .ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
            if !matches!(state, FileState::Live { .. }) {
                return invalid();
            }
            Some(state_path(&state).to_owned())
        } else {
            None
        };
        let rows = db.prepare("SELECT path,sha256,byte_length FROM files WHERE vault_id=?1 AND deleted=0 AND (lower(path) LIKE '%.md' OR lower(path) LIKE '%.markdown') ORDER BY path LIMIT 2049")?
            .query_map([vault.as_str()], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, u32>(2)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if rows.len() > 2048
            || rows
                .iter()
                .map(|(_, _, bytes)| u64::from(*bytes))
                .sum::<u64>()
                > 8 * 1024 * 1024
        {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let files = self.vault(vault)?;
        let mut notes = Vec::new();
        for (path, hash, length) in rows {
            let bytes = files.read_bytes(&path, u64::from(length))?;
            if bytes.len() as u64 != u64::from(length) || revision(&bytes) != hash {
                return Err(Error::IntegrityBlocked);
            }
            // Unsupported encodings remain ordinary files, excluded from text queries.
            if let Ok(text) = String::from_utf8(bytes) {
                notes.push((path, text.trim_start_matches('\u{feff}').to_owned()));
            }
        }
        let cache = self
            .layout
            .metadata
            .join(format!("knowledge-{}.sqlite", vault.as_str()));
        for suffix in ["", "-wal", "-shm"] {
            let path = self
                .layout
                .metadata
                .join(format!("knowledge-{}.sqlite{suffix}", vault.as_str()));
            if std::fs::symlink_metadata(&path).is_ok() {
                crate::layout::check_entry(&path)?;
            }
        }
        let index = Index::open(&cache)?;
        index.reconcile_snapshot(&notes)?;
        let value = match query {
            KnowledgeQuery::Search { query } => serde_json::to_value(index.search(&query)?),
            KnowledgeQuery::Graph => serde_json::to_value(index.graph()?),
            KnowledgeQuery::Inspect { .. } => serde_json::to_value(
                index.inspect(inspection_path.as_deref().ok_or(Error::Schema)?)?,
            ),
            KnowledgeQuery::Suggestions { text } => {
                serde_json::to_value(index.link_suggestions(&text)?)
            }
        };
        value.map_err(|_| Error::Task)
    }
}
