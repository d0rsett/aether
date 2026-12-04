use super::incoming::incoming;
use super::*;

#[test]
fn choosing_local_retains_conflict_versions_and_queues_against_the_chosen_server_base() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let saved = store
        .save_note(&vault, "A.md", "My local save", &original.revision)
        .unwrap();
    let old = store.enqueue_next_save(&binding).unwrap().unwrap();
    let event = incoming(&store, &binding, b"Independent server save", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Newer editor draft"))
        .unwrap()
        .unwrap();
    let chosen = store
        .keep_local_note(
            &vault,
            &binding,
            &id,
            "A.md",
            "My explicitly chosen draft",
            &saved.revision,
        )
        .unwrap();
    assert_eq!(chosen.revision, vault.read_note("A.md").unwrap().revision);
    assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
    let versions = store.note_versions(&binding, &id).unwrap();
    assert_eq!(versions.server_bytes.unwrap(), b"Independent server save");
    assert_eq!(versions.local_bytes.unwrap(), b"My local save");
    assert_eq!(versions.draft_bytes.unwrap(), b"Newer editor draft");
    let next = store.enqueue_next_save(&binding).unwrap().unwrap();
    assert_ne!(next.operation_id, old.operation_id);
    let Message::Operation(operation) = decode_json(&next.body).unwrap().message else {
        panic!("operation")
    };
    let Change::Update {
        expected_revision, ..
    } = &operation.changes[0]
    else {
        panic!("update")
    };
    assert_eq!(expected_revision.as_str(), "8");
    assert_eq!(
        store
            .claim_exact(&binding, &next.operation_id)
            .unwrap()
            .unwrap(),
        next
    );
}

#[test]
fn choosing_server_preserves_local_and_editor_text_and_does_not_echo_the_change() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let saved = store
        .save_note(&vault, "A.md", "Local save", &original.revision)
        .unwrap();
    store.enqueue_next_save(&binding).unwrap();
    let event = incoming(&store, &binding, b"Server choice", "9");
    let conflict = store
        .retain_note_event(
            &vault,
            &binding,
            "A.md",
            &event,
            Some("Draft before choice"),
        )
        .unwrap()
        .unwrap();
    let pending = store
        .keep_remote_note(
            &vault,
            &binding,
            &conflict,
            "A.md",
            Some("Draft at explicit choice"),
            &saved.revision,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &pending, None)
        .unwrap());
    assert_eq!(vault.read_note("A.md").unwrap().content, "Server choice");
    assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
    assert!(store.enqueue_next_save(&binding).unwrap().is_none());
    assert_eq!(store.pending(&binding).unwrap(), 0);
    let retained = store.note_versions(&binding, &pending).unwrap();
    assert_eq!(retained.local_bytes.unwrap(), b"Local save");
    assert_eq!(retained.draft_bytes.unwrap(), b"Draft at explicit choice");
    store
        .export_note_version(&vault, &binding, &pending, "draft", "Recovered.md")
        .unwrap();
    assert_eq!(
        vault.read_note("Recovered.md").unwrap().content,
        "Draft at explicit choice"
    );
    assert!(store
        .export_note_version(&vault, &binding, &pending, "server", "Recovered.md")
        .is_err());
    assert_eq!(
        vault.read_note("Recovered.md").unwrap().content,
        "Draft at explicit choice"
    );
}

#[test]
fn new_save_after_resolution_staging_prevents_replay_from_overwriting_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server choice", "9");
    let conflict = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Draft"))
        .unwrap()
        .unwrap();
    let pending = store
        .keep_remote_note(
            &vault,
            &binding,
            &conflict,
            "A.md",
            Some("Draft"),
            &original.revision,
        )
        .unwrap();
    store
        .save_note(&vault, "A.md", "Later explicit save", &original.revision)
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &pending, None)
        .unwrap());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Later explicit save"
    );
    assert_eq!(
        store
            .note_versions(&binding, &pending)
            .unwrap()
            .observed_bytes
            .unwrap(),
        b"Later explicit save"
    );
}

#[test]
fn late_editor_protection_keeps_the_prior_draft_as_well_as_the_newer_one() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server choice", "9");
    let conflict = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("First draft"))
        .unwrap()
        .unwrap();
    let pending = store
        .keep_remote_note(
            &vault,
            &binding,
            &conflict,
            "A.md",
            Some("Draft at choice"),
            &original.revision,
        )
        .unwrap();
    store
        .apply_retained_note(&vault, &binding, &pending, None)
        .unwrap();
    store
        .protect_note_draft(&binding, &pending, "A.md", "Typed while choice was pending")
        .unwrap();
    let latest = store.note_conflicts(&binding, "A.md").unwrap();
    assert_ne!(latest[0].id, pending);
    assert_eq!(
        store
            .note_versions(&binding, &pending)
            .unwrap()
            .draft_bytes
            .unwrap(),
        b"Draft at choice"
    );
    assert_eq!(
        store
            .note_versions(&binding, &latest[0].id)
            .unwrap()
            .draft_bytes
            .unwrap(),
        b"Typed while choice was pending"
    );
}

