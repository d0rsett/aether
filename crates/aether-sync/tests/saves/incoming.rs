use super::*;

pub(super) fn incoming(
    store: &Store,
    binding: &Binding,
    bytes: &[u8],
    sequence: &str,
) -> aether_sync::notes::NoteEvent {
    let base = store.note_base(binding, "A.md").unwrap();
    let file:FileState=serde_json::from_value(json!({"kind":"live","fileId":base.file.file_id(),"path":"A.md","revision":"8","sha256":revision(bytes),"byteLength":bytes.len()})).unwrap();
    let cursor: Cursor =
        serde_json::from_value(json!({"epoch":binding.epoch,"sequence":sequence})).unwrap();
    aether_sync::notes::NoteEvent {
        attachments: Vec::new(),
        file: Some(file),
        bytes: Some(bytes.to_vec()),
        cursor: cursor.clone(),
        through: cursor,
        has_more: false,
    }
}

#[test]
fn replayed_incoming_event_does_not_replace_later_local_bytes_or_duplicate_effects() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let event = incoming(&store, &binding, b"First server version", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    std::fs::write(vault.root().join("A.md"), b"Newer externally saved text").unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .is_none());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Newer externally saved text"
    );
    assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
    assert!(store
        .pending_note_updates(&binding, "A.md")
        .unwrap()
        .is_empty());
    assert_eq!(
        store
            .note_position(&binding, event.file.as_ref().unwrap().file_id())
            .unwrap(),
        event.cursor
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
        1
    );
    assert_eq!(
        store.local_saves(&binding).unwrap()[0].bytes,
        b"Newer externally saved text"
    );
}

#[test]
fn incoming_is_replayed_after_restart_and_only_then_acknowledged_without_echo() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let base = store.note_base(&binding, "A.md").unwrap();
    let event = incoming(&store, &binding, b"\xef\xbb\xbfIncoming\r\n", "42");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert_eq!(
        store
            .note_position(&binding, base.file.file_id())
            .unwrap()
            .sequence
            .number(),
        0
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().revision,
        content_hash_for_test(&base.file)
    );
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"\xef\xbb\xbfIncoming\r\n"
    );
    assert_eq!(
        store
            .note_position(&binding, base.file.file_id())
            .unwrap()
            .sequence
            .number(),
        42
    );
    assert_eq!(
        store.note_base(&binding, "A.md").unwrap().file,
        event.file.unwrap()
    );
    assert!(store.local_saves(&binding).unwrap().is_empty());
    assert!(store.enqueue_next_save(&binding).unwrap().is_none());
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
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
fn content_hash_for_test(file: &FileState) -> &str {
    match file {
        FileState::Live { sha256, .. } => sha256.as_str(),
        _ => panic!("live"),
    }
}

#[test]
fn incoming_preserves_dirty_draft_and_both_disk_versions_before_advancing_cursor() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let event = incoming(&store, &binding, b"Server edit", "9");
    let original = std::fs::read(vault.root().join("A.md")).unwrap();
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Unsaved draft"))
        .unwrap()
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(std::fs::read(vault.root().join("A.md")).unwrap(), original);
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    let retained: (Vec<u8>, Vec<u8>, Vec<u8>, String) = db
        .query_row(
            "SELECT bytes,local_bytes,draft_bytes,state FROM note_incoming WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        retained,
        (
            b"Server edit".to_vec(),
            original,
            b"Unsaved draft".to_vec(),
            "conflict".into()
        )
    );
    let base = store.note_base(&binding, "A.md").unwrap();
    assert_eq!(
        store
            .note_position(&binding, base.file.file_id())
            .unwrap()
            .sequence
            .number(),
        9
    );
    assert_ne!(base.file, event.file.unwrap());
}

#[test]
fn external_edit_between_retention_and_apply_is_saved_as_an_additional_conflict_version() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let event = incoming(&store, &binding, b"Server edit", "9");
    let original = std::fs::read(vault.root().join("A.md")).unwrap();
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    std::fs::write(vault.root().join("A.md"), b"External edit after staging").unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"External edit after staging"
    );
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    let retained: (Vec<u8>, Vec<u8>, Vec<u8>) = db
        .query_row(
            "SELECT bytes,local_bytes,observed_bytes FROM note_incoming WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        retained,
        (
            b"Server edit".to_vec(),
            original,
            b"External edit after staging".to_vec()
        )
    );
}

#[test]
fn incoming_database_failure_after_replacement_replays_acknowledgment_without_rewriting() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_apply BEFORE UPDATE ON note_incoming BEGIN SELECT RAISE(FAIL,'synthetic acknowledgement failure'); END;").unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .is_err());
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"Server edit"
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
    let file = event.file.as_ref().unwrap().file_id();
    assert_eq!(
        store
            .note_position(&binding, file)
            .unwrap()
            .sequence
            .number(),
        0
    );
    db.execute_batch("DROP TRIGGER fail_apply;").unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        store
            .note_position(&binding, file)
            .unwrap()
            .sequence
            .number(),
        9
    );
}

