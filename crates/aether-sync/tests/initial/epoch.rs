use super::reconciliation::{remote_edit, uploaded};
use super::*;

fn copy_tree(source: &std::path::Path, target: &std::path::Path) {
    std::fs::create_dir(target).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let destination = target.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &destination);
        } else {
            std::fs::copy(entry.path(), destination).unwrap();
        }
    }
}
pub(super) fn change_epoch(remote: Local, root: &std::path::Path) -> Local {
    let metadata = remote.server.layout.metadata.join("server.sqlite");
    drop(remote.server);
    let db = rusqlite::Connection::open(metadata).unwrap();
    db.execute(
        "UPDATE vaults SET epoch=?1 WHERE id=?2",
        rusqlite::params![
            format!("epc_{}", aether_sync::identifier().unwrap()),
            remote.binding.vault_id.as_str()
        ],
    )
    .unwrap();
    drop(db);
    Local {
        server: Server::open(&root.join("server")).unwrap(),
        ..remote
    }
}
pub(super) fn adopt(vault: &Vault, remote: &Local, store: &mut Store) -> (String, Binding) {
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    for (file, _) in store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap()
    {
        store
            .stage_epoch_snapshot_note(vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    let target = store
        .adopt_reconciliation_epoch(vault, &remote.binding, &id)
        .unwrap();
    (id, target)
}

#[test]
fn prepared_old_incoming_is_retained_without_publication_when_an_older_backup_returns() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    drop(remote.server);
    copy_tree(&tmp.path().join("server"), &tmp.path().join("backup"));
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        ..remote
    };
    remote_edit(
        &remote,
        &store,
        "A.md",
        b"Old-epoch incoming version not yet published",
    );
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let mut through = None;
    let old_id = loop {
        let event = store
            .fetch_note_event(&remote.binding, &file, through.clone(), &remote)
            .unwrap();
        through = Some(event.through.clone());
        if let Some(id) = store
            .retain_note_event(&vault, &remote.binding, "A.md", &event, None)
            .unwrap()
        {
            break id;
        }
        assert!(event.has_more, "fixture update must remain in the journal");
    };
    assert_eq!(
        store.pending_note_updates(&remote.binding, "A.md").unwrap(),
        vec![old_id.clone()]
    );
    drop(remote.server);
    std::fs::rename(
        tmp.path().join("server"),
        tmp.path().join("newer-server-retained"),
    )
    .unwrap();
    copy_tree(&tmp.path().join("backup"), &tmp.path().join("server"));
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        ..remote
    };
    let remote = change_epoch(remote, tmp.path());
    let (_, target) = adopt(&vault, &remote, &mut store);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "First saved note\r\n"
    );
    assert!(store
        .pending_note_updates(&target, "A.md")
        .unwrap()
        .is_empty());
    let old = store.note_versions(&target, &old_id).unwrap();
    assert_eq!(
        old.server_bytes.unwrap(),
        b"Old-epoch incoming version not yet published"
    );
    store
        .export_note_version(&vault, &target, &old_id, "server", "Recovered.md")
        .unwrap();
    assert_eq!(
        vault.read_note("Recovered.md").unwrap().content,
        "Old-epoch incoming version not yet published"
    );
    let second_epoch_conflict = store.note_conflicts(&target, "A.md").unwrap().remove(0).id;
    drop(remote.server);
    std::fs::rename(
        tmp.path().join("server"),
        tmp.path().join("second-server-retained"),
    )
    .unwrap();
    copy_tree(&tmp.path().join("backup"), &tmp.path().join("server"));
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        binding: target.clone(),
        ..remote
    };
    let remote = change_epoch(remote, tmp.path());
    let (_, third) = adopt(&vault, &remote, &mut store);
    assert_ne!(third.epoch, target.epoch);
    assert_eq!(
        store
            .note_versions(&third, &old_id)
            .unwrap()
            .server_bytes
            .unwrap(),
        b"Old-epoch incoming version not yet published"
    );
    assert_eq!(
        store
            .note_versions(&third, &second_epoch_conflict)
            .unwrap()
            .base
            .epoch,
        store.note_versions(&third, &old_id).unwrap().base.epoch
    );
    store
        .export_note_version(&vault, &third, &old_id, "server", "After two restores.md")
        .unwrap();
    assert_eq!(
        vault.read_note("After two restores.md").unwrap().content,
        "Old-epoch incoming version not yet published"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "First saved note\r\n"
    );
}

