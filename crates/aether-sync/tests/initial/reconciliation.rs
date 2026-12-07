use super::*;

#[test]
fn expired_cursor_recovers_older_prepared_incoming_without_overwriting_local_changes() {
    for written in [false, true] {
        for dirty in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (vault, remote, mut store) = uploaded(tmp.path());
            remote_edit(&remote, &store, "A.md", b"Earlier incoming version");
            let file = store
                .note_base(&remote.binding, "A.md")
                .unwrap()
                .file
                .file_id()
                .clone();
            let snapshot_id = scalar(format!("snp_{}", aether_sync::identifier().unwrap()));
            let snapshot = remote.snapshot(&snapshot_id).unwrap();
            let old = remote
                .server
                .read_file(&remote.actor, &remote.binding.vault_id, &file)
                .unwrap();
            let event = aether_sync::notes::NoteEvent {
                attachments: Vec::new(),
                file: Some(old.state),
                bytes: Some(b"Earlier incoming version".to_vec()),
                cursor: snapshot.cursor.clone(),
                through: snapshot.cursor,
                has_more: false,
            };
            remote.release(&snapshot_id).unwrap();
            let old_id = store
                .retain_note_event(&vault, &remote.binding, "A.md", &event, None)
                .unwrap()
                .unwrap();
            if written {
                std::fs::write(vault.root().join("A.md"), b"Earlier incoming version").unwrap();
            }
            if dirty {
                std::fs::write(vault.root().join("A.md"), b"External local edit").unwrap();
            }
            remote_edit(&remote, &store, "A.md", b"Latest snapshot version");
            let server_db =
                rusqlite::Connection::open(remote.server.layout.metadata.join("server.sqlite"))
                    .unwrap();
            server_db
                .execute(
                    "DELETE FROM journal_events WHERE vault_id=?1",
                    [remote.binding.vault_id.as_str()],
                )
                .unwrap();
            drop(store);
            let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
            let id = store.begin_reconciliation(&remote.binding).unwrap();
            store
                .receive_reconciliation(&remote.binding, &id, &remote)
                .unwrap();
            store.prepare_reconciliation(&remote.binding, &id).unwrap();
            for (file, path) in store
                .reconciliation_pending_files(&remote.binding, &id)
                .unwrap()
            {
                let draft = (dirty && path == "A.md").then_some("Unsaved editor draft");
                store
                    .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, draft)
                    .unwrap();
            }
            store.finish_reconciliation(&remote.binding, &id).unwrap();
            assert!(store
                .pending_note_updates(&remote.binding, "A.md")
                .unwrap()
                .is_empty());
            let old = store.note_versions(&remote.binding, &old_id).unwrap();
            assert_eq!(old.server_bytes.unwrap(), b"Earlier incoming version");
            assert_eq!(
                vault.read_note("A.md").unwrap().content,
                if dirty {
                    "External local edit"
                } else {
                    "Latest snapshot version"
                }
            );
            let conflicts = store.note_conflicts(&remote.binding, "A.md").unwrap();
            if dirty {
                assert_eq!(conflicts.len(), 2);
                let latest = store
                    .note_versions(&remote.binding, &conflicts[0].id)
                    .unwrap();
                assert_eq!(latest.draft_bytes.unwrap(), b"Unsaved editor draft");
                assert_eq!(latest.server_bytes.unwrap(), b"Latest snapshot version");
            } else {
                assert!(conflicts.is_empty());
            }
        }
    }
}

