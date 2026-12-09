//! Assemble a verified sibling tree and publish the directory without replacing anything.
use crate::{files::revision, vault::Vault, Error, Result};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

pub struct Import {
    parent: Vault,
    parent_identity: String,
    target: PathBuf,
    staging: Vault,
    staging_identity: String,
    temporary: Option<tempfile::TempDir>,
    expected: BTreeSet<String>,
    written: BTreeSet<String>,
}
impl Import {
    pub fn destination(parent: &Path, name: &str) -> Result<PathBuf> {
        if name.is_empty() || name.contains(['/', '\\']) {
            return Err(Error::InvalidPath(
                "Введите имя новой папки без пути.".into(),
            ));
        }
        Vault::open(parent)?.resolve(name, false)
    }
    pub fn begin(parent: &Path, name: &str, paths: &[String]) -> Result<Self> {
        if name.is_empty() || name.contains(['/', '\\']) {
            return Err(Error::InvalidPath(
                "Введите имя новой папки без пути.".into(),
            ));
        }
        let parent = Vault::open(parent)?;
        let target = parent.resolve(name, false)?;
        if target.exists() {
            return Err(Error::AlreadyExists);
        }
        let mut builder = tempfile::Builder::new();
        builder.prefix(".aether-initial-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let temporary = builder.tempdir_in(parent.root())?;
        let staging = Vault::open(temporary.path())?;
        staging.validate_new_paths(paths, &staging)?;
        let expected = paths.iter().cloned().collect::<BTreeSet<_>>();
        if expected.len() != paths.len() {
            return Err(Error::AlreadyExists);
        }
        Ok(Self {
            parent_identity: parent.directory_identity()?,
            parent,
            target,
            staging_identity: staging.directory_identity()?,
            staging,
            temporary: Some(temporary),
            expected,
            written: BTreeSet::new(),
        })
    }
    fn owned(&self) -> Result<()> {
        if self.parent.directory_identity()? != self.parent_identity
            || self.staging.directory_identity()? != self.staging_identity
        {
            return Err(Error::Conflict);
        }
        Ok(())
    }
    pub fn file(&mut self, path: &str, bytes: &[u8], sha256: &str) -> Result<()> {
        if revision(bytes) != sha256 {
            return Err(Error::Conflict);
        }
        self.prepare_file(path)?;
        self.staging.stage_bytes(path, bytes)?;
        self.written.insert(path.to_owned());
        Ok(())
    }
    fn prepare_file(&self, path: &str) -> Result<()> {
        self.owned()?;
        if !self.expected.contains(path) || self.written.contains(path) {
            return Err(Error::AlreadyExists);
        }
        if let Some((parent, _)) = path.rsplit_once('/') {
            let mut prefix = String::new();
            for segment in parent.split('/') {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(segment);
                let resolved = self.staging.resolve(&prefix, false)?;
                if !resolved.exists() {
                    self.staging.create_directory_durable(&prefix)?;
                } else if !resolved.is_dir() {
                    return Err(Error::AlreadyExists);
                }
            }
        }
        Ok(())
    }
    /// Stream a verified ordinary file without retaining its whole body in RAM.
    pub fn copy_file(
        &mut self,
        path: &str,
        source: &Vault,
        source_path: &str,
        sha256: &str,
        bytes: u64,
    ) -> Result<()> {
        use std::io::Read;
        self.prepare_file(path)?;
        let input = source.resolve(source_path, false)?;
        let metadata = std::fs::symlink_metadata(&input)?;
        if !metadata.is_file() || metadata.len() != bytes {
            return Err(Error::Conflict);
        }
        let target = self.staging.resolve(path, false)?;
        let mut output = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&target)?;
        let copied = std::io::copy(
            &mut std::fs::File::open(&input)?.take(bytes.saturating_add(1)),
            &mut output,
        )?;
        output.sync_all()?;
        if copied != bytes
            || crate::files::file_revision(&input)? != sha256
            || crate::files::file_revision(&target)? != sha256
        {
            return Err(Error::Conflict);
        }
        crate::durable::sync_directory(target.parent().ok_or(Error::Conflict)?)?;
        self.written.insert(path.to_owned());
        Ok(())
    }
    /// A trusted producer (for example SQLite VACUUM INTO) may create an expected
    /// file here. It must close its handles before record_generated/finish.
    pub fn generated_path(&self, path: &str) -> Result<PathBuf> {
        self.prepare_file(path)?;
        self.staging.resolve(path, false)
    }
    pub fn record_generated(&mut self, path: &str) -> Result<()> {
        self.owned()?;
        if !self.expected.contains(path) || self.written.contains(path) {
            return Err(Error::AlreadyExists);
        }
        let target = self.staging.resolve(path, false)?;
        if !std::fs::symlink_metadata(&target)?.is_file() {
            return Err(Error::Conflict);
        }
        // Windows FlushFileBuffers requires a writable handle, without truncation.
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&target)?
            .sync_all()?;
        crate::durable::sync_directory(target.parent().ok_or(Error::Conflict)?)?;
        self.written.insert(path.to_owned());
        Ok(())
    }
    pub fn identity(&self) -> &str {
        &self.staging_identity
    }
    pub fn directory(&self, path: &str) -> Result<()> {
        self.owned()?;
        let target = self.staging.resolve(path, false)?;
        if !target.exists() {
            self.staging.create_directory_durable(path)?;
        }
        self.staging.validate_directory_spelling(path)
    }
    pub fn target(&self) -> &Path {
        &self.target
    }
    pub fn finish(mut self) -> Result<Vault> {
        self.owned()?;
        if self.written != self.expected {
            return Err(Error::Conflict);
        }
        move_directory(self.staging.root(), &self.target)?;
        if let Some(temporary) = self.temporary.take() {
            let _ = temporary.keep();
        }
        crate::durable::sync_directory(self.parent.root())?;
        Vault::open(&self.target)
    }
}
impl Drop for Import {
    fn drop(&mut self) {
        // Never let TempDir cleanup remove a replacement at a path we no longer own.
        if self.owned().is_err() {
            if let Some(temporary) = self.temporary.take() {
                let _ = temporary.keep();
            }
        }
    }
}
#[cfg(windows)]
fn move_directory(source: &Path, target: &Path) -> Result<()> {
    crate::windows_files::move_file(source, target, false).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            Error::AlreadyExists
        } else {
            error.into()
        }
    })
}
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn move_directory(source: &Path, target: &Path) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let source = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| Error::InvalidPath("Invalid directory path".into()))?;
    let target = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| Error::InvalidPath("Invalid directory path".into()))?;
    #[cfg(target_os = "linux")]
    let result = {
        extern "C" {
            fn renameat2(
                oldfd: i32,
                old: *const std::ffi::c_char,
                newfd: i32,
                new: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        // AT_FDCWD and RENAME_NOREPLACE; unsupported filesystems fail closed.
        unsafe { renameat2(-100, source.as_ptr(), -100, target.as_ptr(), 1) }
    };
    #[cfg(target_os = "macos")]
    let result = {
        extern "C" {
            fn renamex_np(
                old: *const std::ffi::c_char,
                new: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        // Apple's RENAME_EXCL prevents replacement of even an empty directory.
        unsafe { renamex_np(source.as_ptr(), target.as_ptr(), 4) }
    };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        return Err(if error.kind() == std::io::ErrorKind::AlreadyExists {
            Error::AlreadyExists
        } else {
            error.into()
        });
    }
    Ok(())
}
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn move_directory(_source: &Path, _target: &Path) -> Result<()> {
    Err(Error::Io(
        "Exclusive directory publication is unavailable".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streamed_and_generated_files_publish_only_after_completion() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = Vault::open(temp.path())?;
        let bytes = vec![0x5a; 2 * 1024 * 1024];
        std::fs::write(temp.path().join("source.bin"), &bytes)?;
        let paths = vec![
            "Nested/copied.bin".into(),
            "metadata/generated.sqlite".into(),
        ];
        let mut import = Import::begin(temp.path(), "Finished", &paths)?;
        assert!(import
            .copy_file(
                "../escape",
                &source,
                "source.bin",
                &revision(&bytes),
                bytes.len() as u64
            )
            .is_err());
        import.copy_file(
            "Nested/copied.bin",
            &source,
            "source.bin",
            &revision(&bytes),
            bytes.len() as u64,
        )?;
        let generated = import.generated_path("metadata/generated.sqlite")?;
        std::fs::write(&generated, b"generated bytes")?;
        assert!(!temp.path().join("Finished").exists());
        import.record_generated("metadata/generated.sqlite")?;
        let result = import.finish()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(result.root())?.permissions().mode() & 0o077,
                0
            );
        }
        assert_eq!(
            std::fs::read(result.root().join("Nested/copied.bin"))?,
            bytes
        );
        assert_eq!(
            std::fs::read(result.root().join("metadata/generated.sqlite"))?,
            b"generated bytes"
        );
        let mut incomplete = Import::begin(temp.path(), "Incomplete", &["data.bin".into()])?;
        assert!(incomplete
            .copy_file(
                "data.bin",
                &source,
                "source.bin",
                &revision(b"wrong"),
                bytes.len() as u64
            )
            .is_err());
        assert!(incomplete.finish().is_err());
        assert!(!temp.path().join("Incomplete").exists());
        Ok(())
    }
    #[test]
    fn publishes_only_complete_verified_trees_without_merging() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        std::fs::create_dir(tmp.path().join("Existing"))?;
        std::fs::write(tmp.path().join("Existing/keep.md"), b"keep")?;
        assert!(Import::begin(tmp.path(), "Existing", &["A.md".into()]).is_err());
        let mut import = Import::begin(tmp.path(), "New", &["Nested/A.md".into()])?;
        assert!(import
            .file("Nested/A.md", b"corrupt", &revision(b"original"))
            .is_err());
        assert!(!tmp.path().join("New").exists());
        let bytes = b"\xef\xbb\xbfOriginal\r\n";
        import.file("Nested/A.md", bytes, &revision(bytes))?;
        assert!(import.file("Nested/A.md", bytes, &revision(bytes)).is_err());
        assert!(!tmp.path().join("New").exists());
        let vault = import.finish()?;
        assert_eq!(std::fs::read(vault.root().join("Nested/A.md"))?, bytes);
        assert_eq!(std::fs::read(tmp.path().join("Existing/keep.md"))?, b"keep");
        let mut collision = Import::begin(tmp.path(), "Collision", &["A.md".into()])?;
        collision.file("A.md", b"A", &revision(b"A"))?;
        std::fs::create_dir(tmp.path().join("Collision"))?;
        assert!(collision.finish().is_err());
        assert_eq!(std::fs::read_dir(tmp.path().join("Collision"))?.count(), 0);
        Ok(())
    }
}
