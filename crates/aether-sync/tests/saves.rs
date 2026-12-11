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
#[cfg(windows)]
fn unrelated_junction_does_not_stop_tracked_external_save_capture() {
    use std::os::windows::process::CommandExt;
    let tmp = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    std::fs::write(
        outside.path().join("Private.md"),
        b"Outside fixture content",
    )
    .unwrap();
    let link = vault.root().join("Unsafe");
    let output = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(&link)
        .arg(outside.path())
        .creation_flags(0x0800_0000)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "junction fixture failed: {} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    std::fs::write(vault.root().join("A.md"), b"Changed supported note").unwrap();
    let first = store.scan_saved_changes(&vault, &binding, 0).unwrap();
    assert_eq!(first.settling, 1);
    let second = store.scan_saved_changes(&vault, &binding, 2000).unwrap();
    assert_eq!(second.captured, 1);
    assert_eq!(second.issues.len(), 1);
    assert_eq!(second.issues[0].path, "Unsafe");
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        b"Changed supported note"
    );
    std::fs::remove_dir(&link).unwrap();
    assert_eq!(
        std::fs::read(outside.path().join("Private.md")).unwrap(),
        b"Outside fixture content"
    );
}

#[test]
fn external_untracked_paths_and_changed_binary_are_visible_without_invented_requests() {
    use aether_sync::reconcile::ScanIssueKind;
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    std::fs::write(vault.root().join("New.md"), b"New local note").unwrap();
    std::fs::write(vault.root().join("data.bin"), [255, 0]).unwrap();
    let state: FileState = serde_json::from_value(json!({"kind":"live","fileId":format!("fil_{}","6".repeat(32)),"path":"data.bin","revision":"1","sha256":revision(&[255, 0]),"byteLength":2})).unwrap();
    store
        .base(
            &binding,
            &Base {
                file: state,
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    let scan = store.scan_saved_changes(&vault, &binding, 0).unwrap();
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].path, "New.md");
    assert_eq!(
        serde_json::to_value(&scan.issues[0]).unwrap()["kind"],
        "untracked"
    );
    std::fs::write(vault.root().join("data.bin"), [254, 0]).unwrap();
    let scan = store.scan_saved_changes(&vault, &binding, 2000).unwrap();
    assert_eq!(scan.issues.len(), 2);
    assert!(scan
        .issues
        .iter()
        .any(|issue| issue.path == "data.bin" && issue.kind == ScanIssueKind::Unsupported));
    assert!(store.local_saves(&binding).unwrap().is_empty());
    assert!(store.claim(&binding).unwrap().is_none());
    assert_eq!(
        std::fs::read(vault.root().join("New.md")).unwrap(),
        b"New local note"
    );
}

#[test]
fn periodic_observation_captures_external_save_after_quiet_window_across_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 0)
            .unwrap()
            .captured,
        0
    );
    std::fs::write(vault.root().join("A.md"), b"\xef\xbb\xbfExternal\r\n").unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 100)
            .unwrap()
            .settling,
        1
    );
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 1599)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 1600)
            .unwrap()
            .captured,
        1
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 4000)
            .unwrap()
            .captured,
        0
    );
    let save = store.local_saves(&binding).unwrap().remove(0);
    assert_eq!(save.bytes, b"\xef\xbb\xbfExternal\r\n");
    assert_eq!(save.before_hash, revision(b"\xef\xbb\xbfOriginal\r\n"));
    assert_eq!(
        store
            .enqueue_next_save(&binding)
            .unwrap()
            .unwrap()
            .operation_id
            .as_str(),
        format!("op_{}", save.id)
    );
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        save.bytes
    );
}

#[test]
fn partial_external_writes_reset_the_window_and_preserve_distinct_successors() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let target = vault.root().join("A.md");
    std::fs::write(&target, b"").unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 0)
            .unwrap()
            .settling,
        1
    );
    std::fs::write(&target, b"First completed external save").unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 1000)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 1500)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2500)
            .unwrap()
            .captured,
        1
    );
    let first = store.enqueue_next_save(&binding).unwrap().unwrap();
    let sent = store.claim(&binding).unwrap().unwrap();
    store.unknown(&binding, &sent.operation_id).unwrap();
    std::fs::write(&target, b"\xef\xbb\xbfOriginal\r\n").unwrap();
    store.scan_saved_changes(&vault, &binding, 3000).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 4500)
            .unwrap()
            .captured,
        1
    );
    let saves = store.local_saves(&binding).unwrap();
    assert_eq!(saves.len(), 2);
    assert_ne!(saves[0].id, saves[1].id);
    assert_eq!(saves[1].before_hash, saves[0].after_hash);
    assert_eq!(store.claim(&binding).unwrap().unwrap(), first);
}

#[test]
fn explicit_save_is_not_recaptured_as_an_external_edit() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Explicit", &before)
        .unwrap();
    store.scan_saved_changes(&vault, &binding, 0).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2000)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(store.local_saves(&binding).unwrap().len(), 1);
}