#[test]
fn expired_cursor_retires_prepared_bytes_before_unsupported_rename_or_delete() {
    for rename in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, remote, mut store) = uploaded(tmp.path());
        remote_edit(&remote, &store, "A.md", b"Stale prepared incoming");
        let file = store
            .note_base(&remote.binding, "A.md")
            .unwrap()
            .file
            .file_id()
            .clone();
        let snapshot_id = scalar(format!("snp_{}", aether_sync::identifier().unwrap()));
        let snapshot = remote.snapshot(&snapshot_id).unwrap();
        let current = remote
            .server
            .read_file(&remote.actor, &remote.binding.vault_id, &file)
            .unwrap();
        let FileState::Live {
            revision: expected_revision,
            ..
        } = &current.state
        else {
            panic!("live fixture")
        };
        let expected_revision = expected_revision.clone();
        let event = aether_sync::notes::NoteEvent {
            attachments: Vec::new(),
            file: Some(current.state),
            bytes: Some(b"Stale prepared incoming".to_vec()),
            cursor: snapshot.cursor.clone(),
            through: snapshot.cursor,
            has_more: false,
        };
        remote.release(&snapshot_id).unwrap();
        let old_id = store
            .retain_note_event(&vault, &remote.binding, "A.md", &event, None)
            .unwrap()
            .unwrap();
        let revision = vault.read_note("A.md").unwrap().revision;
        store
            .save_note(
                &vault,
                "A.md",
                "Queued before unsupported change",
                &revision,
            )
            .unwrap();
        let preserved = store
            .enqueue_next_note_save(&remote.binding, "A.md")
            .unwrap()
            .unwrap();
        let sent = store.claim(&remote.binding).unwrap().unwrap();
        store.unknown(&remote.binding, &sent.operation_id).unwrap();
        let change = if rename {
            Change::Rename {
                file_id: file.clone(),
                expected_revision,
                path: scalar("Renamed.md"),
                content: None,
            }
        } else {
            Change::Delete {
                file_id: file.clone(),
                expected_revision,
            }
        };
        remote
            .server
            .apply(
                &remote.actor,
                Operation {
                    directories: Vec::new(),
                    vault_id: remote.binding.vault_id.clone(),
                    device_id: remote.binding.device_id.clone(),
                    epoch: remote.binding.epoch.clone(),
                    operation_id: scalar(format!("op_{}", aether_sync::identifier().unwrap())),
                    group_id: scalar(format!("grp_{}", aether_sync::identifier().unwrap())),
                    changes: vec![change],
                },
            )
            .unwrap();
        let db = rusqlite::Connection::open(remote.server.layout.metadata.join("server.sqlite"))
            .unwrap();
        db.execute(
            "DELETE FROM journal_events WHERE vault_id=?1",
            [remote.binding.vault_id.as_str()],
        )
        .unwrap();
        let before = vault.read_note("A.md").unwrap().content;
        let id = store.begin_reconciliation(&remote.binding).unwrap();
        store
            .receive_reconciliation(&remote.binding, &id, &remote)
            .unwrap();
        store.prepare_reconciliation(&remote.binding, &id).unwrap();
        for (file, _) in store
            .reconciliation_pending_files(&remote.binding, &id)
            .unwrap()
        {
            store
                .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
                .unwrap();
        }
        store.finish_reconciliation(&remote.binding, &id).unwrap();
        assert!(store
            .pending_note_updates(&remote.binding, "A.md")
            .unwrap()
            .is_empty());
        assert!(!store
            .apply_retained_note(&vault, &remote.binding, &old_id, None)
            .unwrap());
        assert_eq!(vault.read_note("A.md").unwrap().content, before);
        assert!(!store
            .note_exchange_supported(&remote.binding, "A.md")
            .unwrap());
        let revision = vault.read_note("A.md").unwrap().revision;
        assert!(store
            .keep_local_note(
                &vault,
                &remote.binding,
                &old_id,
                "A.md",
                "Unsafe choice",
                &revision
            )
            .is_err());
        assert!(store
            .keep_remote_note(&vault, &remote.binding, &old_id, "A.md", None, &revision)
            .is_err());
        store
            .save_note(&vault, "A.md", "New local save stays local", &revision)
            .unwrap();
        assert!(store
            .enqueue_next_note_save(&remote.binding, "A.md")
            .unwrap()
            .is_none());
        assert!(store.claim(&remote.binding).unwrap().is_none());
        let revision = vault.read_note("B.md").unwrap().revision;
        store
            .save_note(&vault, "B.md", "Independent B save", &revision)
            .unwrap();
        let next = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
        let sent = store.claim(&remote.binding).unwrap().unwrap();
        assert_eq!(sent, next);
        assert_ne!(sent.operation_id, preserved.operation_id);
        let receipt = remote.operation(&sent.body).unwrap();
        store.receipt(&remote.binding, &receipt).unwrap();
        let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
        let body: String = db
            .query_row(
                "SELECT body FROM queue WHERE operation_id=?1",
                [preserved.operation_id.as_str()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(body, preserved.body);
        assert_eq!(store.pending(&remote.binding).unwrap(), 0);
        assert!(store.queue_status(&remote.binding).unwrap().held > 0);
        assert_eq!(
            store
                .note_versions(&remote.binding, &old_id)
                .unwrap()
                .server_bytes
                .unwrap(),
            b"Stale prepared incoming"
        );
        assert_eq!(
            store
                .reconciliation_progress(&remote.binding, &id)
                .unwrap()
                .issues
                .len(),
            1
        );
    }
}

