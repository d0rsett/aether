use super::*;
use std::{fs, os::windows::fs::OpenOptionsExt, path::PathBuf};

struct Blocked {
    path: PathBuf,
    permissions: fs::Permissions,
    _lock: Option<fs::File>,
}
impl Blocked {
    fn new(vault: &Vault, readonly: bool) -> Self {
        let path = vault.root().join("A.md");
        let permissions = fs::metadata(&path).unwrap().permissions();
        let lock = if readonly {
            let mut denied = permissions.clone();
            denied.set_readonly(true);
            fs::set_permissions(&path, denied).unwrap();
            None
        } else {
            // Permit observation while denying replacement/deletion and writes.
            Some(
                fs::OpenOptions::new()
                    .read(true)
                    .share_mode(1)
                    .open(&path)
                    .unwrap(),
            )
        };
        Self {
            path,
            permissions,
            _lock: lock,
        }
    }
}
impl Drop for Blocked {
    fn drop(&mut self) {
        self._lock.take();
        fs::set_permissions(&self.path, self.permissions.clone()).unwrap();
    }
}

#[test]
fn readonly_and_sharing_denied_local_saves_retain_attempted_bytes_without_sending_them() {
    for readonly in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        let before = vault.read_note("A.md").unwrap();
        let blocked = Blocked::new(&vault, readonly);
        let result = store.save_note(&vault, "A.md", "Attempted local save", &before.revision);
        assert!(result.is_err());
        assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
        assert_eq!(
            store.unsubmitted_saves(&binding).unwrap(),
            1,
            "readonly={readonly}, result={result:?}"
        );
        assert_eq!(store.queue_status(&binding).unwrap().prepared, 1);
        assert!(store.enqueue_next_save(&binding).unwrap().is_none());
        drop(blocked);
        drop(store);
        let store = Store::open(&tmp.path().join("exchange.db")).unwrap();
        store.recover_local_saves(&vault, &binding).unwrap();
        let saves = store.local_saves(&binding).unwrap();
        assert_eq!(saves.len(), 1);
        assert_eq!(saves[0].state, "uncertain");
        assert_eq!(saves[0].bytes, b"Attempted local save");
        assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
    }
}

#[test]
fn readonly_and_sharing_denied_incoming_replays_only_after_access_returns() {
    for readonly in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        let before = vault.read_note("A.md").unwrap();
        let event = incoming::incoming(&store, &binding, b"Retained server version", "19");
        let file = event.file.as_ref().unwrap().file_id().clone();
        let id = store
            .retain_note_event(&vault, &binding, "A.md", &event, None)
            .unwrap()
            .unwrap();
        let blocked = Blocked::new(&vault, readonly);
        assert!(store
            .apply_retained_note(&vault, &binding, &id, None)
            .is_err());
        assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
        assert_eq!(
            store
                .note_position(&binding, &file)
                .unwrap()
                .sequence
                .number(),
            0
        );
        assert_eq!(
            store.pending_note_updates(&binding, "A.md").unwrap(),
            std::slice::from_ref(&id)
        );
        drop(blocked);
        drop(store);
        let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
        assert!(store
            .apply_retained_note(&vault, &binding, &id, None)
            .unwrap());
        assert_eq!(
            vault.read_note("A.md").unwrap().content,
            "Retained server version"
        );
        assert_eq!(
            store
                .note_position(&binding, &file)
                .unwrap()
                .sequence
                .number(),
            19
        );
        assert_eq!(
            store
                .scan_saved_changes(&vault, &binding, 0)
                .unwrap()
                .captured,
            0
        );
        assert_eq!(
            store
                .scan_saved_changes(&vault, &binding, 2000)
                .unwrap()
                .captured,
            0
        );
        assert!(store.local_saves(&binding).unwrap().is_empty());
    }
}
