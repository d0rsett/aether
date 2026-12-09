use crate::vault::{is_canvas, is_image, is_link, is_media, Vault};
use crate::{Error, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub path: String,
    pub content: String,
    pub revision: String,
}

pub fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Stream a revision for a path already validated by the owning vault/administrator.
pub fn file_revision(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(windows)]
fn move_file_exclusive(source: &Path, target: &Path) -> std::io::Result<()> {
    crate::windows_files::move_file(source, target, false)
}

#[cfg(not(windows))]
fn move_file_exclusive(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::hard_link(source, target)?;
    if let Err(error) = fs::remove_file(source) {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}

pub(crate) fn rename_file_exclusive(source: &Path, target: &Path) -> Result<()> {
    if source == target {
        return Ok(());
    }
    move_file_exclusive(source, target).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            Error::AlreadyExists
        } else {
            error.into()
        }
    })
}

/// Same-directory staging + flush + OS replacement. Original survives any staging failure.
pub fn atomic_write(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    atomic_write_checked(path, bytes, replace, None)
}

pub(crate) fn atomic_write_checked(
    path: &Path,
    bytes: &[u8],
    replace: bool,
    expected: Option<&str>,
) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::InvalidPath("Нет родительской папки.".into()))?;
    let mut temp = stage_file(parent)?;
    temp.write_all(bytes)?;
    if replace {
        if let Ok(metadata) = fs::metadata(path) {
            temp.as_file().set_permissions(metadata.permissions())?;
        }
    }
    temp.as_file().sync_all()?;
    persist_staged(temp, path, replace, expected, persist_file)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(windows)]
fn stage_file(parent: &Path) -> std::io::Result<tempfile::NamedTempFile> {
    // Cloud providers may reject clearing TEMPORARY on a newly tracked placeholder.
    // Use a normal collision-safe staging file and retain TempPath cleanup on failure.
    tempfile::Builder::new()
        .prefix(".tmp")
        .make_in(parent, |path| {
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(path)
        })
}
#[cfg(not(windows))]
fn stage_file(parent: &Path) -> std::io::Result<tempfile::NamedTempFile> {
    tempfile::NamedTempFile::new_in(parent)
}
fn persist_file(
    temp: tempfile::NamedTempFile,
    path: &Path,
    replace: bool,
) -> std::result::Result<fs::File, tempfile::PersistError> {
    #[cfg(windows)]
    {
        let mut temp = temp;
        if let Err(error) = crate::windows_files::move_file(temp.path(), path, replace) {
            return Err(tempfile::PersistError { file: temp, error });
        }
        temp.disable_cleanup(true);
        Ok(temp.into_file())
    }
    #[cfg(not(windows))]
    {
        if replace {
            temp.persist(path)
        } else {
            temp.persist_noclobber(path)
        }
    }
}

fn persist_staged(
    mut staged: tempfile::NamedTempFile,
    path: &Path,
    replace: bool,
    expected: Option<&str>,
    mut persist: impl FnMut(
        tempfile::NamedTempFile,
        &Path,
        bool,
    ) -> std::result::Result<fs::File, tempfile::PersistError>,
) -> Result<()> {
    for attempt in 0..=8 {
        if attempt > 0 {
            // A retry must not extend the overwrite window across an external edit.
            if let Some(expected) = expected {
                let current = fs::read(path).map_err(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        Error::Conflict
                    } else {
                        error.into()
                    }
                })?;
                if revision(&current) != expected {
                    return Err(Error::Conflict);
                }
            }
        }
        match persist(staged, path, replace) {
            Ok(_) => return Ok(()),
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(Error::AlreadyExists)
            }
            Err(error) => {
                let transient =
                    cfg!(windows) && matches!(error.error.raw_os_error(), Some(5 | 32 | 33));
                if !transient || attempt == 8 {
                    return Err(Error::Io(format!(
                        "Не удалось заменить файл {}: {}",
                        path.file_name().unwrap_or_default().to_string_lossy(),
                        error.error
                    )));
                }
                staged = error.file;
                // Bounded provider/antivirus lock retry on a blocking worker, never the UI thread.
                std::thread::sleep(std::time::Duration::from_millis(
                    (25_u64 << attempt).min(250),
                ));
            }
        }
    }
    Err(Error::Io("Не удалось завершить запись файла.".into()))
}

impl Vault {
    pub fn read_note(&self, relative: &str) -> Result<Note> {
        let bytes = fs::read(self.note_path(relative)?)?;
        let content = String::from_utf8(bytes.clone())
            .map_err(|_| Error::Io("Файл не является UTF-8. Исходный файл не изменён.".into()))?;
        Ok(Note {
            path: relative.into(),
            content,
            revision: revision(&bytes),
        })
    }