#[test]
fn cleanup_removes_only_retired_unreferenced_lease_expired_acquisition_bytes() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Retained pending local bytes", &before)
        .unwrap();
    let first = store.begin_reconciliation(&remote.binding).unwrap();
    remote.fail_content_at.set(Some(2));
    assert!(store
        .receive_reconciliation(&remote.binding, &first, &remote)
        .is_err());
    assert_eq!(
        store
            .cleanup_reconciliation_cache(&remote.binding, i64::MAX)
            .unwrap(),
        0
    );
    remote.expired.set(true);
    assert!(matches!(
        store.receive_reconciliation(&remote.binding, &first, &remote),
        Err(Error::SnapshotExpired)
    ));
    assert_eq!(
        store
            .cleanup_reconciliation_cache(&remote.binding, 0)
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .cleanup_reconciliation_cache(&remote.binding, i64::MAX)
            .unwrap(),
        1
    );
    let second = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &second, &remote)
        .unwrap();
    store
        .prepare_reconciliation(&remote.binding, &second)
        .unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute(
        "UPDATE reconciliation_runs SET expired=1 WHERE id=?1",
        [&second],
    )
    .unwrap();
    assert_eq!(
        store
            .cleanup_reconciliation_cache(&remote.binding, i64::MAX)
            .unwrap(),
        0
    );
    let referenced: i64 = db
        .query_row(
            "SELECT count(*) FROM reconciliation_files WHERE run_id=?1",
            [&second],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(referenced, 2);
    assert_eq!(
        store.local_saves(&remote.binding).unwrap()[0].bytes,
        b"Retained pending local bytes"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Retained pending local bytes"
    );
    assert!(store
        .cleanup_reconciliation_cache(&remote.binding, -1)
        .is_err());
}

#[test]
fn actually_pruned_journal_requests_a_snapshot_and_reconciliation_restores_contiguous_progress() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    remote_edit(&remote, &store, "A.md", b"Server after retention");
    let server_db =
        rusqlite::Connection::open(remote.server.layout.metadata.join("server.sqlite")).unwrap();
    server_db
        .execute(
            "DELETE FROM journal_events WHERE vault_id=?1 AND sequence<=2",
            [remote.binding.vault_id.as_str()],
        )
        .unwrap();
    let after = Cursor {
        epoch: remote.binding.epoch.clone(),
        sequence: scalar("0"),
    };
    assert!(matches!(
        remote.journal(&JournalRequest {
            vault_id: remote.binding.vault_id.clone(),
            after,
            through: None,
            limit: 1
        }),
        Err(Error::ReconciliationRequired)
    ));
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    for (file, _) in store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap()
    {
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    store.finish_reconciliation(&remote.binding, &id).unwrap();
    let after = store.reconciliation_probe_cursor(&remote.binding).unwrap();
    let page = remote
        .journal(&JournalRequest {
            vault_id: remote.binding.vault_id.clone(),
            after,
            through: None,
            limit: 1,
        })
        .unwrap();
    assert!(!page.has_more);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Server after retention"
    );
}

