//! Saved-file inventory for server integrity checks. Never writes or assigns identities.
use crate::{files::file_revision, vault::Vault, Error, Result};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stamp {
    Directory,
    File { sha256: String, bytes: u64 },
}

impl Vault {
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
