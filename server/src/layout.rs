use crate::{Error, Result};
use aether_core::{files::atomic_write, vault::is_link};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone)]
pub struct Layout {
    pub root: PathBuf,
    pub files: PathBuf,
    pub history: PathBuf,
    pub uploads: PathBuf,
    pub metadata: PathBuf,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Marker {
    format: String,
    version: u32,
}

pub fn check_entry(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if is_link(path, &metadata) {
        return Err(Error::Configuration(
            "Data paths must not contain symlinks, junctions, or unsupported reparse points".into(),
        ));
    }
    Ok(())
}

fn private_directory(path: &Path) -> Result<()> {
    if !path.exists() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(path)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(path)?;
    }
    check_entry(path)?;
    if !path.is_dir() {
        return Err(Error::Configuration(
            "A data directory is not a folder".into(),
        ));
    }
    Ok(())
}

impl Layout {
    pub fn open(path: &Path) -> Result<(Self, File)> {
        if !path.is_absolute() {
            return Err(Error::Configuration("Data path must be absolute".into()));
        }
        // Check ancestors before create_dir_all/canonicalize can follow a link.
        for ancestor in path.ancestors() {
            if ancestor.exists() {
                check_entry(ancestor)?;
            } else if fs::symlink_metadata(ancestor).is_ok() {
                return Err(Error::Configuration("Dangling link in data path".into()));
            }
        }
        if !path.exists() {
            let parent = path
                .parent()
                .ok_or_else(|| Error::Configuration("Invalid data path".into()))?;
            fs::create_dir_all(parent)?;
            private_directory(path)?;
        }
        check_entry(path)?;
        let root = path.canonicalize()?;
        let marker = root.join("format.json");
        if !marker.exists() {
            for entry in fs::read_dir(&root)? {
                if entry?.file_name() != "writer.lock" {
                    return Err(Error::Configuration(
                        "Refusing to adopt a nonempty folder without an Aether server marker"
                            .into(),
                    ));
                }
            }
        }
        let lock_path = root.join("writer.lock");
        if lock_path.exists() || fs::symlink_metadata(&lock_path).is_ok() {
            check_entry(&lock_path)?;
        }
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)?;
        lock.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock => Error::Locked,
            std::fs::TryLockError::Error(error) => Error::Io(error),
        })?;
        if marker.exists() || fs::symlink_metadata(&marker).is_ok() {
            check_entry(&marker)?;
            let mut json = String::new();
            File::open(&marker)?.take(1025).read_to_string(&mut json)?;
            if json.len() > 1024 {
                return Err(Error::Schema);
            }
            let marker: Marker = serde_json::from_str(&json)?;
            if marker.format != "aether-server" || marker.version != 1 {
                return Err(Error::Schema);
            }
        } else {
            atomic_write(
                &marker,
                &serde_json::to_vec(&Marker {
                    format: "aether-server".into(),
                    version: 1,
                })?,
                false,
            )?;
        }
        let layout = Self {
            files: root.join("files"),
            history: root.join("history"),
            uploads: root.join("uploads"),
            metadata: root.join("metadata"),
            root,
        };
        for directory in [
            &layout.files,
            &layout.history,
            &layout.uploads,
            &layout.metadata,
        ] {
            private_directory(directory)?;
        }
        for filename in [
            "server.sqlite",
            "server.sqlite-wal",
            "server.sqlite-shm",
            "server.sqlite-journal",
        ] {
            let path = layout.metadata.join(filename);
            if path.exists() || fs::symlink_metadata(&path).is_ok() {
                check_entry(&path)?;
            }
        }
        Ok((layout, lock))
    }
}
