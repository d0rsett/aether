use aether_core::{files::revision, vault::Vault};
use aether_protocol::*;
use aether_sync::{records::Base, Binding, Store};
use serde_json::json;

fn setup(root: &std::path::Path) -> (Vault, Binding, Store) {
    let path = root.join("Vault");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("A.md"), b"\xef\xbb\xbfOriginal\r\n").unwrap();
    let vault = Vault::open(&path).unwrap();
    let binding:Binding=serde_json::from_value(json!({"id":"a".repeat(32),"localPath":vault.info().id,"folderIdentity":vault.directory_identity().unwrap(),"server":"https://synthetic.example.test","ownerId":format!("own_{}","1".repeat(32)),"deviceId":format!("dev_{}","2".repeat(32)),"vaultId":format!("vlt_{}","3".repeat(32)),"epoch":format!("epc_{}","4".repeat(32)),"name":"Synthetic","connected":true})).unwrap();
    let mut store = Store::open(&root.join("exchange.db")).unwrap();
    store.bind(&vault, &binding).unwrap();
    let file:FileState=serde_json::from_value(json!({"kind":"live","fileId":format!("fil_{}","5".repeat(32)),"path":"A.md","revision":"7","sha256":revision(b"\xef\xbb\xbfOriginal\r\n"),"byteLength":13})).unwrap();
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
    (vault, binding, store)
}

#[test]
fn saved_bytes_survive_a_crash_before_queueing_without_rewriting_originals() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    let captured = "\u{feff}Explicitly saved\r\n";
    let id = store
        .prepare_local_save(&vault, "A.md", captured.as_bytes(), &before)
        .unwrap()
        .unwrap();
    vault.save_note("A.md", captured, &before).unwrap();
    drop(store); // Simulate process loss after filesystem replacement, before finalization.
    let store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    let saves = store.local_saves(&binding).unwrap();
    assert_eq!(saves.len(), 1);
    assert_eq!(saves[0].id, id);
    assert_eq!(saves[0].bytes, captured.as_bytes());
    assert_eq!(saves[0].state, "saved");
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        captured.as_bytes()
    );
    // Recovery remains observational even when newer text appears outside this process.
    std::fs::write(vault.root().join("A.md"), b"Newer external text").unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        captured.as_bytes()
    );
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"Newer external text"
    );
}

#[test]
fn interrupted_saves_keep_ambiguous_candidates_without_rewriting_originals() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = std::fs::read(vault.root().join("A.md")).unwrap();
    let before = revision(&original);
    store
        .prepare_local_save(&vault, "A.md", b"Unwritten", &before)
        .unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    assert_eq!(store.local_saves(&binding).unwrap()[0].state, "uncertain");
    assert_eq!(std::fs::read(vault.root().join("A.md")).unwrap(), original);
    store
        .prepare_local_save(&vault, "A.md", b"Uncertain captured text", &before)
        .unwrap();
    std::fs::write(vault.root().join("A.md"), b"Independent external text").unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    let saves = store.local_saves(&binding).unwrap();
    assert_eq!(saves.len(), 2);
    assert_eq!(saves[1].state, "uncertain");
    assert_eq!(saves[1].bytes, b"Uncertain captured text");
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"Independent external text"
    );
}

#[test]
fn explicit_saves_keep_each_snapshot_and_validate_local_revisions_and_binding_identity() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    let first = store
        .save_note(&vault, "A.md", "First", &before)
        .unwrap()
        .revision;
    assert!(store.save_note(&vault, "A.md", "Stale", &before).is_err());
    store.save_note(&vault, "A.md", "Second", &first).unwrap();
    let saves = store.local_saves(&binding).unwrap();
    assert_eq!(saves.len(), 2);
    assert_eq!(saves[0].bytes, b"First");
    assert_eq!(saves[1].bytes, b"Second");
    assert_eq!(saves[1].before_hash, first);
    let moved = tmp.path().join("Moved");
    std::fs::rename(vault.root(), &moved).unwrap();
    assert!(store
        .recover_local_saves(&Vault::open(&moved).unwrap(), &binding)
        .is_err());
    assert_eq!(std::fs::read(moved.join("A.md")).unwrap(), b"Second");
}

#[test]
fn untracked_notes_remain_local_and_failed_intent_persistence_cannot_write_originals() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    std::fs::write(vault.root().join("Local.md"), b"Local").unwrap();
    store
        .save_note(&vault, "Local.md", "Still local", &revision(b"Local"))
        .unwrap();
    assert!(store.local_saves(&binding).unwrap().is_empty());
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_save BEFORE INSERT ON local_saves BEGIN SELECT RAISE(FAIL,'synthetic persistence failure'); END;").unwrap();
    let before = vault.read_note("A.md").unwrap();
    assert!(store
        .save_note(&vault, "A.md", "Must not write", &before.revision)
        .is_err());
    assert_eq!(vault.read_note("A.md").unwrap().revision, before.revision);
}