pub(super) fn remote_edit(remote: &Local, store: &Store, path: &str, bytes: &[u8]) {
    let base = store.note_base(&remote.binding, path).unwrap();
    let current = remote
        .server
        .read_file(&remote.actor, &remote.binding.vault_id, base.file.file_id())
        .unwrap();
    let FileState::Live {
        file_id,
        revision: expected_revision,
        ..
    } = current.state
    else {
        panic!("live fixture file")
    };
    remote
        .server
        .apply(
            &remote.actor,
            Operation {
                directories: Vec::new(),
                vault_id: remote.binding.vault_id.clone(),
                device_id: remote.binding.device_id.clone(),
                epoch: remote.binding.epoch.clone(),
                operation_id: scalar(format!("op_{}", aether_sync::identifier().unwrap())),
                group_id: scalar(format!("grp_{}", aether_sync::identifier().unwrap())),
                changes: vec![Change::Update {
                    file_id,
                    expected_revision,
                    content: Content::Inline {
                        base64: STANDARD.encode(bytes),
                        sha256: scalar(revision(bytes)),
                        byte_length: bytes.len() as u32,
                    },
                }],
            },
        )
        .unwrap();
}

#[test]
fn full_snapshot_applies_clean_notes_and_commits_cursor_only_after_all_files() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    remote_edit(&remote, &store, "A.md", b"New server text\r\n");
    let before = store.binding_cursor(&remote.binding).unwrap();
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    let snapshot = store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    assert!(store.finish_reconciliation(&remote.binding, &id).is_err());
    assert_eq!(store.binding_cursor(&remote.binding).unwrap(), before);
    let files = store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap();
    for (file, _) in files {
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    store.finish_reconciliation(&remote.binding, &id).unwrap();
    assert_eq!(
        store.binding_cursor(&remote.binding).unwrap(),
        Some(snapshot.cursor)
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "New server text\r\n"
    );
    assert!(store.local_saves(&remote.binding).unwrap().is_empty());
    assert!(
        store
            .reconciliation_progress(&remote.binding, &id)
            .unwrap()
            .complete
    );
}

#[test]
fn interrupted_snapshot_application_replays_the_retained_publication() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    remote_edit(
        &remote,
        &store,
        "A.md",
        b"Server version after cursor expiry",
    );
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_progress BEFORE UPDATE OF done ON reconciliation_progress WHEN NEW.done=1 BEGIN SELECT RAISE(FAIL,'synthetic progress crash'); END;").unwrap();
    assert!(store
        .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
        .is_err());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Server version after cursor expiry"
    );
    let published = store
        .reconciliation_published_note(&vault, &remote.binding, &id, &file)
        .unwrap()
        .unwrap();
    assert_eq!(published.path, "A.md");
    assert_eq!(
        published.revision,
        revision(b"Server version after cursor expiry")
    );
    assert_eq!(published.applied.len(), 1);
    let encoded = serde_json::to_value(&published).unwrap();
    assert!(encoded.get("content").is_none());
    assert!(serde_json::to_vec(&published).unwrap().len() < 1024);
    db.execute_batch("DROP TRIGGER fail_progress;").unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    for (file, _) in store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap()
    {
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    store.finish_reconciliation(&remote.binding, &id).unwrap();
    assert!(store
        .note_conflicts(&remote.binding, "A.md")
        .unwrap()
        .is_empty());
    assert!(store.local_saves(&remote.binding).unwrap().is_empty());
}

#[test]
fn publication_before_a_failed_first_acknowledgement_is_reported_as_bounded_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let text = "Large incoming content\n".repeat(4096);
    remote_edit(&remote, &store, "A.md", text.as_bytes());
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_ack BEFORE UPDATE ON note_incoming BEGIN SELECT RAISE(FAIL,'synthetic ack failure'); END;").unwrap();
    assert!(store
        .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
        .is_err());
    let published = store
        .reconciliation_published_note(&vault, &remote.binding, &id, &file)
        .unwrap()
        .unwrap();
    assert_eq!(published.revision, revision(text.as_bytes()));
    assert!(serde_json::to_vec(&published).unwrap().len() < 1024);
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
    db.execute_batch("DROP TRIGGER fail_ack;").unwrap();
    for (file, _) in store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap()
    {
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    store.finish_reconciliation(&remote.binding, &id).unwrap();
}

