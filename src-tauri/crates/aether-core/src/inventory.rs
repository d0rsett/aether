//! Saved-file inventory for server integrity checks. Never writes or assigns identities.
use crate::{files::file_revision, vault::Vault, Error, Result};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Stamp {
    Directory,
    File { sha256: String, bytes: u64 },
}

/// A bounded observation, not an interprocess lock. Callers must observe a quiet
/// interval and revalidate before publishing an externally edited file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedFile {
    pub bytes: Vec<u8>,
    pub modified: std::time::SystemTime,
}

#[derive(Default)]
pub struct TransferPaths {
    pub paths: Vec<String>,
    pub unavailable: Vec<String>,
}

impl Vault {
    /// Discover portable ordinary files without reading their contents or
    /// assigning identities. Links and protected metadata are never traversed.
    pub fn transfer_paths(&self) -> TransferPaths {
        let mut found = TransferPaths::default();
        let mut entries = walkdir::WalkDir::new(self.root())
            .follow_links(false)
            .min_depth(1)
            .into_iter();
        while let Some(entry) = entries.next() {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    found.unavailable.push(
                        error
                            .path()
                            .and_then(|path| path.strip_prefix(self.root()).ok())
                            .map(|path| path.to_string_lossy().replace('\\', "/"))
                            .unwrap_or_else(|| ".".into()),
                    );
                    continue;
                }
            };
            if [".aether", ".obsidian", ".git"].iter().any(|name| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(name)
            }) {
                if entry.file_type().is_dir() {
                    entries.skip_current_dir();
                }
                continue;
            }
            let relative = match entry
                .path()
                .strip_prefix(self.root())
                .ok()
                .and_then(|path| path.to_str())
            {
                Some(path) => path.replace('\\', "/"),
                None => {
                    found
                        .unavailable
                        .push(entry.file_name().to_string_lossy().into());
                    if entry.file_type().is_dir() {
                        entries.skip_current_dir();
                    }
                    continue;
                }
            };
            if self.resolve(&relative, false).is_err() {
                found.unavailable.push(relative);
                if entry.file_type().is_dir() {
                    entries.skip_current_dir();
                }
                continue;
            }
            if entry.file_type().is_dir() {
                continue;
            }
            if !entry.file_type().is_file() {
                found.unavailable.push(relative);
                continue;
            }
            found.paths.push(relative);
        }
        found.paths.sort();
        found
    }
    pub fn observe_saved_file(&self, relative: &str, limit: u64) -> Result<Option<SavedFile>> {
        let path = self.resolve(relative, false)?;
        let before = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let bytes = self.read_bytes(relative, limit)?;
        let after = std::fs::metadata(self.resolve(relative, false)?)?;
        if before.len() != after.len()
            || before.modified()? != after.modified()?
            || bytes.len() as u64 != after.len()
        {
            return Err(Error::Conflict);
        }
        Ok(Some(SavedFile {
            bytes,
            modified: after.modified()?,
        }))
    }
    /// Includes empty folders and arbitrary ordinary files, unlike the filtered UI tree.
    /// Protected metadata, links and unsupported filesystem entries are rejected.
    pub fn inventory(&self) -> Result<BTreeMap<String, Stamp>> {
        self.inventory_entries(false)
    }
    /// Portable saved content only. Application and VCS metadata stay local.
    pub fn transfer_inventory(&self) -> Result<BTreeMap<String, Stamp>> {
        self.inventory_entries(true)
    }
    fn inventory_entries(&self, portable: bool) -> Result<BTreeMap<String, Stamp>> {
        let mut result = BTreeMap::new();
        for entry in walkdir::WalkDir::new(self.root())
            .follow_links(false)
            .min_depth(1)
            .into_iter()
            .filter_entry(|entry| {
                !portable
                    || ![".aether", ".obsidian", ".git"].iter().any(|name| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .eq_ignore_ascii_case(name)
                    })
            })
        {
            let entry = entry.map_err(|e| Error::Io(e.to_string()))?;
            let relative = entry
                .path()
                .strip_prefix(self.root())
                .map_err(|_| Error::InvalidPath("Inventory escaped the vault".into()))?
                .components()
                .map(|part| match part {
                    std::path::Component::Normal(name) => name
                        .to_str()
                        .map(str::to_owned)
                        .ok_or_else(|| Error::InvalidPath("Inventory path is not UTF-8".into())),
                    _ => Err(Error::InvalidPath("Invalid inventory path".into())),
                })
                .collect::<Result<Vec<_>>>()?
                .join("/");
            let path = self.resolve(&relative, false)?;
            let metadata = std::fs::symlink_metadata(&path)?;
            let stamp = if metadata.is_dir() {
                Stamp::Directory
            } else if metadata.is_file() {
                let sha256 = file_revision(&path)?;
                let after = std::fs::metadata(&path)?;
                if after.len() != metadata.len() || after.modified()? != metadata.modified()? {
                    return Err(Error::Conflict);
                }
                Stamp::File {
                    sha256,
                    bytes: after.len(),
                }
            } else {
                return Err(Error::InvalidPath("Unsupported inventory entry".into()));
            };
            result.insert(relative, stamp);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_path_discovery_reports_unknown_files_without_reading_metadata_content() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir(temp.path().join("Folder"))?;
        std::fs::create_dir(temp.path().join(".obsidian"))?;
        std::fs::write(
            temp.path().join(".obsidian/config.json"),
            b"private configuration",
        )?;
        std::fs::write(temp.path().join("Folder/New.md"), b"Note")?;
        std::fs::write(temp.path().join("Unknown.bin"), [255, 0])?;
        let vault = Vault::open(temp.path())?;
        let found = vault.transfer_paths();
        assert_eq!(found.paths, ["Folder/New.md", "Unknown.bin"]);
        assert!(found.unavailable.is_empty());
        Ok(())
    }
    #[test]
    fn saved_file_observation_is_bounded_scoped_and_preserves_exact_bytes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let vault = Vault::open(temp.path())?;
        assert!(vault.observe_saved_file("Missing.md", 10)?.is_none());
        let bytes = b"\xef\xbb\xbfA\r\n";
        std::fs::write(temp.path().join("A.md"), bytes)?;
        let observed = vault.observe_saved_file("A.md", 10)?.unwrap();
        assert_eq!(observed.bytes, bytes);
        assert_eq!(vault.observe_saved_file("A.md", 10)?.unwrap(), observed);
        assert!(vault.observe_saved_file("A.md", 2).is_err());
        assert!(vault.observe_saved_file("../A.md", 10).is_err());
        assert!(vault.observe_saved_file(".aether/A.md", 10).is_err());
        assert_eq!(std::fs::read(temp.path().join("A.md"))?, bytes);
        Ok(())
    }
    #[test]
    fn inventory_includes_empty_directories_and_unlisted_files_without_writing() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir(temp.path().join("Empty"))?;
        std::fs::write(temp.path().join("Data.bin"), [0, 1, 2, 255])?;
        let vault = Vault::open(temp.path())?;
        assert!(vault.list("")?.iter().all(|e| e.name != "Data.bin"));
        let inventory = vault.inventory()?;
        assert_eq!(inventory["Empty"], Stamp::Directory);
        assert_eq!(
            inventory["Data.bin"],
            Stamp::File {
                sha256: crate::files::revision(&[0, 1, 2, 255]),
                bytes: 4
            }
        );
        assert_eq!(std::fs::read(temp.path().join("Data.bin"))?, [0, 1, 2, 255]);
        Ok(())
    }
    #[test]
    fn inventory_rejects_protected_metadata() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir(temp.path().join(".aether"))?;
        assert!(Vault::open(temp.path())?.inventory().is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn unix_backslash_names_cannot_shadow_an_allowed_nested_path() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir(temp.path().join("A"))?;
        std::fs::write(temp.path().join("A/B.md"), "nested")?;
        std::fs::write(temp.path().join("A\\B.md"), "different")?;
        assert!(Vault::open(temp.path())?.inventory().is_err());
        Ok(())
    }
}
