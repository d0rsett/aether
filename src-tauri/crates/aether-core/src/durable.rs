//! Scoped byte primitives for a caller-owned durable write journal.
//! The caller serializes readers/writers and retains recovery copies before removal.
use crate::{files::revision, vault::Vault, Error, Result};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

pub fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

impl Vault {
    /// Validate a proposed complete portable namespace on the actual filesystem.
    /// The caller supplies its private scratch area; originals are not changed.
    pub fn validate_namespace(
        &self,
        directories: &[String],
        files: &[String],
        scratch: &Vault,
    ) -> Result<()> {
        let temporary = tempfile::Builder::new()
            .prefix("namespace-")
            .tempdir_in(scratch.root())?;
        let probe = Vault::open(temporary.path())?;
        let mut names = std::collections::BTreeSet::new();
        let mut directories = directories.to_vec();
        directories.sort_by_key(String::len);
        for path in directories.iter().chain(files) {
            self.resolve(path, false)?;
            if path.len() > 1024
                || path.split('/').any(|p| p.len() > 255)
                || !names.insert(path.to_lowercase())
            {
                return Err(Error::InvalidPath(
                    "Недопустимый или совпадающий путь файла.".into(),
                ));
            }
        }
        for path in &directories {
            // create_directory allows an existing directory, so additionally
            // require exact spelling to reject filesystem Unicode aliases.
            probe.create_directory(path)?;
            probe.validate_directory_spelling(path)?;
        }
        for path in files {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(probe.resolve(path, false)?)?;
        }
        temporary.close()?;
        Ok(())
    }

    /// Non-recursive removal: unexpected children always prevent deletion.
    pub fn remove_empty_directory_durable(&self, relative: &str) -> Result<()> {
        let path = self.resolve(relative, false)?;
        fs::remove_dir(&path)?;
        if let Some(parent) = path.parent() {
            sync_directory(parent)?;
        }
        Ok(())
    }
    /// The caller retains recovery bytes before replacing an original attachment.
    pub fn write_bytes_checked(
        &self,
        relative: &str,
        bytes: &[u8],
        expected: Option<&str>,
    ) -> Result<()> {
        let target = self.resolve(relative, false)?;
        crate::files::atomic_write_checked(&target, bytes, expected.is_some(), expected)
    }