#[test]
fn snapshot_conflict_keeps_unknown_request_disk_draft_and_server_versions() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Pending local save", &before)
        .unwrap();
    let request = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let sent = store.claim(&remote.binding).unwrap().unwrap();
    store.unknown(&remote.binding, &sent.operation_id).unwrap();
    remote_edit(&remote, &store, "A.md", b"Concurrent server save");
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    assert!(store
        .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, Some("Unsaved draft"))
        .unwrap()
        .is_none());
    // Repeating after an interrupted caller does not duplicate conflict records.
    store
        .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, Some("Later draft"))
        .unwrap();
    let conflicts = store.note_conflicts(&remote.binding, "A.md").unwrap();
    assert_eq!(conflicts.len(), 1);
    let versions = store
        .note_versions(&remote.binding, &conflicts[0].id)
        .unwrap();
    assert_eq!(versions.server_bytes.unwrap(), b"Concurrent server save");
    assert_eq!(versions.local_bytes.unwrap(), b"Pending local save");
    assert_eq!(versions.draft_bytes.unwrap(), b"Unsaved draft");
    assert_eq!(
        store.enqueue_next_save(&remote.binding).unwrap().unwrap(),
        request
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Pending local save"
    );
}

pub(super) fn uploaded(root: &std::path::Path) -> (Vault, Local, Store) {
    let path = root.join("Local");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("A.md"), b"First saved note\r\n").unwrap();
    std::fs::write(path.join("B.md"), b"Second saved note\r\n").unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(root, &vault);
    let mut store = Store::open(&root.join("exchange.db")).unwrap();
    store.bind(&vault, &remote.binding).unwrap();
    let initial = store.capture_initial(&vault).unwrap();
    store
        .upload_initial(&initial, &remote.binding, &remote)
        .unwrap();
    (vault, remote, store)
}

#[test]
fn reconciliation_snapshot_resumes_verified_files_after_restart_without_touching_queue_or_originals(
) {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Pending local version", &before)
        .unwrap();
    let queued = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let sent = store.claim(&remote.binding).unwrap().unwrap();
    store.unknown(&remote.binding, &sent.operation_id).unwrap();
    let position = store
        .note_position(
            &remote.binding,
            store.bases(&remote.binding).unwrap()[0].file.file_id(),
        )
        .unwrap();
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    remote.fail_content_at.set(Some(2));
    assert!(store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .is_err());
    assert_eq!(remote.content_calls.get(), 2);
    assert!(store.cached_reconciliation(&remote.binding, &id).is_err());
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert_eq!(store.begin_reconciliation(&remote.binding).unwrap(), id);
    let snapshot = store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    assert_eq!(remote.content_calls.get(), 3); // The first verified file is not downloaded twice.
    let material = store.cached_reconciliation(&remote.binding, &id).unwrap();
    assert_eq!(material.snapshot, snapshot);
    assert_eq!(material.files.len(), 2);
    let first = material
        .files
        .iter()
        .find(|file| matches!(file,FileState::Live{path,..} if path.as_str()=="A.md"))
        .unwrap();
    assert_eq!(
        store
            .reconciliation_file_bytes(&remote.binding, &id, first.file_id())
            .unwrap(),
        b"First saved note\r\n"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Pending local version"
    );
    assert_eq!(store.local_saves(&remote.binding).unwrap().len(), 1);
    assert!(store.claim(&remote.binding).unwrap().is_none());
    assert_eq!(
        store.enqueue_next_save(&remote.binding).unwrap().unwrap(),
        queued
    );
    assert_eq!(
        store
            .note_position(
                &remote.binding,
                store.bases(&remote.binding).unwrap()[0].file.file_id()
            )
            .unwrap(),
        position
    );
}

