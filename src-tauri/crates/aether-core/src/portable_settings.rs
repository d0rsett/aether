//! Only selected attachment preferences are portable; internal metadata stays local.
use crate::{
    files::{atomic_write_checked, revision},
    vault::Vault,
    Error, Result,
};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read};

pub const PATH: &str = "aether.settings.json";
const LIMIT: usize = 8192;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableSettings {
    pub schema_version: u32,
    pub attachment_folder_path: String,
    pub use_markdown_links: bool,
    pub new_link_format: LinkFormat,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LinkFormat {
    Absolute,
    Relative,
    Shortest,
}

impl Default for PortableSettings {
    fn default() -> Self {
        Self {
            schema_version: 1,
            attachment_folder_path: "/".into(),
            use_markdown_links: false,
            new_link_format: LinkFormat::Shortest,
        }
    }
}
#[derive(Serialize)]
pub struct Snapshot {
    pub settings: PortableSettings,
    pub revision: Option<String>,
    pub source: &'static str,
}

fn read(vault: &Vault, path: &str, limit: usize) -> Result<Option<Vec<u8>>> {
    let path = vault.resolve(path, false)?;
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid());
    }
    Ok(Some(bytes))
}
fn invalid() -> Error {
    Error::InvalidPath("Проверьте настройки вложений хранилища.".into())
}

pub fn validate(vault: &Vault, settings: &PortableSettings) -> Result<()> {
    if settings.schema_version != 1 || settings.attachment_folder_path.len() > 4096 {
        return Err(invalid());
    }
    let value = serde_json::to_value(settings).map_err(|_| invalid())?;
    let folder = crate::attachment_import::folder("__settings__.md", &value)?;
    vault.resolve(&folder, true)?;
    Ok(())
}
pub fn decode(vault: &Vault, bytes: &[u8]) -> Result<PortableSettings> {
    if bytes.len() > LIMIT {
        return Err(invalid());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let settings =
        serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| invalid())?;
    validate(vault, &settings)?;
    Ok(settings)
}
pub fn load(vault: &Vault) -> Result<Snapshot> {
    if let Some(bytes) = read(vault, PATH, LIMIT)? {
        return Ok(Snapshot {
            settings: decode(vault, &bytes)?,
            revision: Some(revision(&bytes)),
            source: "portable",
        });
    }
    let mut settings = PortableSettings::default();
    let mut source = "default";
    if let Some(bytes) = read(vault, ".obsidian/app.json", 128 * 1024)? {
        let text = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
        let value: serde_json::Value =
            serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| invalid())?;
        if !value.is_object() {
            return Err(invalid());
        }
        if let Some(folder) = value.get("attachmentFolderPath") {
            settings.attachment_folder_path = folder.as_str().ok_or_else(invalid)?.into();
        }
        if let Some(format) = value.get("useMarkdownLinks") {
            settings.use_markdown_links = format.as_bool().ok_or_else(invalid)?;
        }
        if let Some(format) = value.get("newLinkFormat") {
            settings.new_link_format =
                serde_json::from_value(format.clone()).map_err(|_| invalid())?;
        }
        validate(vault, &settings)?;
        source = "obsidian";
    }
    Ok(Snapshot {
        settings,
        revision: None,
        source,
    })
}
pub fn save(vault: &Vault, settings: &PortableSettings, expected: Option<&str>) -> Result<String> {
    validate(vault, settings)?;
    let path = vault.resolve(PATH, false)?;
    if let Some(expected) = expected {
        let current = read(vault, PATH, LIMIT)?.ok_or(Error::Conflict)?;
        if revision(&current) != expected {
            return Err(Error::Conflict);
        }
    }
    let bytes = serde_json::to_vec_pretty(settings).map_err(|_| invalid())?;
    atomic_write_checked(&path, &bytes, expected.is_some(), expected)?;
    Ok(revision(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projects_only_allowed_fields_and_saves_portable_settings_with_revision_checks() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        let vault = Vault::open(temp.path())?;
        vault.create_directory(".obsidian")?;
        let original = br#"{"attachmentFolderPath":"./Assets","useMarkdownLinks":true,"newLinkFormat":"relative","secret":"must stay local","workspace":{"private":true}}"#;
        std::fs::write(temp.path().join(".obsidian/app.json"), original)?;
        let snapshot = load(&vault)?;
        assert_eq!(snapshot.source, "obsidian");
        assert!(!serde_json::to_string(&snapshot)
            .map_err(|_| invalid())?
            .contains("must stay local"));
        let revision = save(&vault, &snapshot.settings, None)?;
        assert!(save(&vault, &snapshot.settings, None).is_err());
        assert!(save(&vault, &snapshot.settings, Some("stale")).is_err());
        let mut settings = snapshot.settings;
        settings.attachment_folder_path = "Media".into();
        save(&vault, &settings, Some(&revision))?;
        assert_eq!(load(&vault)?.settings, settings);
        vault.create_directory("Folder")?;
        vault.create_note("Folder/Note.md", "")?;
        let imported = crate::attachment_import::plan_import(
            &vault,
            "Folder/Note.md",
            "picture.png",
            b"\x89PNG\r\n\x1a\nsynthetic-image",
            false,
            &Default::default(),
        )?;
        assert_eq!(imported.path, "Media/picture.png");
        assert!(imported.link.contains("../Media/picture.png"));
        vault.create_canvas("Folder/Board.canvas", "{}")?;
        let canvas_import = crate::attachment_import::plan_import(
            &vault,
            "Folder/Board.canvas",
            "board.png",
            b"\x89PNG\r\n\x1a\nsynthetic-image",
            false,
            &Default::default(),
        )?;
        assert_eq!(canvas_import.path, "Media/board.png");
        assert_eq!(
            std::fs::read(temp.path().join(".obsidian/app.json"))?,
            original
        );
        assert!(vault.transfer_inventory()?.contains_key(PATH));
        assert!(!vault
            .transfer_inventory()?
            .keys()
            .any(|path| path.starts_with(".obsidian/")));
        Ok(())
    }
    #[test]
    fn rejects_unknown_settings_versions_and_protected_or_escaping_folders() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let vault = Vault::open(temp.path())?;
        for folder in [
            "../outside",
            ".aether/secrets",
            ".obsidian",
            "C:/outside",
            "CON",
            "bad\\path",
        ] {
            let settings = PortableSettings {
                attachment_folder_path: folder.into(),
                ..Default::default()
            };
            assert!(validate(&vault, &settings).is_err(), "{folder}");
        }
        assert!(decode(&vault, br#"{"schemaVersion":2,"attachmentFolderPath":"/","useMarkdownLinks":false,"newLinkFormat":"shortest"}"#).is_err());
        assert!(decode(&vault, br#"{"schemaVersion":1,"attachmentFolderPath":"/","useMarkdownLinks":false,"newLinkFormat":"shortest","token":"private"}"#).is_err());
        Ok(())
    }
}
