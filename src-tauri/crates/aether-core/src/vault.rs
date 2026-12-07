use crate::{Error, Result};
use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Vault {
    root: PathBuf,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub is_directory: bool,
}

pub fn is_link(_path: &Path, metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
            && !crate::windows_files::is_cloud_placeholder(_path).unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

impl Vault {
    pub fn create_child(parent: &Path, name: &str) -> Result<Self> {
        if name.is_empty()
            || name.contains(['/', '\\'])
            || !matches!(
                Path::new(name).components().next(),
                Some(Component::Normal(_))
            )
        {
            return Err(Error::InvalidPath("Введите имя папки без пути.".into()));
        }
        let parent = Self::open(parent)?;
        parent.create_directory(name)?;
        Self::open(&parent.resolve(name, false)?)
    }
    pub fn open(root: &Path) -> Result<Self> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(Error::InvalidPath("Выберите папку хранилища.".into()));
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// OS directory identity distinguishes a replacement folder at the same path.
    pub fn directory_identity(&self) -> Result<String> {
        #[cfg(windows)]
        {
            Ok(crate::windows_files::directory_identity(&self.root)?)
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = std::fs::metadata(&self.root)?;
            let created = metadata
                .created()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_nanos())
                .unwrap_or_default();
            Ok(format!("{}-{}-{created}", metadata.dev(), metadata.ino()))
        }
        #[cfg(not(any(windows, unix)))]
        {
            Err(Error::Io(
                "Directory identity is unavailable on this platform".into(),
            ))
        }
    }

    pub fn info(&self) -> VaultInfo {
        let path = self.root.to_string_lossy().into_owned();
        VaultInfo {
            id: path.clone(),
            name: self
                .root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            path,
        }
    }

    /// Only normal components, no symlinks/junctions, hidden internal storage or ADS.
    pub fn resolve(&self, relative: &str, allow_root: bool) -> Result<PathBuf> {
        if relative.is_empty() && allow_root {
            return Ok(self.root.clone());
        }
        if relative.is_empty() || relative.contains('\\') {
            return Err(Error::InvalidPath(
                "Ожидается относительный путь через /".into(),
            ));
        }
        let mut path = self.root.clone();
        for component in Path::new(relative).components() {
            let Component::Normal(name) = component else {
                return Err(Error::InvalidPath(
                    "Путь выходит за пределы хранилища.".into(),
                ));
            };
            let name_str = name.to_string_lossy();
            let stem = name_str
                .split('.')
                .next()
                .unwrap_or_default()
                .to_uppercase();
            if name_str.eq_ignore_ascii_case(".aether")
                || name_str.ends_with(['.', ' '])
                || name_str
                    .chars()
                    .any(|c| c.is_control() || "<>:\"|?*".contains(c))
                || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || stem
                    .strip_prefix("COM")
                    .or_else(|| stem.strip_prefix("LPT"))
                    .is_some_and(|suffix| {
                        matches!(
                            suffix,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
            {
                return Err(Error::InvalidPath("Недопустимое имя файла.".into()));
            }
            path.push(name);
            match fs::symlink_metadata(&path) {
                Ok(metadata) if is_link(&path, &metadata) => {
                    return Err(Error::InvalidPath(
                        "Символические ссылки и junction не поддерживаются.".into(),
                    ));
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
        }
        Ok(path)
    }

    /// Lazy traversal: IPC returns one folder at a time, never file contents.
    pub fn list(&self, relative: &str) -> Result<Vec<Entry>> {
        let directory = self.resolve(relative, true)?;
        let mut entries = Vec::new();
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_link(&entry.path(), &metadata)
                || [".aether", ".obsidian", ".git"]
                    .iter()
                    .any(|internal| name.eq_ignore_ascii_case(internal))
            {
                continue;
            }
            if metadata.is_dir()
                || (metadata.is_file()
                    && (is_markdown(&entry.path())
                        || is_image(&entry.path())
                        || is_canvas(&entry.path())
                        || is_media(&entry.path())))
            {
                entries.push(Entry {
                    path: if relative.is_empty() {
                        name.clone()
                    } else {
                        format!("{relative}/{name}")
                    },
                    name,
                    is_directory: metadata.is_dir(),
                });
            }
        }
        entries.sort_by(|a, b| {
            b.is_directory
                .cmp(&a.is_directory)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(entries)
    }

    pub fn note_path(&self, relative: &str) -> Result<PathBuf> {
        let path = self.resolve(relative, false)?;
        if !is_markdown(&path) {
            return Err(Error::InvalidPath(
                "Поддерживаются только .md и .markdown.".into(),
            ));
        }
        Ok(path)
    }
}

pub(crate) fn is_media(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            [
                "pdf", "mp3", "wav", "ogg", "m4a", "flac", "3gp", "mp4", "webm", "mov", "mkv",
                "ogv",
            ]
            .contains(&value.to_ascii_lowercase().as_str())
        })
}

pub(crate) fn is_canvas(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("canvas"))
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("md") || s.eq_ignore_ascii_case("markdown"))
}

pub fn is_image(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
        ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]
            .contains(&s.to_ascii_lowercase().as_str())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn rejects_junctions_even_when_cloud_placeholders_are_supported() -> Result<()> {
        use std::os::windows::process::CommandExt;
        let root = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        let link = root.path().join("escape");
        fs::write(outside.path().join("keep.md"), "keep")?;
        let output = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .creation_flags(0x0800_0000)
            .output()?;
        assert!(
            output.status.success(),
            "junction creation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let vault = Vault::open(root.path())?;
        assert!(is_link(&link, &fs::symlink_metadata(&link)?));
        assert!(vault.read_note("escape/keep.md").is_err());
        assert!(vault.list("")?.is_empty());
        fs::remove_dir(&link)?;
        assert_eq!(fs::read_to_string(outside.path().join("keep.md"))?, "keep");
        Ok(())
    }

    #[test]
    fn rejects_escapes_and_windows_special_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let vault = Vault::open(dir.path())?;
        for path in [
            "../outside.md",
            "/outside.md",
            "C:/file.md",
            "x:stream.md",
            ".aether/config.md",
            "CON.md",
            "file. /x.md",
            "x\\y.md",
        ] {
            assert!(vault.note_path(path).is_err(), "{path}");
        }
        Ok(())
    }

    #[test]
    fn lists_unicode_nested_markdown_and_skips_internal_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        fs::create_dir(dir.path().join("Заметки"))?;
        fs::create_dir(dir.path().join(".aether"))?;
        fs::write(dir.path().join("Заметки/Привет.MD"), "Привет")?;
        fs::write(dir.path().join("image.png"), [])?;
        fs::write(dir.path().join("Slides.PDF"), [])?;
        fs::write(dir.path().join("private.txt"), [])?;
        let vault = Vault::open(dir.path())?;
        assert_eq!(vault.list("")?.len(), 3);
        assert_eq!(vault.list("")?[1].path, "image.png");
        assert_eq!(vault.list("")?[2].path, "Slides.PDF");
        assert!(vault.note_path("Slides.PDF").is_err());
        assert_eq!(vault.list("Заметки")?[0].path, "Заметки/Привет.MD");
        Ok(())
    }
    #[test]
    fn creates_named_vault_without_overwriting_existing_folder_or_escaping_parent() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let created = Vault::create_child(temp.path(), "Новые заметки")?;
        assert_eq!(created.info().name, "Новые заметки");
        created.create_note("keep.md", "keep")?;
        assert!(matches!(
            Vault::create_child(temp.path(), "Новые заметки"),
            Err(Error::AlreadyExists)
        ));
        assert_eq!(created.read_note("keep.md")?.content, "keep");
        for name in [
            "",
            "..",
            "../outside",
            "nested/name",
            "nested\\name",
            ".aether",
            "CON",
        ] {
            assert!(Vault::create_child(temp.path(), name).is_err(), "{name}");
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link"))?;
        assert!(Vault::open(dir.path())?
            .note_path("link/secret.md")
            .is_err());
        Ok(())
    }
}
