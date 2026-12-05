use super::*;

#[test]
fn a_valid_conflicting_cached_version_is_never_replaced_by_a_save() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let mut base = store.note_base(&binding, "A.md").unwrap();
    let FileState::Live {
        file_id,
        revision: rev,
        sha256,
        byte_length,
        ..
    } = &mut base.file
    else {
        panic!("live fixture")
    };
    let other = b"Another valid version";
    *sha256 = revision(other).try_into().unwrap();
    *byte_length = other.len().try_into().unwrap();
    let file = file_id.as_str().to_owned();
    let rev = rev.as_str().to_owned();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute(
        "INSERT INTO note_bases VALUES(?1,?2,?3,?4,?5,?6)",
        rusqlite::params![
            binding.id,
            file,
            base.epoch.as_str(),
            rev,
            serde_json::to_string(&base.file).unwrap(),
            other.as_slice()
        ],
    )
    .unwrap();
    assert!(store
        .save_note(&vault, "A.md", "Replacement", &original.revision)
        .is_err());
    assert_eq!(vault.read_note("A.md").unwrap().content, original.content);
    let cached: Vec<u8> = db
        .query_row("SELECT bytes FROM note_bases", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cached, other);
}

#[test]
fn a_verified_original_repairs_a_corrupt_optional_base_before_save_or_receive() {
    for receive in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        let original = vault.read_note("A.md").unwrap();
        let base = store.note_base(&binding, "A.md").unwrap();
        let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
        let FileState::Live {
            file_id, revision, ..
        } = &base.file
        else {
            panic!("live fixture")
        };
        db.execute(
            "INSERT INTO note_bases VALUES(?1,?2,?3,?4,?5,?6)",
            rusqlite::params![
                binding.id,
                file_id.as_str(),
                base.epoch.as_str(),
                revision.as_str(),
                serde_json::to_string(&base.file).unwrap(),
                b"corrupt".as_slice()
            ],
        )
        .unwrap();
        if receive {
            let event = incoming::incoming(&store, &binding, b"Clean server update", "19");
            let id = store
                .retain_note_event(&vault, &binding, "A.md", &event, None)
                .unwrap()
                .unwrap();
            assert!(store
                .apply_retained_note(&vault, &binding, &id, None)
                .unwrap());
            assert_eq!(
                vault.read_note("A.md").unwrap().content,
                "Clean server update"
            );
        } else {
            store
                .save_note(&vault, "A.md", "Explicit replacement", &original.revision)
                .unwrap();
            assert_eq!(
                vault.read_note("A.md").unwrap().content,
                "Explicit replacement"
            );
        }
        let cached: Vec<u8> = db
            .query_row("SELECT bytes FROM note_bases", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cached, original.content.as_bytes());
    }
}

#[test]
fn the_same_display_path_does_not_authorize_another_file_identity() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap();
    let mut event = incoming::incoming(&store, &binding, b"Foreign file bytes", "19");
    if let Some(FileState::Live { file_id, .. }) = &mut event.file {
        *file_id = format!("fil_{}", "f".repeat(32)).try_into().unwrap();
    }
    assert!(matches!(
        store.retain_note_event(&vault, &binding, "A.md", &event, None),
        Err(aether_sync::Error::Binding)
    ));
    assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
    assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
}