#[cfg(windows)]
#[test]
fn a_failed_local_choice_does_not_hide_the_conflict_or_suppress_the_prior_queue() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let saved = store
        .save_note(&vault, "A.md", "Local save", &original.revision)
        .unwrap();
    store.enqueue_next_save(&binding).unwrap();
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let hold = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(vault.root().join("A.md"))
        .unwrap();
    assert!(store
        .keep_local_note(
            &vault,
            &binding,
            &id,
            "A.md",
            "Chosen draft",
            &saved.revision
        )
        .is_err());
    assert_eq!(store.note_conflicts(&binding, "A.md").unwrap()[0].id, id);
    assert_eq!(store.pending(&binding).unwrap(), 1);
    assert_eq!(vault.read_note("A.md").unwrap().content, "Local save");
    drop(hold);
    store.recover_local_saves(&vault, &binding).unwrap();
    store
        .recover_local_resolutions(&vault, &binding, "A.md")
        .unwrap();
    assert_eq!(store.note_conflicts(&binding, "A.md").unwrap()[0].id, id);
}

#[test]
fn local_choice_finalization_failure_returns_the_written_revision_and_replays_atomically() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Draft"))
        .unwrap()
        .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_resolution BEFORE UPDATE ON local_resolutions WHEN NEW.state='complete' BEGIN SELECT RAISE(FAIL,'synthetic finalization failure'); END;").unwrap();
    let outcome = store
        .keep_local_note(
            &vault,
            &binding,
            &id,
            "A.md",
            "Chosen draft",
            &original.revision,
        )
        .unwrap();
    assert!(outcome.sync_warning);
    assert_eq!(outcome.revision, vault.read_note("A.md").unwrap().revision);
    assert_eq!(store.note_conflicts(&binding, "A.md").unwrap()[0].id, id);
    store.scan_saved_changes(&vault, &binding, 0).unwrap();
    assert_eq!(
        store
            .scan_saved_changes(&vault, &binding, 2000)
            .unwrap()
            .captured,
        0
    );
    assert!(store.enqueue_next_save(&binding).unwrap().is_none());
    db.execute_batch("DROP TRIGGER fail_resolution;").unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    store.recover_local_saves(&vault, &binding).unwrap();
    store
        .recover_local_resolutions(&vault, &binding, "A.md")
        .unwrap();
    assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
    assert_eq!(vault.read_note("A.md").unwrap().content, "Chosen draft");
    let next = store.enqueue_next_save(&binding).unwrap().unwrap();
    let Message::Operation(operation) = decode_json(&next.body).unwrap().message else {
        panic!("operation")
    };
    let Change::Update {
        expected_revision, ..
    } = &operation.changes[0]
    else {
        panic!("update")
    };
    assert_eq!(expected_revision.as_str(), "8");
}

#[test]
fn a_late_draft_does_not_replace_a_newer_server_candidate_with_an_older_applied_version() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let first = incoming(&store, &binding, b"Server eight", "9");
    let applied = store
        .retain_note_event(&vault, &binding, "A.md", &first, None)
        .unwrap()
        .unwrap();
    store
        .apply_retained_note(&vault, &binding, &applied, None)
        .unwrap();
    let mut newer = incoming(&store, &binding, b"Server nine", "10");
    if let Some(FileState::Live { revision, .. }) = &mut newer.file {
        *revision = "9".to_owned().try_into().unwrap();
    }
    let conflict = store
        .retain_note_event(&vault, &binding, "A.md", &newer, Some("Draft"))
        .unwrap()
        .unwrap();
    store
        .protect_note_draft(&binding, &applied, "A.md", "Typed later")
        .unwrap();
    let conflicts = store.note_conflicts(&binding, "A.md").unwrap();
    assert_eq!(conflicts[0].id, conflict);
    let older = &conflicts[1];
    let disk = vault.read_note("A.md").unwrap();
    assert!(store
        .keep_local_note(
            &vault,
            &binding,
            &older.id,
            "A.md",
            "Chosen text",
            &disk.revision
        )
        .is_err());
    assert_eq!(
        store.note_conflicts(&binding, "A.md").unwrap()[0].id,
        conflict
    );
}

#[test]
fn deterministic_queue_link_is_repaired_after_enqueue_crash_before_conflict_resolution() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let saved = store
        .save_note(&vault, "A.md", "Local save", &original.revision)
        .unwrap();
    let old = store.enqueue_next_save(&binding).unwrap().unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute("UPDATE local_saves SET operation_id=NULL", [])
        .unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert_eq!(store.enqueue_next_save(&binding).unwrap().unwrap(), old);
    assert_eq!(
        db.query_row("SELECT operation_id FROM local_saves", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        old.operation_id.as_str()
    );
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    store
        .keep_local_note(
            &vault,
            &binding,
            &id,
            "A.md",
            "Chosen draft",
            &saved.revision,
        )
        .unwrap();
    let next = store.enqueue_next_save(&binding).unwrap().unwrap();
    assert_eq!(
        store
            .claim_exact(&binding, &next.operation_id)
            .unwrap()
            .unwrap(),
        next
    );
}
