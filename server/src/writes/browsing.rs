//! Read-only browser navigation, under the same authorization/recovery gate as writes.
use super::{planning::load_state, *};
use aether_core::{links, markdown, navigation, rendering};
use base64::{engine::general_purpose::STANDARD, Engine};

const PAGE_FILES: usize = 128;
const MAX_RENDER_BYTES: usize = 256 * 1024;
const MAX_CATALOG_FILES: usize = 2048;
const MAX_CATALOG_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePage {
    pub files: Vec<FileState>,
    pub cursor: Cursor,
    pub next_after: Option<FileId>,
    pub has_more: bool,
}

#[derive(Serialize)]
pub struct BrowserNote {
    pub state: FileState,
    pub base64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachmentImport {
    pub file_id: FileId,
    pub name: String,
    pub content: Content,
    pub root_images: bool,
    pub preferences: aether_core::attachment_import::ImportPreferences,
}

fn current_cursor(db: &Connection, vault: &VaultId) -> Result<Cursor> {
    let (epoch, sequence): (String, i64) = db.query_row(
        "SELECT epoch,journal_sequence FROM vaults WHERE id=?1",
        [vault.as_str()],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(Cursor {
        epoch: scalar(epoch)?,
        sequence: scalar(sequence.to_string())?,
    })
}

fn markdown_state(db: &Connection, vault: &VaultId, file: &FileId) -> Result<FileState> {
    let state = document_state(db, vault, file)?;
    if state_path(&state).to_lowercase().ends_with(".canvas") {
        return invalid();
    }
    Ok(state)
}
fn document_state(db: &Connection, vault: &VaultId, file: &FileId) -> Result<FileState> {
    let state = load_state(db, vault, file)?.ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
    if !matches!(state, FileState::Live { .. }) {
        return protocol(ProtocolError::NotFound {});
    }
    let path = state_path(&state).to_lowercase();
    if !path.ends_with(".md") && !path.ends_with(".markdown") && !path.ends_with(".canvas") {
        return invalid();
    }
    Ok(state)
}

impl Store {
    pub fn plan_attachment(
        &self,
        actor: &Actor,
        vault: &VaultId,
        input: &AttachmentImport,
    ) -> Result<aether_core::attachment_import::Imported> {
        let _gate = self.read_gate(actor, vault)?;
        let db = self.connection()?;
        let source = document_state(&db, vault, &input.file_id)?;
        if !matches!(input.content, Content::Upload { .. }) {
            return invalid();
        }
        let bytes =
            planning::content_bytes(&db, vault, &scalar(actor.device.clone())?, &input.content)?;
        aether_core::attachment_import::plan_import(
            &self.vault(vault)?,
            state_path(&source),
            &input.name,
            &bytes,
            input.root_images,
            &input.preferences,
        )
        .map_err(|_| Error::Protocol(ProtocolError::InvalidRequest {}))
    }

    pub fn resolve_attachment(
        &self,
        actor: &Actor,
        vault: &VaultId,
        source: &FileId,
        target: &str,
        wiki: bool,
    ) -> Result<FileState> {
        let _gate = self.read_gate(actor, vault)?;
        let db = self.connection()?;
        let source = document_state(&db, vault, source)?;
        if target.len() > 4096 {
            return invalid();
        }
        let path = aether_core::attachments::resolve(
            &self.vault(vault)?,
            &attachment_origin(&source),
            target,
            wiki,
        )
        .map_err(|_| Error::Protocol(ProtocolError::NotFound {}))?;
        let id: Option<String> = db
            .query_row(
                "SELECT id FROM files WHERE vault_id=?1 AND path=?2 AND deleted=0",
                params![vault.as_str(), path],
                |r| r.get(0),
            )
            .optional()?;
        let id = id.ok_or(Error::Protocol(ProtocolError::NotFound {}))?;
        load_state(&db, vault, &scalar(id)?)?.ok_or(Error::Schema)
    }

    pub fn browser_note(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
    ) -> Result<BrowserNote> {
        let note = self.read_file_limited(actor, vault, file, u64::from(MAX_INLINE_BYTES))?;
        let path = state_path(&note.state).to_lowercase();
        if !path.ends_with(".md") && !path.ends_with(".markdown") && !path.ends_with(".canvas") {
            return invalid();
        }
        Ok(BrowserNote {
            state: note.state,
            base64: STANDARD.encode(note.bytes),
        })
    }
    /// A flat, ID-based catalog lets clients derive folders without inventing file identity.
    /// Every subsequent page must retain the original epoch/sequence; changes require a restart.
    pub fn file_page(
        &self,
        actor: &Actor,
        vault: &VaultId,
        after: Option<&FileId>,
        through: Option<&Cursor>,
    ) -> Result<FilePage> {
        let _gate = self.read_gate(actor, vault)?;
        let db = self.connection()?;
        let cursor = current_cursor(&db, vault)?;
        if after.is_some() && through.is_none() {
            return invalid();
        }
        if let Some(expected) = through {
            if expected.epoch != cursor.epoch {
                return protocol(ProtocolError::EpochMismatch {
                    current_epoch: cursor.epoch,
                });
            }
            if expected != &cursor {
                return Err(Error::CatalogChanged);
            }
        }
        let ids = db.prepare("SELECT id FROM files WHERE vault_id=?1 AND deleted=0 AND id>?2 ORDER BY id LIMIT ?3")?
            .query_map(params![vault.as_str(),after.map_or("",FileId::as_str),(PAGE_FILES+1) as i64],|r|r.get::<_,String>(0))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        let has_more = ids.len() > PAGE_FILES;
        let mut files = Vec::new();
        for id in ids.into_iter().take(PAGE_FILES) {
            let id = scalar(id)?;
            files.push(load_state(&db, vault, &id)?.ok_or(Error::Schema)?);
        }
        let next_after = files.last().map(|state| state.file_id().clone());
        Ok(FilePage {
            files,
            cursor,
            next_after,
            has_more,
        })
    }

    pub fn render_note(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
        content: &str,
        anchor: Option<&str>,
    ) -> Result<rendering::Document> {
        {
            let _gate = self.read_gate(actor, vault)?;
            markdown_state(&*self.connection()?, vault, file)?;
        }
        if content.len() > MAX_RENDER_BYTES || anchor.is_some_and(|s| s.len() > 4096) {
            return protocol(ProtocolError::LimitExceeded {
                limit: LimitKind::RequestBytes,
            });
        }
        Ok(match anchor {
            Some(anchor) => rendering::fragment(content, anchor).map_err(navigation_error)?,
            None => rendering::render(content)?,
        })
    }

    pub fn locate_note_anchor(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
        content: &str,
        anchor: &str,
    ) -> Result<navigation::Location> {
        {
            let _gate = self.read_gate(actor, vault)?;
            markdown_state(&*self.connection()?, vault, file)?;
        }
        if content.len() > MAX_RENDER_BYTES || anchor.len() > 4096 {
            return protocol(ProtocolError::LimitExceeded {
                limit: LimitKind::RequestBytes,
            });
        }
        navigation::locate(content, anchor).map_err(navigation_error)
    }

    pub fn resolve_note_link(
        &self,
        actor: &Actor,
        vault: &VaultId,
        file: &FileId,
        target: &str,
        wiki: bool,
    ) -> Result<links::Resolution> {
        let _gate = self.read_gate(actor, vault)?;
        let db = self.connection()?;
        let source = markdown_state(&db, vault, file)?;
        if target.len() > 4096 {
            return invalid();
        }
        let normalized;
        let target = if wiki {
            target
        } else {
            let (path, anchor) = target.split_once('#').unwrap_or((target, ""));
            let path = if path.is_empty() {
                state_path(&source).to_owned()
            } else {
                aether_core::attachments::relative_target(state_path(&source), path)?
            };
            self.vault(vault)?.note_path(&path)?;
            normalized = if anchor.is_empty() {
                path
            } else {
                format!("{path}#{anchor}")
            };
            &normalized
        };
        // A bounded disposable catalog reuses core's complete resolution rules,
        // including aliases and ambiguities; no second resolver is maintained.
        let notes=db.prepare("SELECT path,sha256,byte_length FROM files WHERE vault_id=?1 AND deleted=0 AND (lower(path) LIKE '%.md' OR lower(path) LIKE '%.markdown') ORDER BY id LIMIT ?2")?
            .query_map(params![vault.as_str(),(MAX_CATALOG_FILES+1) as i64],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,u32>(2)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        if notes.len() > MAX_CATALOG_FILES
            || notes.iter().map(|(_, _, len)| u64::from(*len)).sum::<u64>() > MAX_CATALOG_BYTES
        {
            return protocol(ProtocolError::QuotaExceeded {});
        }
        let catalog = Connection::open_in_memory()?;
        catalog.execute_batch(
            "CREATE TABLE notes(path TEXT PRIMARY KEY,path_key TEXT,stem_key TEXT);",
        )?;
        links::create_aliases(&catalog)?;
        let files = self.vault(vault)?;
        for (path, hash, len) in notes {
            let bytes = files.read_bytes(&path, u64::from(len))?;
            if revision(&bytes) != hash {
                return Err(Error::IntegrityBlocked);
            }
            catalog.execute(
                "INSERT INTO notes VALUES(?1,?2,?3)",
                params![path, links::key(&path), links::stem(&path)],
            )?;
            if let Ok(text) = std::str::from_utf8(&bytes) {
                links::insert_aliases(&catalog, &path, &markdown::parse(text))?;
            }
        }
        Ok(links::resolve(&catalog, state_path(&source), target)?)
    }
}

fn navigation_error(error: aether_core::Error) -> Error {
    match error {
        aether_core::Error::Navigation(_) => Error::Protocol(ProtocolError::NotFound {}),
        other => Error::Core(other),
    }
}

fn attachment_origin(state: &FileState) -> String {
    let path = state_path(state);
    if path.to_lowercase().ends_with(".canvas") {
        format!("{path}.md")
    } else {
        path.to_owned()
    }
}