    pub fn save_note(&self, relative: &str, content: &str, expected: &str) -> Result<String> {
        let path = self.note_path(relative)?;
        let current = fs::read(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Error::Conflict
            } else {
                e.into()
            }
        })?;
        if revision(&current) != expected {
            return Err(Error::Conflict);
        }
        atomic_write_checked(&path, content.as_bytes(), true, Some(expected))?;
        Ok(revision(content.as_bytes()))
    }

    pub fn create_note(&self, relative: &str, content: &str) -> Result<Note> {
        let path = self.note_path(relative)?;
        atomic_write(&path, content.as_bytes(), false)?;
        self.read_note(relative)
    }

    pub fn create_directory(&self, relative: &str) -> Result<()> {
        let path = self.resolve(relative, false)?;
        match fs::create_dir(path) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(Error::AlreadyExists),
            result => result.map_err(Error::from),
        }
    }

    pub fn rename_empty_directory(&self, relative: &str, name: &str) -> Result<String> {
        if name.is_empty() || name.contains(['/', '\\']) {
            return Err(Error::InvalidPath(
                "Укажите только имя папки без пути.".into(),
            ));
        }
        let source = self.resolve(relative, false)?;
        let prefix = relative.rsplit_once('/').map_or("", |(parent, _)| parent);
        let next = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        let target = self.resolve(&next, false)?;
        if source == target {
            return Ok(next);
        }
        if !source.is_dir() || fs::read_dir(&source)?.next().is_some() {
            return Err(Error::InvalidPath(
                "Переименование при создании доступно только для пустой папки.".into(),
            ));
        }
        // Reserve the new name exclusively; remove_dir never removes children if the folder changed concurrently.
        self.create_directory(&next)?;
        if let Err(error) = fs::remove_dir(source) {
            let _ = fs::remove_dir(target);
            return Err(error.into());
        }
        Ok(next)
    }

    pub fn rename_note(&self, from: &str, to: &str, expected: &str) -> Result<Note> {
        let source = self.note_path(from)?;
        let target = self.note_path(to)?;
        if self.read_note(from)?.revision != expected {
            return Err(Error::Conflict);
        }
        rename_file_exclusive(&source, &target)?;
        self.read_note(to)
    }

    pub(crate) fn asset_path(&self, relative: &str) -> Result<PathBuf> {
        let path = self.resolve(relative, false)?;
        if !(is_canvas(&path) || is_image(&path) || is_media(&path)) {
            return Err(Error::InvalidPath("Неподдерживаемый тип файла.".into()));
        }
        match fs::symlink_metadata(&path) {
            Ok(metadata) if is_link(&path, &metadata) || !metadata.is_file() => {
                return Err(Error::InvalidPath("Укажите обычный файл.".into()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        Ok(path)
    }

    pub fn asset_revision(&self, relative: &str) -> Result<String> {
        file_revision(&self.asset_path(relative)?)
    }

    pub fn rename_asset(&self, from: &str, to: &str, expected: &str) -> Result<()> {
        let source = self.asset_path(from)?;
        let target = self.asset_path(to)?;
        if source.extension() != target.extension() {
            return Err(Error::InvalidPath("Сохраните расширение файла.".into()));
        }
        if file_revision(&source)? != expected {
            return Err(Error::Conflict);
        }
        rename_file_exclusive(&source, &target)
    }

    pub fn trash_asset(&self, relative: &str, expected: &str) -> Result<String> {
        let source = self.asset_path(relative)?;
        let extension = source
            .extension()
            .and_then(|value| value.to_str())
            .ok_or_else(|| Error::InvalidPath("Укажите расширение файла.".into()))?;
        self.trash_file(&source, expected, &format!(".{extension}"))
    }

    /// User deletion is recoverable: move to private vault trash, never unlink the only copy.
    pub fn trash_note(&self, relative: &str, expected: &str) -> Result<String> {
        let source = self.note_path(relative)?;
        self.trash_file(&source, expected, ".md")
    }

    pub(crate) fn trash_file(&self, source: &Path, expected: &str, suffix: &str) -> Result<String> {
        if file_revision(source)? != expected {
            return Err(Error::Conflict);
        }
        let internal = self.root().join(".aether");
        let trash = internal.join("trash");
        for directory in [&internal, &trash] {
            match fs::create_dir(directory) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let metadata = fs::symlink_metadata(directory)?;
                    if is_link(directory, &metadata) || !metadata.is_dir() {
                        return Err(Error::InvalidPath("Небезопасная папка корзины.".into()));
                    }
                }
                Err(e) => return Err(e.into()),
            }
        }
        let target = tempfile::Builder::new()
            .prefix("deleted-")
            .suffix(suffix)
            .tempfile_in(&trash)?;
        // Keep a durable copy before removing the source, including on filesystems without hard links.
        std::io::copy(&mut fs::File::open(source)?, &mut target.as_file())?;
        target.as_file().sync_all()?;
        if file_revision(target.path())? != expected || file_revision(source)? != expected {
            return Err(Error::Conflict);
        }
        let (_, kept_path) = target.keep().map_err(|e| Error::Io(e.to_string()))?;
        fs::remove_file(source)?;
        Ok(kept_path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn staging_files_are_not_marked_temporary_and_failed_creation_keeps_original() -> Result<()> {
        use std::os::windows::fs::MetadataExt;
        let root = tempfile::tempdir()?;
        let staged = stage_file(root.path())?;
        assert_eq!(staged.as_file().metadata()?.file_attributes() & 0x100, 0);
        let source = staged.path().to_owned();
        let target = root.path().join("keep.md");
        fs::write(&target, "original")?;
        let failure = persist_file(staged, &target, false).expect_err("must not overwrite");
        assert_eq!(fs::read_to_string(&target)?, "original");
        drop(failure);
        assert!(!source.exists());
        Ok(())
    }

    #[test]
    fn renames_and_trashes_binary_assets_without_overwriting() -> Result<()> {
        let root = tempfile::tempdir()?;
        let vault = Vault::open(root.path())?;
        let payload = [0xff, 0x00, 0xfe];
        fs::write(root.path().join("image.png"), payload)?;
        fs::write(root.path().join("used.png"), b"keep")?;
        let expected = vault.asset_revision("image.png")?;
        assert!(matches!(
            vault.rename_asset("image.png", "used.png", &expected),
            Err(Error::AlreadyExists)
        ));
        assert!(vault
            .rename_asset("image.png", "image.pdf", &expected)
            .is_err());
        assert!(vault
            .rename_asset("image.png", "../image.png", &expected)
            .is_err());
        vault.rename_asset("image.png", "renamed.png", &expected)?;
        assert!(matches!(
            vault.trash_asset("renamed.png", "stale"),
            Err(Error::Conflict)
        ));
        let trashed = vault.trash_asset("renamed.png", &expected)?;
        assert!(trashed.ends_with(".png"));
        assert_eq!(fs::read(trashed)?, payload);
        assert!(!root.path().join("renamed.png").exists());
        assert_eq!(fs::read(root.path().join("used.png"))?, b"keep");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn retries_transient_replacement_without_overwriting_external_edits() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("note.md");
        fs::write(&path, "before")?;
        let expected = revision(b"before");
        let mut staged = tempfile::NamedTempFile::new_in(directory.path())?;
        staged.write_all(b"after")?;
        staged.as_file().sync_all()?;
        let mut calls = 0;
        persist_staged(staged, &path, true, Some(&expected), |file, target, _| {
            calls += 1;
            if calls == 1 {
                Err(tempfile::PersistError {
                    file,
                    error: std::io::Error::from_raw_os_error(32),
                })
            } else {
                file.persist(target)
            }
        })?;
        assert_eq!(calls, 2);
        assert_eq!(fs::read_to_string(&path)?, "after");
        fs::write(&path, "before")?;
        let mut staged = tempfile::NamedTempFile::new_in(directory.path())?;
        staged.write_all(b"editor")?;
        let mut calls = 0;
        let result = persist_staged(staged, &path, true, Some(&expected), |file, target, _| {
            calls += 1;
            if calls == 1 {
                let result = fs::write(target, "external");
                assert!(result.is_ok());
                Err(tempfile::PersistError {
                    file,
                    error: std::io::Error::from_raw_os_error(5),
                })
            } else {
                file.persist(target)
            }
        });
        assert!(matches!(result, Err(Error::Conflict)));
        assert_eq!(calls, 1);
        assert_eq!(fs::read_to_string(&path)?, "external");
        Ok(())
    }

    #[test]
    fn unicode_crud_preserves_real_markdown_and_recoverable_trash() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        vault.create_directory("Заметки")?;
        let note = vault.create_note("Заметки/Привет.md", "# Привет\r\n")?;
        assert!(matches!(
            vault.create_note(&note.path, "lost"),
            Err(Error::AlreadyExists)
        ));
        let rev = vault.save_note(&note.path, "# Мир\r\n", &note.revision)?;
        assert_eq!(
            fs::read_to_string(dir.path().join(&note.path))?,
            "# Мир\r\n"
        );
        let note = vault.rename_note(&note.path, "Заметки/Мир.md", &rev)?;
        assert!(!dir.path().join("Заметки/Привет.md").exists());
        let trash = vault.trash_note(&note.path, &note.revision)?;
        assert!(!dir.path().join(&note.path).exists());
        assert_eq!(fs::read_to_string(trash)?, "# Мир\r\n");
        Ok(())
    }

    #[test]
    fn external_edits_block_save_rename_and_delete() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        let note = vault.create_note("note.md", "original")?;
        fs::write(dir.path().join("note.md"), "external")?;
        assert!(matches!(
            vault.save_note("note.md", "editor", &note.revision),
            Err(Error::Conflict)
        ));
        assert!(matches!(
            vault.rename_note("note.md", "new.md", &note.revision),
            Err(Error::Conflict)
        ));
        assert!(matches!(
            vault.trash_note("note.md", &note.revision),
            Err(Error::Conflict)
        ));
        assert_eq!(vault.read_note("note.md")?.content, "external");
        fs::remove_file(dir.path().join("note.md"))?;
        assert!(matches!(
            vault.save_note("note.md", "editor", &note.revision),
            Err(Error::Conflict)
        ));
        Ok(())
    }

    #[test]
    fn empty_folder_naming_never_overwrites_or_removes_existing_contents() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        vault.create_directory("Проект")?;
        vault.create_directory("Проект/Новая папка")?;
        assert_eq!(
            vault.rename_empty_directory("Проект/Новая папка", "Планы")?,
            "Проект/Планы"
        );
        assert!(!vault.resolve("Проект/Новая папка", false)?.exists());
        vault.create_directory("Проект/Занято")?;
        assert!(matches!(
            vault.rename_empty_directory("Проект/Планы", "Занято"),
            Err(Error::AlreadyExists)
        ));
        assert!(vault.resolve("Проект/Планы", false)?.is_dir());
        for name in ["../outside", "a/b", "a\\b", ".aether", "CON", ""] {
            assert!(vault.rename_empty_directory("Проект/Планы", name).is_err());
        }
        vault.create_note("Проект/Планы/Сохранить.md", "keep")?;
        assert!(vault
            .rename_empty_directory("Проект/Планы", "Другое")
            .is_err());
        assert_eq!(
            vault.read_note("Проект/Планы/Сохранить.md")?.content,
            "keep"
        );
        assert!(!vault.resolve("Проект/Другое", false)?.exists());
        Ok(())
    }

    #[test]
    fn exclusive_move_preserves_collisions_and_moves_unicode_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("New note.md");
        let target = dir.path().join("MOC - С++.md");
        fs::write(&source, b"source")?;
        fs::write(&target, b"existing")?;
        // Exercise the primitive directly, bypassing the vault's preflight checks.
        assert!(matches!(
            rename_file_exclusive(&source, &target),
            Err(Error::AlreadyExists)
        ));
        assert_eq!(fs::read(&source)?, b"source");
        assert_eq!(fs::read(&target)?, b"existing");
        fs::remove_file(&target)?;
        fs::create_dir(&target)?;
        assert!(rename_file_exclusive(&source, &target).is_err());
        assert_eq!(fs::read(&source)?, b"source");
        assert!(target.is_dir());
        fs::remove_dir(&target)?;
        rename_file_exclusive(&source, &target)?;
        assert!(!source.exists());
        assert_eq!(fs::read(&target)?, b"source");
        Ok(())
    }

    #[test]
    fn rename_never_overwrites_and_large_document_roundtrips() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        let content = "Большая заметка\n".repeat(100_000);
        let note = vault.create_note("large.md", &content)?;
        vault.create_note("existing.md", "keep")?;
        assert!(vault
            .rename_note("large.md", "existing.md", &note.revision)
            .is_err());
        assert_eq!(vault.read_note("existing.md")?.content, "keep");
        assert_eq!(vault.read_note("large.md")?.content, content);
        Ok(())
    }

    #[test]
    fn invalid_utf8_and_missing_parents_do_not_create_or_replace() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        fs::write(dir.path().join("invalid.md"), [0xff])?;
        assert!(vault.read_note("invalid.md").is_err());
        assert!(vault.create_note("missing/new.md", "x").is_err());
        assert_eq!(fs::read(dir.path().join("invalid.md"))?, [0xff]);
        Ok(())
    }
}
