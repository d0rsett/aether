//! Real SQLite storage failures in isolated client profiles. No production fault API.
mod attachments;
use crate::{records::Base, Binding, Error, Store};
use aether_core::{files::revision, vault::Vault};
use aether_protocol::FileState;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use serde_json::json;

fn fixture() -> (tempfile::TempDir, Vault, Binding, Store) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("Vault");
    std::fs::create_dir(&path).unwrap();
    let vault = Vault::open(&path).unwrap();
    std::fs::write(path.join("A.md"), b"Original\r\n").unwrap();
    let binding: Binding = serde_json::from_value(json!({
        "id":"a".repeat(32),"localPath":vault.info().id,"folderIdentity":vault.directory_identity().unwrap(),
        "server":"https://synthetic.example.test","ownerId":format!("own_{}","1".repeat(32)),
        "deviceId":format!("dev_{}","2".repeat(32)),"vaultId":format!("vlt_{}","3".repeat(32)),
        "epoch":format!("epc_{}","4".repeat(32)),"name":"Synthetic","connected":true
    })).unwrap();
    let mut store = Store::open(&root.path().join("exchange.db")).unwrap();
    store.bind(&vault, &binding).unwrap();
    let file: FileState = serde_json::from_value(json!({
        "kind":"live","fileId":format!("fil_{}","5".repeat(32)),"path":"A.md",
        "revision":"1","sha256":revision(b"Original\r\n"),"byteLength":10
    }))
    .unwrap();
    store
        .base(
            &binding,
            &Base {
                file,
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    (root, vault, binding, store)
}
fn sqlite_code(error: &Error) -> Option<ErrorCode> {
    match error {
        Error::Database(rusqlite::Error::SqliteFailure(code, _)) => Some(code.code),
        _ => None,
    }
}

#[test]
fn sqlite_full_before_intent_commit_preserves_original_and_prior_saved_version() {
    let (root, vault, binding, mut store) = fixture();
    let expected = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Previously saved", &expected)
        .unwrap();
    let current = vault.read_note("A.md").unwrap();
    let queued = store.enqueue_next_save(&binding).unwrap().unwrap();
    let pages: u32 = store
        .db
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap();
    store
        .db
        .pragma_update(None, "max_page_count", pages)
        .unwrap();
    let error = store
        .save_note(
            &vault,
            "A.md",
            &"New unsaved text\n".repeat(131072),
            &current.revision,
        )
        .unwrap_err();
    assert_eq!(sqlite_code(&error), Some(ErrorCode::DiskFull));
    assert_eq!(vault.read_note("A.md").unwrap().content, current.content);
    assert_eq!(store.local_saves(&binding).unwrap().len(), 1);
    assert_eq!(store.enqueue_next_save(&binding).unwrap().unwrap(), queued);
    assert_eq!(
        store
            .db
            .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    store
        .db
        .pragma_update(None, "max_page_count", pages + 8192)
        .unwrap();
    drop(store);
    let mut store = Store::open(&root.path().join("exchange.db")).unwrap();
    store
        .save_note(
            &vault,
            "A.md",
            "Saved after capacity returns",
            &current.revision,
        )
        .unwrap();
    assert_eq!(store.local_saves(&binding).unwrap().len(), 2);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Saved after capacity returns"
    );
}

#[test]
fn sqlite_full_after_incoming_publication_retains_acknowledgement_for_restart() {
    let (root, vault, binding, mut store) = fixture();
    let file = store
        .note_base(&binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let bytes = b"Incoming despite acknowledgement failure";
    let state: FileState = serde_json::from_value(json!({"kind":"live","fileId":file,"path":"A.md","revision":"2","sha256":revision(bytes),"byteLength":bytes.len()})).unwrap();
    let cursor = serde_json::from_value(json!({"epoch":binding.epoch,"sequence":"9"})).unwrap();
    let event = crate::notes::NoteEvent {
        attachments: Vec::new(),
        file: Some(state),
        bytes: Some(bytes.to_vec()),
        cursor,
        through: serde_json::from_value(json!({"epoch":binding.epoch,"sequence":"9"})).unwrap(),
        has_more: false,
    };
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    store.db.execute_batch("CREATE TABLE capacity_guard(bytes BLOB); CREATE TRIGGER exhaust_ack BEFORE UPDATE ON note_incoming WHEN NEW.state='applied' BEGIN INSERT INTO capacity_guard VALUES(zeroblob(4194304)); END;").unwrap();
    let pages: u32 = store
        .db
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .unwrap();
    store
        .db
        .pragma_update(None, "max_page_count", pages)
        .unwrap();
    let error = store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap_err();
    assert_eq!(sqlite_code(&error), Some(ErrorCode::DiskFull));
    assert_eq!(vault.read_note("A.md").unwrap().content.as_bytes(), bytes);
    assert_eq!(
        store.pending_note_updates(&binding, "A.md").unwrap(),
        std::slice::from_ref(&id)
    );
    assert_eq!(
        store
            .note_position(&binding, &file)
            .unwrap()
            .sequence
            .number(),
        0
    );
    store
        .db
        .pragma_update(None, "max_page_count", pages + 8192)
        .unwrap();
    store
        .db
        .execute_batch("DROP TRIGGER exhaust_ack; DROP TABLE capacity_guard;")
        .unwrap();
    drop(store);
    let mut store = Store::open(&root.path().join("exchange.db")).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        store
            .note_position(&binding, &file)
            .unwrap()
            .sequence
            .number(),
        9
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

#[test]
fn real_readonly_or_busy_client_database_never_writes_original_before_intent() {
    for readonly in [true, false] {
        let (root, vault, binding, mut store) = fixture();
        let before = vault.read_note("A.md").unwrap();
        let path = root.path().join("exchange.db");
        let mut blocker = None;
        if readonly {
            drop(store);
            store = Store {
                db: Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap(),
            };
        } else {
            store.db.busy_timeout(std::time::Duration::ZERO).unwrap();
            let db = Connection::open(&path).unwrap();
            db.execute_batch("BEGIN EXCLUSIVE").unwrap();
            blocker = Some(db);
        }
        let error = store
            .save_note(&vault, "A.md", "Not yet saved", &before.revision)
            .unwrap_err();
        assert_eq!(
            sqlite_code(&error),
            Some(if readonly {
                ErrorCode::ReadOnly
            } else {
                ErrorCode::DatabaseBusy
            })
        );
        assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
        drop(blocker);
        drop(store);
        let mut store = Store::open(&path).unwrap();
        assert!(store.local_saves(&binding).unwrap().is_empty());
        store
            .save_note(
                &vault,
                "A.md",
                "Saved after database recovery",
                &before.revision,
            )
            .unwrap();
        assert_eq!(store.local_saves(&binding).unwrap().len(), 1);
    }
}

#[test]
fn corrupt_client_database_is_reported_without_touching_notes_and_restores_from_its_copy() {
    let (root, vault, binding, mut store) = fixture();
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Retained local save", &before)
        .unwrap();
    let queued = store.enqueue_next_save(&binding).unwrap().unwrap();
    drop(store);
    let path = root.path().join("exchange.db");
    let backup = root.path().join("exchange.backup");
    std::fs::copy(&path, &backup).unwrap();
    std::fs::write(&path, b"Deliberately corrupt isolated test database").unwrap();
    assert!(matches!(Store::open(&path), Err(Error::Database(_))));
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Retained local save"
    );
    std::fs::copy(&backup, &path).unwrap();
    let mut store = Store::open(&path).unwrap();
    assert_eq!(store.enqueue_next_save(&binding).unwrap().unwrap(), queued);
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        b"Retained local save"
    );
}