#[test]
fn queued_saves_use_server_bases_and_retry_exact_bytes_before_advancing_to_newer_text() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    let first = store
        .save_note(&vault, "A.md", "First snapshot", &before)
        .unwrap()
        .revision;
    store
        .save_note(&vault, "A.md", "Second snapshot", &first)
        .unwrap();
    let first_request = store.enqueue_next_save(&binding).unwrap().unwrap();
    let Message::Operation(operation) = decode_json(&first_request.body).unwrap().message else {
        panic!("operation");
    };
    let Change::Update {
        expected_revision,
        content,
        ..
    } = &operation.changes[0]
    else {
        panic!("update");
    };
    assert_eq!(expected_revision.as_str(), "7");
    assert_ne!(expected_revision.as_str(), before);
    let Content::Inline {
        sha256,
        byte_length,
        ..
    } = content
    else {
        panic!("inline");
    };
    assert_eq!(sha256.as_str(), first);
    assert_eq!(*byte_length, b"First snapshot".len() as u32);
    assert_eq!(store.claim(&binding).unwrap().unwrap(), first_request);
    store
        .unknown(&binding, &first_request.operation_id)
        .unwrap();
    assert_eq!(
        store.enqueue_next_save(&binding).unwrap().unwrap(),
        first_request
    );
    assert_eq!(store.claim(&binding).unwrap().unwrap(), first_request);
    let receipt:OperationResult=serde_json::from_value(json!({"vaultId":binding.vault_id,"deviceId":binding.device_id,"operationId":operation.operation_id,"outcome":{"status":"committed","group":{"groupId":operation.group_id,"deviceId":binding.device_id,"operationId":operation.operation_id,"cursor":{"epoch":binding.epoch,"sequence":"21"},"files":[{"kind":"live","fileId":operation.changes[0].file_id(),"path":"A.md","revision":"8","sha256":first,"byteLength":b"First snapshot".len()}]}}})).unwrap();
    store.receipt(&binding, &receipt).unwrap();
    drop(store); // Receipt is durable; the local save has not been finalized yet.
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let second = store.enqueue_next_save(&binding).unwrap().unwrap();
    assert_ne!(second.operation_id, first_request.operation_id);
    let Message::Operation(operation) = decode_json(&second.body).unwrap().message else {
        panic!("operation");
    };
    let Change::Update {
        expected_revision,
        content,
        ..
    } = &operation.changes[0]
    else {
        panic!("update");
    };
    assert_eq!(expected_revision.as_str(), "8");
    let Content::Inline { sha256, .. } = content else {
        panic!("inline");
    };
    assert_eq!(sha256.as_str(), revision(b"Second snapshot"));
    assert_eq!(vault.read_note("A.md").unwrap().content, "Second snapshot");
    assert_eq!(
        store
            .binding_cursor(&binding)
            .unwrap()
            .unwrap()
            .sequence
            .number(),
        0
    );
}

#[test]
fn finalization_failure_returns_the_committed_revision_and_preserves_a_recoverable_intent() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_finish BEFORE UPDATE ON local_saves BEGIN SELECT RAISE(FAIL,'synthetic finalization failure'); END;").unwrap();
    let before = vault.read_note("A.md").unwrap().revision;
    let outcome = store
        .save_note(
            &vault,
            "A.md",
            "Committed despite finalization failure",
            &before,
        )
        .unwrap();
    assert!(outcome.sync_warning);
    assert_eq!(outcome.revision, vault.read_note("A.md").unwrap().revision);
    db.execute_batch("DROP TRIGGER fail_finish;").unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        b"Committed despite finalization failure"
    );
    // The returned revision lets the editor save again without a false stale-file conflict.
    store
        .save_note(&vault, "A.md", "Next explicit save", &outcome.revision)
        .unwrap();
    assert_eq!(store.local_saves(&binding).unwrap().len(), 2);
}

#[test]
fn read_only_probe_preserves_local_only_paths_without_migrating_future_databases() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, _binding, _store) = setup(tmp.path());
    assert!(!Store::tracks_note(&tmp.path().join("missing.db"), &vault, "A.md").unwrap());
    assert!(Store::tracks_note(&tmp.path().join("exchange.db"), &vault, "A.md").unwrap());
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.pragma_update(None, "user_version", 99).unwrap();
    assert!(!Store::tracks_note(&tmp.path().join("exchange.db"), &vault, "Untracked.md").unwrap());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        99
    );
    let foreign = Vault::open(tmp.path()).unwrap();
    assert!(!Store::tracks_note(&tmp.path().join("exchange.db"), &foreign, "A.md").unwrap());
    std::fs::write(tmp.path().join("corrupt.db"), b"not a database").unwrap();
    assert!(Store::tracks_note(&tmp.path().join("corrupt.db"), &vault, "A.md").is_err());
}

#[test]
fn corrupt_recovery_bytes_are_not_turned_into_an_outgoing_operation() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Verified snapshot", &before)
        .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute("UPDATE local_saves SET bytes=?1", [b"Corrupt".as_slice()])
        .unwrap();
    assert!(store.enqueue_next_save(&binding).is_err());
    assert_eq!(store.pending(&binding).unwrap(), 0);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Verified snapshot"
    );
}

#[path = "saves/incoming.rs"]
mod incoming;
#[path = "saves/resolution.rs"]
mod resolution;