#[test]
fn unlocked_observation_is_discarded_after_a_local_save_on_either_database_handle() {
    for another_handle in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        std::fs::write(vault.root().join("A.md"), b"External").unwrap();
        store.scan_saved_changes(&vault, &binding, 0).unwrap();
        let file = store.saved_scan_plan(&binding).unwrap().remove(0);
        let observed = store.observe_scan_file(&vault, file).unwrap();
        let before = vault.read_note("A.md").unwrap().revision;
        if another_handle {
            Store::open(&tmp.path().join("exchange.db"))
                .unwrap()
                .save_note(&vault, "A.md", "Explicit newer save", &before)
                .unwrap();
        } else {
            store
                .save_note(&vault, "A.md", "Explicit newer save", &before)
                .unwrap();
        }
        assert_eq!(
            store
                .commit_scan_file(&vault, &binding, observed)
                .unwrap()
                .captured,
            0
        );
        let saves = store.local_saves(&binding).unwrap();
        assert_eq!(saves.len(), 1);
        assert_eq!(saves[0].bytes, b"Explicit newer save");
        assert_eq!(
            vault.read_note("A.md").unwrap().content,
            "Explicit newer save"
        );
    }
}

#[test]
fn simultaneous_profile_handles_consume_one_stable_external_candidate_once() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut first) = setup(tmp.path());
    std::fs::write(vault.root().join("A.md"), b"External").unwrap();
    first.scan_saved_changes(&vault, &binding, 0).unwrap();
    let mut second = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let a = first.saved_scan_plan(&binding).unwrap().remove(0);
    let b = second.saved_scan_plan(&binding).unwrap().remove(0);
    let a = first.observe_scan_file_at(&vault, a, 2000).unwrap();
    let b = second.observe_scan_file_at(&vault, b, 2000).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let captured = std::thread::scope(|scope| {
        let task = scope.spawn(|| {
            barrier.wait();
            first
                .commit_scan_file(&vault, &binding, a)
                .unwrap()
                .captured
        });
        barrier.wait();
        let captured = second
            .commit_scan_file(&vault, &binding, b)
            .unwrap()
            .captured;
        captured + task.join().unwrap()
    });
    assert_eq!(captured, 1);
    assert_eq!(first.local_saves(&binding).unwrap().len(), 1);
}

#[test]
fn waiting_to_commit_does_not_inflate_the_quiet_interval_between_samples() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    std::fs::write(vault.root().join("A.md"), b"Intermediate").unwrap();
    store.scan_saved_changes(&vault, &binding, 0).unwrap();
    let file = store.saved_scan_plan(&binding).unwrap().remove(0);
    let observed = store.observe_scan_file_at(&vault, file, 1000).unwrap();
    std::fs::write(vault.root().join("A.md"), b"Completed external write").unwrap();
    assert_eq!(
        store
            .commit_scan_file(&vault, &binding, observed)
            .unwrap()
            .captured,
        0
    );
    assert!(store.local_saves(&binding).unwrap().is_empty());
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2500)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 4000)
            .unwrap()
            .captured,
        1
    );
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        b"Completed external write"
    );
}

#[test]
fn missing_invalid_and_replaced_files_do_not_publish_deletions_or_partial_text() {
    use aether_sync::reconcile::ScanIssueKind;
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let target = vault.root().join("A.md");
    std::fs::write(&target, b"external").unwrap();
    store.scan_saved_changes(&vault, &binding, 0).unwrap();
    std::fs::remove_file(&target).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2000)
            .unwrap()
            .issues[0]
            .kind,
        ScanIssueKind::Missing
    );
    std::fs::write(&target, b"external").unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 3000)
            .unwrap()
            .captured,
        0
    );
    std::fs::write(&target, [0xff]).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 5000)
            .unwrap()
            .issues[0]
            .kind,
        ScanIssueKind::Unsupported
    );
    assert!(store.local_saves(&binding).unwrap().is_empty());
    std::fs::rename(vault.root(), tmp.path().join("Moved")).unwrap();
    std::fs::create_dir(vault.root()).unwrap();
    std::fs::write(&target, b"replacement").unwrap();
    assert!(store.scan_saved_changes(&vault, &binding, 9000).is_err());
}

#[test]
fn rollback_of_clock_and_paused_queue_do_not_lose_external_save() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    store.pause_queue(&binding, true).unwrap();
    std::fs::write(vault.root().join("A.md"), b"external").unwrap();
    store.scan_saved_changes(&vault, &binding, 10000).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 1000)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2499)
            .unwrap()
            .captured,
        0
    );
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2500)
            .unwrap()
            .captured,
        1
    );
    store.enqueue_next_save(&binding).unwrap().unwrap();
    assert!(store.claim(&binding).unwrap().is_none());
    assert_eq!(store.local_saves(&binding).unwrap()[0].bytes, b"external");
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

#[path = "saves/comparison.rs"]
mod comparison;
#[path = "saves/incoming.rs"]
mod incoming;
#[path = "saves/merge.rs"]
mod merge;
#[cfg(windows)]
#[path = "saves/platform.rs"]
mod platform;
#[path = "saves/resolution.rs"]
mod resolution;