    /// Exclusive publication cannot cross filesystems. Check the nearest existing
    /// ancestor as well as existing files; managed Windows mount reparse points
    /// are rejected by path validation before this boundary.
    pub fn ensure_same_filesystem(&self, relative: &str, staging: &Vault) -> Result<()> {
        let path = self.resolve(relative, true)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let device = fs::metadata(staging.root())?.dev();
            for ancestor in path.ancestors() {
                match fs::symlink_metadata(ancestor) {
                    Ok(metadata) if metadata.dev() != device => {
                        return Err(Error::InvalidPath(
                            "Managed data must use one filesystem".into(),
                        ))
                    }
                    Ok(_) => return Ok(()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        #[cfg(not(unix))]
        let _ = (path, staging);
        Ok(())
    }

    pub fn validate_directory_spelling(&self, relative: &str) -> Result<()> {
        let mut prefix = String::new();
        for part in relative.split('/') {
            let parent = self.resolve(&prefix, true)?;
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            let target = self.resolve(&prefix, false)?;
            let entries = fs::read_dir(parent)?.collect::<std::io::Result<Vec<_>>>()?;
            if !target.is_dir() || !entries.iter().any(|entry| entry.file_name() == part) {
                return Err(Error::InvalidPath(
                    "An existing directory has another spelling".into(),
                ));
            }
        }
        Ok(())
    }
    /// Validate absent destinations using this filesystem's actual alias rules.
    /// The private scratch tree contains only empty name reservations; originals
    /// are never created or renamed during preflight.
    pub fn validate_new_paths(&self, paths: &[String], scratch: &Vault) -> Result<()> {
        use std::collections::BTreeSet;
        let directory = tempfile::Builder::new()
            .prefix("names-")
            .tempdir_in(scratch.root())?;
        let probe = Vault::open(directory.path())?;
        let mut parents = BTreeSet::new();
        let result = (|| {
            for relative in paths {
                if self.resolve(relative, false)?.exists() {
                    return Err(Error::AlreadyExists);
                }
                let parts: Vec<_> = relative.split('/').collect();
                let mut prefix = String::new();
                for part in &parts[..parts.len() - 1] {
                    if !prefix.is_empty() {
                        prefix.push('/');
                    }
                    prefix.push_str(part);
                    let target = self.resolve(&prefix, false)?;
                    if target.exists() {
                        self.validate_directory_spelling(&prefix)?;
                    }
                    parents.insert(prefix.clone());
                }
            }
            // Match the real apply order: all parent reservations first, then
            // files in request order. Stateful filesystem aliases follow it too.
            for parent in &parents {
                probe.create_directory(parent)?;
            }
            for relative in paths {
                fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(probe.resolve(relative, false)?)
                    .map_err(|error| {
                        if error.kind() == std::io::ErrorKind::AlreadyExists {
                            Error::AlreadyExists
                        } else {
                            error.into()
                        }
                    })?;
            }
            Ok(())
        })();
        directory.close()?;
        result
    }

    pub fn sync_directory(&self, relative: &str) -> Result<()> {
        sync_directory(&self.resolve(relative, true)?)
    }
    pub fn read_bytes(&self, relative: &str, limit: u64) -> Result<Vec<u8>> {
        let path = self.resolve(relative, false)?;
        if !fs::symlink_metadata(&path)?.is_file() {
            return Err(Error::InvalidPath("Expected an ordinary file".into()));
        }
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(limit.saturating_add(1))
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Err(Error::Io("File exceeds the bounded read limit".into()));
        }
        Ok(bytes)
    }

    /// Only for a journal's private staging area, never an original user file.
    /// A killed process may leave a partial stage; the durable journal can rebuild it.
    /// Unlink before rebuilding: an interrupted exclusive Unix move may leave a
    /// hard link to a published file. Truncating that inode would corrupt it.
    pub fn stage_bytes(&self, relative: &str, bytes: &[u8]) -> Result<()> {
        let path = self.resolve(relative, false)?;
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() => {
                fs::remove_file(&path)?;
                sync_directory(self.root())?;
            }
            Ok(_) => {
                return Err(Error::InvalidPath(
                    "Expected an ordinary staging file".into(),
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        sync_directory(self.root())
    }

    /// Publishes an already flushed file exclusively. A durable caller may rebuild
    /// the stage after a crash between hard-link creation and unlink on Unix.
    pub fn publish_staged(
        &self,
        relative: &str,
        staging: &Vault,
        staged: &str,
        hash: &str,
    ) -> Result<()> {
        let source = staging.resolve(staged, false)?;
        let target = self.resolve(relative, false)?;
        if crate::files::file_revision(&source)? != hash {
            return Err(Error::Conflict);
        }
        crate::files::rename_file_exclusive(&source, &target)?;
        if let Some(parent) = target.parent() {
            sync_directory(parent)?;
        }
        sync_directory(staging.root())
    }

    /// The caller must persist a recovery copy before invoking this primitive.
    pub fn remove_bytes_checked(&self, relative: &str, hash: &str, limit: u64) -> Result<()> {
        let path = self.resolve(relative, false)?;
        if revision(&self.read_bytes(relative, limit)?) != hash {
            return Err(Error::Conflict);
        }
        fs::remove_file(&path)?;
        if let Some(parent) = path.parent() {
            sync_directory(parent)?;
        }
        Ok(())
    }

    pub fn create_directory_durable(&self, relative: &str) -> Result<()> {
        self.create_directory(relative)?;
        if let Some(parent) = self.resolve(relative, false)?.parent() {
            sync_directory(parent)?;
        }
        Ok(())
    }
}