#[test]
fn corrupt_incoming_bytes_and_stale_cursors_are_rejected_without_changing_originals() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let mut event = incoming(&store, &binding, b"Server edit", "9");
    event.bytes = Some(b"Wrong bytes".to_vec());
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .is_err());
    event.bytes = Some(b"Server edit".to_vec());
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap();
    let mut older = event;
    older.cursor.sequence = "8".to_owned().try_into().unwrap();
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &older, None)
        .is_err());
    assert_eq!(
        std::fs::read(vault.root().join("A.md")).unwrap(),
        b"Server edit"
    );
    let other: FileId = format!("fil_{}", "6".repeat(32)).try_into().unwrap();
    assert_eq!(
        store
            .note_position(&binding, &other)
            .unwrap()
            .sequence
            .number(),
        0
    );
}

#[test]
fn apply_rechecks_explicit_saves_even_when_file_bytes_return_to_the_staged_hash() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let changed = store
        .save_note(
            &vault,
            "A.md",
            "Intervening explicit save",
            &original.revision,
        )
        .unwrap();
    store
        .save_note(&vault, "A.md", &original.content, &changed.revision)
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(vault.read_note("A.md").unwrap().content, original.content);
    assert_eq!(store.local_saves(&binding).unwrap().len(), 2);
}

#[test]
fn latest_draft_and_changed_base_are_rechecked_before_apply() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, Some("Typed after retention"))
        .unwrap());
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT draft_bytes FROM note_incoming WHERE id=?1",
            [id],
            |r| r.get::<_, Vec<u8>>(0)
        )
        .unwrap(),
        b"Typed after retention"
    );
    assert_eq!(vault.read_note("A.md").unwrap().revision, original.revision);
    // Use a fresh binding to isolate a baseline change from the already open conflict.
    let other = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(other.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming(&store, &binding, b"Server edit", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let mut base = store.note_base(&binding, "A.md").unwrap();
    if let FileState::Live { revision, .. } = &mut base.file {
        *revision = "9".to_owned().try_into().unwrap();
    }
    store.base(&binding, &base).unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(vault.read_note("A.md").unwrap().revision, original.revision);
}

#[test]
fn matching_server_bytes_do_not_rebase_older_pending_saves() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let first = store
        .save_note(&vault, "A.md", "Older pending save", &original.revision)
        .unwrap();
    store
        .save_note(&vault, "A.md", "Converged text", &first.revision)
        .unwrap();
    let event = incoming(&store, &binding, b"Converged text", "9");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    let base = store.note_base(&binding, "A.md").unwrap();
    let FileState::Live { revision, .. } = base.file else {
        panic!("live")
    };
    assert_eq!(revision.as_str(), "7");
    assert_eq!(store.local_saves(&binding).unwrap().len(), 2);
    assert_eq!(vault.read_note("A.md").unwrap().content, "Converged text");
}

#[test]
fn renamed_and_deleted_baselines_turn_retained_updates_into_durable_conflicts() {
    for deleted in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        let original = vault.read_note("A.md").unwrap();
        let event = incoming(&store, &binding, b"Server edit", "9");
        let id = store
            .retain_note_event(&vault, &binding, "A.md", &event, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            store.pending_note_updates(&binding, "A.md").unwrap(),
            vec![id.clone()]
        );
        let mut base = store.note_base(&binding, "A.md").unwrap();
        base.file = if deleted {
            serde_json::from_value(
                json!({"kind":"deleted","fileId":base.file.file_id(),"path":"A.md","revision":"9"}),
            )
            .unwrap()
        } else {
            serde_json::from_value(json!({"kind":"live","fileId":base.file.file_id(),"path":"Moved.md","revision":"9","sha256":content_hash_for_test(&base.file),"byteLength":original.content.len()})).unwrap()
        };
        store.base(&binding, &base).unwrap();
        assert!(!store
            .apply_retained_note(&vault, &binding, &id, None)
            .unwrap());
        assert!(store
            .pending_note_updates(&binding, "A.md")
            .unwrap()
            .is_empty());
        assert_eq!(store.note_conflicts(&binding, "A.md").unwrap()[0].id, id);
        assert_eq!(
            store
                .note_versions(&binding, &id)
                .unwrap()
                .server_bytes
                .unwrap(),
            b"Server edit"
        );
        assert_eq!(vault.read_note("A.md").unwrap().revision, original.revision);
    }
}