#[test]
fn restored_older_backup_keeps_newer_local_history_and_unknown_request_until_explicit_choice() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    drop(remote.server);
    copy_tree(&tmp.path().join("server"), &tmp.path().join("backup"));
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        ..remote
    };
    remote_edit(
        &remote,
        &store,
        "A.md",
        b"Newer acknowledged server history",
    );
    let first = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &first, &remote)
        .unwrap();
    store
        .prepare_reconciliation(&remote.binding, &first)
        .unwrap();
    for (file, _) in store
        .reconciliation_pending_files(&remote.binding, &first)
        .unwrap()
    {
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &first, &file, None)
            .unwrap();
    }
    store
        .finish_reconciliation(&remote.binding, &first)
        .unwrap();
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "Unsent newer local history", &before)
        .unwrap();
    let queued = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let sent = store.claim(&remote.binding).unwrap().unwrap();
    store.unknown(&remote.binding, &sent.operation_id).unwrap();
    drop(remote.server);
    // Restore a consistent copy taken with the fixture server stopped. Preserve
    // the newer server tree separately; no user or original local file is deleted.
    std::fs::rename(
        tmp.path().join("server"),
        tmp.path().join("newer-server-retained"),
    )
    .unwrap();
    copy_tree(&tmp.path().join("backup"), &tmp.path().join("server"));
    let remote = Local {
        server: Server::open(&tmp.path().join("server")).unwrap(),
        ..remote
    };
    let remote = change_epoch(remote, tmp.path());
    let (id, target) = adopt(&vault, &remote, &mut store);
    assert_ne!(target.epoch, remote.binding.epoch);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Unsent newer local history"
    );
    assert!(store.claim(&target).unwrap().is_none());
    assert_eq!(store.queue_status(&target).unwrap().held, 1);
    let conflict = store.note_conflicts(&target, "A.md").unwrap().remove(0);
    let versions = store.note_versions(&target, &conflict.id).unwrap();
    assert_eq!(versions.base.epoch, remote.binding.epoch);
    assert!(!versions.common_base);
    assert_eq!(
        versions.base_issue,
        Some(aether_sync::notes::BaseIssue::DifferentEpoch)
    );
    assert_eq!(versions.server_bytes.unwrap(), b"First saved note\r\n");
    assert_eq!(versions.local_bytes.unwrap(), b"Unsent newer local history");
    store
        .retain_conflict_draft(&target, &conflict.id, "Edited draft after epoch adoption")
        .unwrap();
    let retained = store.note_version_history(&target, &conflict.id).unwrap();
    let displaced = retained
        .iter()
        .find(|entry| entry.id != conflict.id)
        .unwrap();
    store
        .export_note_version(
            &vault,
            &target,
            &displaced.id,
            "draft",
            "Epoch recovery draft.md",
        )
        .unwrap();
    assert_eq!(
        vault.read_note("Epoch recovery draft.md").unwrap().content,
        "Edited draft after epoch adoption"
    );
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(
        store
            .reconciliation_progress(&target, &id)
            .unwrap()
            .complete
    );
    assert_eq!(
        store
            .adopt_reconciliation_epoch(&vault, &target, &id)
            .unwrap(),
        target
    );
    let current = vault.read_note("A.md").unwrap();
    store
        .keep_local_note(
            &vault,
            &target,
            &conflict.id,
            "A.md",
            &current.content,
            &current.revision,
        )
        .unwrap();
    let next = store.enqueue_next_save(&target).unwrap().unwrap();
    assert_ne!(next.operation_id, queued.operation_id);
    let Message::Operation(operation) = decode_json(&next.body).unwrap().message else {
        panic!("operation")
    };
    assert_eq!(operation.epoch, target.epoch);
    assert!(
        matches!(&operation.changes[0],Change::Update{expected_revision,..} if expected_revision.as_str()=="1")
    );
    let saved = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    let old_body: String = saved
        .query_row(
            "SELECT body FROM queue WHERE operation_id=?1",
            [queued.operation_id.as_str()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old_body, queued.body);
    assert_eq!(store.queue_status(&target).unwrap().held, 0);
    let sent = store.claim(&target).unwrap().unwrap();
    assert_eq!(sent, next);
    let receipt = remote.operation(&sent.body).unwrap();
    store.receipt(&target, &receipt).unwrap();
    assert!(store.enqueue_next_save(&target).unwrap().is_none());
    let base = store.note_base(&target, "A.md").unwrap();
    let FileState::Live {
        file_id, revision, ..
    } = base.file
    else {
        panic!("live fixture")
    };
    assert_eq!(
        remote.revision(&file_id, &revision).unwrap(),
        b"Unsent newer local history"
    );
}

#[test]
fn renamed_or_missing_old_identity_cannot_capture_an_unrelated_path_or_block_other_notes() {
    for rename in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, remote, mut store) = uploaded(tmp.path());
        std::fs::write(vault.root().join("C.md"), b"Unrelated local note").unwrap();
        let before = vault.read_note("A.md").unwrap().revision;
        store
            .save_note(&vault, "A.md", "Old pending note", &before)
            .unwrap();
        let queued = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
        let sent = store.claim(&remote.binding).unwrap().unwrap();
        store.unknown(&remote.binding, &sent.operation_id).unwrap();
        let base = store.note_base(&remote.binding, "A.md").unwrap();
        let FileState::Live {
            file_id,
            revision: expected_revision,
            ..
        } = base.file
        else {
            panic!("fixture")
        };
        let change = if rename {
            Change::Rename {
                file_id,
                expected_revision,
                path: scalar("C.md"),
                content: None,
            }
        } else {
            Change::Delete {
                file_id,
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
        let remote = change_epoch(remote, tmp.path());
        let (id, target) = adopt(&vault, &remote, &mut store);
        assert!(store.note_base(&target, "C.md").is_err());
        assert!(store.note_base(&target, "A.md").is_err());
        store.scan_saved_changes(&vault, &target, 0).unwrap();
        assert_eq!(
            store
                .scan_saved_changes(&vault, &target, 2000)
                .unwrap()
                .captured,
            0
        );
        assert_eq!(
            vault.read_note("C.md").unwrap().content,
            "Unrelated local note"
        );
        assert_eq!(vault.read_note("A.md").unwrap().content, "Old pending note");
        assert_eq!(
            store
                .reconciliation_progress(&target, &id)
                .unwrap()
                .issues
                .len(),
            1
        );
        let before = vault.read_note("B.md").unwrap().revision;
        store
            .save_note(&vault, "B.md", "Independent new-epoch edit", &before)
            .unwrap();
        let next = store.enqueue_next_save(&target).unwrap().unwrap();
        assert_ne!(queued.operation_id, next.operation_id);
        assert_eq!(store.claim(&target).unwrap().unwrap(), next);
        assert_eq!(store.queue_status(&target).unwrap().held, 1);
    }
}