#[test]
fn crash_after_final_file_can_finalize_locally_even_after_server_pin_expires() {
    let tmp = tempfile::tempdir().unwrap();
    let (_vault, remote, mut store) = uploaded(tmp.path());
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_cached BEFORE UPDATE OF cached ON reconciliation_runs WHEN NEW.cached=1 BEGIN SELECT RAISE(FAIL,'synthetic final-cache crash'); END;").unwrap();
    assert!(store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .is_err());
    assert_eq!(remote.content_calls.get(), 2);
    db.execute_batch("DROP TRIGGER fail_cached;").unwrap();
    drop(db);
    drop(store);
    remote.release(&scalar(format!("snp_{id}"))).unwrap();
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    assert_eq!(remote.content_calls.get(), 2);
    assert_eq!(
        store
            .cached_reconciliation(&remote.binding, &id)
            .unwrap()
            .files
            .len(),
        2
    );
}

#[test]
fn expired_snapshot_starts_a_new_run_without_erasing_pending_versions() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Local newer than server", &before)
        .unwrap();
    let first = store.begin_reconciliation(&remote.binding).unwrap();
    remote.expired.set(true);
    assert!(matches!(
        store.receive_reconciliation(&remote.binding, &first, &remote),
        Err(Error::SnapshotExpired)
    ));
    let second = store.begin_reconciliation(&remote.binding).unwrap();
    assert_ne!(first, second);
    store
        .receive_reconciliation(&remote.binding, &second, &remote)
        .unwrap();
    assert_eq!(
        store.local_saves(&remote.binding).unwrap()[0].bytes,
        b"Local newer than server"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Local newer than server"
    );
}

#[test]
fn corrupted_snapshot_content_is_not_cached_and_lost_release_does_not_lose_verified_material() {
    let tmp = tempfile::tempdir().unwrap();
    let (_vault, remote, mut store) = uploaded(tmp.path());
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    remote.corrupt.set(true);
    assert!(store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .is_err());
    assert!(store.cached_reconciliation(&remote.binding, &id).is_err());
    let retired = id;
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    assert_ne!(id, retired);
    remote.release_failure.set(true);
    let snapshot = store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    let content_calls = remote.content_calls.get();
    assert_eq!(
        store
            .receive_reconciliation(&remote.binding, &id, &remote)
            .unwrap(),
        snapshot
    );
    assert_eq!(remote.content_calls.get(), content_calls);
    assert_eq!(
        store
            .cached_reconciliation(&remote.binding, &id)
            .unwrap()
            .files
            .len(),
        2
    );
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    db.execute(
        "UPDATE reconciliation_files SET bytes=x'ff' WHERE run_id=?1 AND position=0",
        [&id],
    )
    .unwrap();
    assert!(store.cached_reconciliation(&remote.binding, &id).is_err());
    assert!(store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .is_err());
    let replacement = store.begin_reconciliation(&remote.binding).unwrap();
    assert_ne!(replacement, id);
    store
        .receive_reconciliation(&remote.binding, &replacement, &remote)
        .unwrap();
    assert_eq!(
        store
            .cached_reconciliation(&remote.binding, &replacement)
            .unwrap()
            .files
            .len(),
        2
    );
}

#[test]
fn changed_server_epoch_is_cached_separately_without_rewriting_old_binding_or_requests() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Newer local history", &before)
        .unwrap();
    let request = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let metadata = remote.server.layout.metadata.join("server.sqlite");
    let expected_epoch: Epoch = scalar(format!("epc_{}", "f".repeat(32)));
    // Change the stopped fixture's epoch; no HTTP error injection substitutes for
    // the real snapshot endpoint returning another journal identity.
    drop(remote.server);
    let fixture_db = rusqlite::Connection::open(metadata).unwrap();
    fixture_db
        .execute(
            "UPDATE vaults SET epoch=?1 WHERE id=?2",
            rusqlite::params![expected_epoch.as_str(), remote.binding.vault_id.as_str()],
        )
        .unwrap();
    drop(fixture_db);
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        ..remote
    };
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    let snapshot = store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    assert_eq!(snapshot.cursor.epoch, expected_epoch);
    assert_eq!(store.binding(&vault).unwrap(), Some(remote.binding.clone()));
    assert_eq!(
        store.enqueue_next_save(&remote.binding).unwrap().unwrap(),
        request
    );
    assert_eq!(
        store.local_saves(&remote.binding).unwrap()[0].bytes,
        b"Newer local history"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Newer local history"
    );
}