#[test]
fn visually_equal_text_with_different_line_endings_remains_a_distinct_version() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Text\r\n", &before)
        .unwrap();
    let event = incoming::incoming(&store, &binding, b"Text\n", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert!(!store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    let versions = store.note_versions(&binding, &id).unwrap();
    assert_eq!(versions.local_bytes.unwrap(), b"Text\r\n");
    assert_eq!(versions.server_bytes.unwrap(), b"Text\n");
    assert_eq!(vault.read_note("A.md").unwrap().content, "Text\r\n");
}

#[test]
fn a_corrupt_optional_base_does_not_hide_intact_conflict_versions_or_export() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Intact local text", &before)
        .unwrap();
    let event = incoming::incoming(&store, &binding, b"Intact server text", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute(
        "UPDATE note_bases SET bytes=?1",
        [b"Corrupt optional base".as_slice()],
    )
    .unwrap();
    let versions = store.note_versions(&binding, &id).unwrap();
    assert!(!versions.common_base);
    assert!(versions.base_bytes.is_none());
    assert_eq!(versions.local_bytes.unwrap(), b"Intact local text");
    assert_eq!(versions.server_bytes.unwrap(), b"Intact server text");
    store
        .export_note_version(&vault, &binding, &id, "server", "Export.md")
        .unwrap();
    assert_eq!(
        vault.read_note("Export.md").unwrap().content,
        "Intact server text"
    );
}

#[test]
fn identical_bytes_acknowledge_unsent_saves_without_conflict_and_preserve_unknown_requests() {
    for phase in ["unsubmitted", "waiting", "unknown"] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, binding, mut store) = setup(tmp.path());
        let before = vault.read_note("A.md").unwrap().revision;
        store
            .save_note(&vault, "A.md", "\u{feff}Same exact text\r\n", &before)
            .unwrap();
        let queued = if phase != "unsubmitted" {
            store.enqueue_next_save(&binding).unwrap()
        } else {
            None
        };
        if phase == "unknown" {
            let sent = store.claim(&binding).unwrap().unwrap();
            store.unknown(&binding, &sent.operation_id).unwrap();
        }
        let event = incoming::incoming(
            &store,
            &binding,
            "\u{feff}Same exact text\r\n".as_bytes(),
            "19",
        );
        let id = store
            .retain_note_event(&vault, &binding, "A.md", &event, None)
            .unwrap()
            .unwrap();
        assert!(
            store
                .apply_retained_note(&vault, &binding, &id, None)
                .unwrap(),
            "phase={phase}"
        );
        assert!(store.note_conflicts(&binding, "A.md").unwrap().is_empty());
        assert_eq!(
            vault.read_note("A.md").unwrap().content,
            "\u{feff}Same exact text\r\n"
        );
        if phase == "unknown" {
            let queued = queued.unwrap();
            assert_eq!(store.enqueue_next_save(&binding).unwrap().unwrap(), queued);
            assert_eq!(store.claim(&binding).unwrap().unwrap(), queued);
        } else {
            assert!(store.enqueue_next_save(&binding).unwrap().is_none());
            assert_eq!(store.pending(&binding).unwrap(), 0);
        }
    }
}

#[test]
fn explicit_save_retains_exact_common_base_before_replacement_and_conflict_survives_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", "Independent local text", &before.revision)
        .unwrap();
    let event = incoming::incoming(&store, &binding, b"Independent server text", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    drop(store);
    let store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let versions = store.note_versions(&binding, &id).unwrap();
    assert!(versions.common_base);
    assert_eq!(versions.server_epoch, binding.epoch);
    assert_eq!(versions.base_bytes.unwrap(), before.content.as_bytes());
    assert_eq!(versions.local_bytes.unwrap(), b"Independent local text");
    assert_eq!(versions.server_bytes.unwrap(), b"Independent server text");
    assert_eq!(versions.base.epoch, binding.epoch);
}

#[test]
fn missing_legacy_base_is_explicit_instead_of_using_current_text_as_the_common_ancestor() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    // An external writer already replaced the only locally available old bytes.
    std::fs::write(vault.root().join("A.md"), b"Unrelated current local text").unwrap();
    let event = incoming::incoming(&store, &binding, b"New server text", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let versions = store.note_versions(&binding, &id).unwrap();
    assert!(versions.base_bytes.is_none());
    assert!(!versions.common_base);
    assert_eq!(
        versions.local_bytes.unwrap(),
        b"Unrelated current local text"
    );
    assert_eq!(versions.server_bytes.unwrap(), b"New server text");
}
