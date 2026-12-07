use super::*;
use std::collections::BTreeMap;

fn uploaded(tmp: &std::path::Path) -> (Vault, Local, Store) {
    let path = tmp.join("A");
    std::fs::create_dir(&path).unwrap();
    let vault = Vault::open(&path).unwrap();
    vault.create_directory("Old").unwrap();
    vault.create_directory("Old/Empty").unwrap();
    vault
        .create_note(
            "Old/Target.md",
            "---\naliases: [Nick]\n---\n# Section\ntext ^block\n",
        )
        .unwrap();
    vault.create_note("Ref.md","[[Old/Target#Section|label]]\n[[Nick#^block]]\n[md](Old/Target.md#Section)\n![[Old/image.png]]\n").unwrap();
    std::fs::write(path.join("Old/image.png"), b"synthetic-image").unwrap();
    let remote = setup(tmp, &vault);
    let mut db = Store::open(&tmp.join("exchange.db")).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let id = db.capture_initial(&vault).unwrap();
    db.upload_initial(&id, &remote.binding, &remote).unwrap();
    (vault, remote, db)
}
fn receiver(tmp: &std::path::Path, db: &mut Store, remote: &Local) -> (Vault, Binding) {
    let id = db.begin_initial_download(&remote.binding).unwrap();
    db.receive_initial(&id, &remote.binding, remote).unwrap();
    let vault = db.publish_initial(&id, tmp, "B", remote).unwrap();
    let mut binding = remote.binding.clone();
    binding.id = aether_sync::identifier().unwrap();
    binding.local_path = vault.info().id;
    binding.folder_identity = vault.directory_identity().unwrap();
    db.bind_initial_download(&id, &remote.binding, &vault, &binding)
        .unwrap();
    (vault, binding)
}
fn receive(db: &mut Store, vault: &Vault, binding: &Binding, remote: &Local) -> Vec<String> {
    let mut through = None;
    let mut result = Vec::new();
    loop {
        let page = db
            .fetch_namespace_page(binding, through.clone(), remote)
            .unwrap();
        through = Some(page.through.clone());
        if let Some(id) = db
            .retain_namespace_page(vault, binding, &page, &BTreeMap::new())
            .unwrap()
        {
            result.push(id);
        }
        if !page.has_more {
            break;
        }
    }
    result
}
#[test]
fn folder_rename_links_empty_folders_and_binary_preserve_ids_after_lost_reply_and_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    assert!(b.resolve("Old/Empty", false).unwrap().is_dir());
    let identities = db
        .bases(&remote.binding)
        .unwrap()
        .into_iter()
        .map(|b| b.file.file_id().clone())
        .collect::<Vec<_>>();
    let plan = aether_core::renaming::Plan::prepare_directory(&a, "Old", "New").unwrap();
    let prepared = plan.exchange_group(&a).unwrap();
    let id = db
        .prepare_namespace_change(&a, &remote.binding, prepared, Some(("Old", "New")))
        .unwrap();
    plan.apply(&a).unwrap();
    db.finish_namespace_change(&a, &remote.binding, &id)
        .unwrap();
    remote.lose.set(true);
    assert!(db.send_namespace_changes(&remote.binding, &remote).is_err());
    drop(db);
    let mut db = Store::open(&tmp.path().join("exchange.db")).unwrap();
    db.recover_sends().unwrap();
    db.retry_queue_head(&remote.binding).unwrap();
    assert_eq!(
        db.send_namespace_changes(&remote.binding, &remote).unwrap(),
        1
    );
    assert_eq!(
        db.bases(&remote.binding)
            .unwrap()
            .into_iter()
            .map(|b| b.file.file_id().clone())
            .collect::<Vec<_>>(),
        identities
    );
    for id in receive(&mut db, &b, &bind, &remote) {
        assert!(db
            .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
            .unwrap());
    }
    assert_eq!(
        a.transfer_inventory().unwrap(),
        b.transfer_inventory().unwrap()
    );
    assert!(b
        .read_note("Ref.md")
        .unwrap()
        .content
        .contains("[[New/Target#Section|label]]"));
    assert!(remote.server.check_integrity(false).unwrap().consistent);
}
#[test]
fn one_local_edit_blocks_every_member_then_explicit_retry_recovers_a_killed_apply() {
    let tmp = tempfile::tempdir().unwrap();
    let (a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let plan = aether_core::renaming::Plan::prepare_directory(&a, "Old", "New").unwrap();
    let id = db
        .prepare_namespace_change(
            &a,
            &remote.binding,
            plan.exchange_group(&a).unwrap(),
            Some(("Old", "New")),
        )
        .unwrap();
    plan.apply(&a).unwrap();
    db.finish_namespace_change(&a, &remote.binding, &id)
        .unwrap();
    db.send_namespace_changes(&remote.binding, &remote).unwrap();
    let refnote = b.read_note("Ref.md").unwrap();
    b.save_note("Ref.md", "local text", &refnote.revision)
        .unwrap();
    let before = b.transfer_inventory().unwrap();
    let ids = receive(&mut db, &b, &bind, &remote);
    assert_eq!(ids.len(), 1);
    let id = &ids[0];
    assert!(!db
        .apply_namespace_group(&b, &bind, id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert_eq!(b.transfer_inventory().unwrap(), before);
    let now = b.read_note("Ref.md").unwrap();
    b.save_note("Ref.md", &refnote.content, &now.revision)
        .unwrap();
    assert!(db
        .apply_namespace_group(
            &b,
            &bind,
            id,
            &BTreeMap::new(),
            true,
            &mut |step| if step == 1 {
                Err(aether_core::Error::Conflict)
            } else {
                Ok(())
            }
        )
        .is_err());
    drop(db);
    let mut db = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, id, &BTreeMap::new(), true, &mut |_| Ok(()))
        .unwrap());
    assert_eq!(
        a.transfer_inventory().unwrap(),
        b.transfer_inventory().unwrap()
    );
}

fn remote_operation(remote: &Local, n: u32, epoch: &Epoch, group: u32, changes: Vec<Change>) {
    let result = remote
        .server
        .apply(
            &remote.actor,
            Operation {
                directories: Vec::new(),
                vault_id: remote.binding.vault_id.clone(),
                device_id: remote.binding.device_id.clone(),
                epoch: epoch.clone(),
                operation_id: scalar(format!("op_{n:032x}")),
                group_id: scalar(format!("grp_{group:032x}")),
                changes,
            },
        )
        .unwrap();
    assert!(
        matches!(result.outcome, OperationOutcome::Committed { .. }),
        "{result:?}"
    );
}

fn remote_directory(remote: &Local, n: u32, path: &str, expected: Option<&str>, deleted: bool) {
    let result = remote
        .server
        .apply(
            &remote.actor,
            Operation {
                vault_id: remote.binding.vault_id.clone(),
                device_id: remote.binding.device_id.clone(),
                epoch: remote.binding.epoch.clone(),
                operation_id: scalar(format!("op_{n:032x}")),
                group_id: scalar(format!("grp_{n:032x}")),
                changes: Vec::new(),
                directories: vec![DirectoryChange {
                    path: scalar(path),
                    expected_revision: expected.map(scalar),
                    deleted,
                }],
            },
        )
        .unwrap();
    assert!(
        matches!(result.outcome, OperationOutcome::Committed { .. }),
        "{result:?}"
    );
}

#[test]
fn a_blocked_directory_delete_holds_later_recreation_until_explicit_retry() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    std::fs::write(
        b.resolve("Old/Empty/untracked.bin", false).unwrap(),
        b"private",
    )
    .unwrap();
    remote_directory(&remote, 40, "Old/Empty", Some("1"), true);
    remote_directory(&remote, 41, "Old/Empty", Some("2"), false);
    let page = db.fetch_namespace_page(&bind, None, &remote).unwrap();
    let id = db
        .retain_namespace_page(&b, &bind, &page, &BTreeMap::new())
        .unwrap()
        .unwrap();
    assert!(!db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    let next = db.fetch_namespace_page(&bind, None, &remote).unwrap();
    assert!(db
        .retain_namespace_page(&b, &bind, &next, &BTreeMap::new())
        .is_err());
    std::fs::remove_file(b.resolve("Old/Empty/untracked.bin", false).unwrap()).unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), true, &mut |_| Ok(()))
        .unwrap());
    let next = db.fetch_namespace_page(&bind, None, &remote).unwrap();
    let id = db
        .retain_namespace_page(&b, &bind, &next, &BTreeMap::new())
        .unwrap()
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert!(b.resolve("Old/Empty", false).unwrap().is_dir());
    assert!(db
        .directory_bases(&bind)
        .unwrap()
        .iter()
        .any(|d| d.path.as_str() == "Old/Empty" && d.revision.as_str() == "3" && !d.deleted));
}

#[test]
fn snapshot_never_overwrites_an_untracked_file_with_a_remote_directory() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    std::fs::write(b.resolve("NewFolder", false).unwrap(), b"private").unwrap();
    remote_directory(&remote, 42, "NewFolder", None, false);
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(!db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert_eq!(b.read_bytes("NewFolder", 100).unwrap(), b"private");
}

#[test]
fn snapshot_directory_tombstone_does_not_erase_a_new_live_file_at_its_path() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    remote_directory(&remote, 43, "Old/Empty", Some("1"), true);
    remote_operation(
        &remote,
        44,
        &bind.epoch,
        44,
        vec![Change::Create {
            file_id: scalar(format!("fil_{:032x}", 444)),
            path: scalar("Old/Empty"),
            content: Content::Inline {
                base64: STANDARD.encode(b"new"),
                sha256: scalar(revision(b"new")),
                byte_length: 3,
            },
        }],
    );
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert_eq!(b.read_bytes("Old/Empty", 100).unwrap(), b"new");
    assert!(matches!(
        file_state(&db, &bind, "Old/Empty"),
        FileState::Live { .. }
    ));
}
fn file_state(db: &Store, binding: &Binding, path: &str) -> FileState {
    db.bases(binding)
        .unwrap()
        .into_iter()
        .map(|b| b.file)
        .find(|s| matches!(s,FileState::Live{path:p,..}if p.as_str()==path))
        .unwrap()
}

#[test]
fn snapshot_replacing_an_identity_at_the_same_path_applies_as_one_group() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let old = file_state(&db, &bind, "Old/Target.md");
    let FileState::Live {
        file_id,
        revision: rev,
        ..
    } = old
    else {
        panic!()
    };
    let new_id: FileId = scalar(format!("fil_{:032x}", 999));
    remote_operation(
        &remote,
        30,
        &bind.epoch,
        30,
        vec![Change::Delete {
            file_id: file_id.clone(),
            expected_revision: rev,
        }],
    );
    remote_operation(
        &remote,
        32,
        &bind.epoch,
        32,
        vec![Change::Create {
            file_id: new_id.clone(),
            path: scalar("Old/Target.md"),
            content: Content::Inline {
                base64: STANDARD.encode(b"replacement"),
                sha256: scalar(revision(b"replacement")),
                byte_length: 11,
            },
        }],
    );
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert_eq!(b.read_note("Old/Target.md").unwrap().content, "replacement");
    assert_eq!(file_state(&db, &bind, "Old/Target.md").file_id(), &new_id);
    assert!(db
        .bases(&bind)
        .unwrap()
        .iter()
        .any(|b| matches!(&b.file,FileState::Deleted{file_id:id,..} if id==&file_id)));
}

#[test]
fn structural_snapshots_have_separate_provenance_and_reject_newer_bases() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let legacy = db.begin_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &legacy, &remote).unwrap();
    assert!(matches!(
        db.retain_namespace_snapshot(&b, &bind, &legacy, &BTreeMap::new()),
        Err(Error::ReconciliationRequired)
    ));
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    assert_ne!(run, legacy);
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    assert!(matches!(
        db.prepare_reconciliation(&bind, &run),
        Err(Error::ReconciliationRequired)
    ));
    let old = file_state(&db, &bind, "Old/Target.md");
    let FileState::Live {
        file_id,
        revision: rev,
        ..
    } = old
    else {
        panic!()
    };
    remote_operation(
        &remote,
        31,
        &bind.epoch,
        31,
        vec![Change::Rename {
            file_id,
            expected_revision: rev,
            path: scalar("Fresh.md"),
            content: None,
        }],
    );
    for id in receive(&mut db, &b, &bind, &remote) {
        assert!(db
            .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
            .unwrap());
    }
    assert!(matches!(
        db.retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new()),
        Err(Error::SnapshotExpired)
    ));
    assert!(b.read_note("Fresh.md").is_ok());
    let fresh = db.begin_namespace_reconciliation(&bind).unwrap();
    assert_ne!(fresh, run);
    db.receive_reconciliation(&bind, &fresh, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &fresh, &BTreeMap::new())
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
}

#[test]
fn legacy_download_requires_structural_hydration_before_confirmed_folder_rename() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let id = db.begin_initial_download(&remote.binding).unwrap();
    db.receive_initial(&id, &remote.binding, &remote).unwrap();
    let b = db
        .publish_initial(&id, tmp.path(), "Legacy", &remote)
        .unwrap();
    // A v1 capture contained note parents, but no authoritative directory list.
    std::fs::remove_dir(b.resolve("Old/Empty", false).unwrap()).unwrap();
    let sql = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    sql.execute(
        "UPDATE initial_transfers SET namespace_version=1 WHERE id=?1",
        [&id],
    )
    .unwrap();
    sql.execute(
        "DELETE FROM initial_directories WHERE transfer_id=?1",
        [&id],
    )
    .unwrap();
    drop(sql);
    assert!(db.initial_published_vault(&id).unwrap().is_some());
    let mut bind = remote.binding.clone();
    bind.id = aether_sync::identifier().unwrap();
    bind.local_path = b.info().id;
    bind.folder_identity = b.directory_identity().unwrap();
    db.bind_initial_download(&id, &remote.binding, &b, &bind)
        .unwrap();
    assert!(matches!(
        db.fetch_namespace_page(&bind, None, &remote),
        Err(Error::ReconciliationRequired)
    ));
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let job = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &job, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert!(b.resolve("Old/Empty", false).unwrap().is_dir());
    let plan = aether_core::renaming::Plan::prepare_directory(&b, "Old", "Hydrated").unwrap();
    let job = db
        .prepare_namespace_change(
            &b,
            &bind,
            plan.exchange_group(&b).unwrap(),
            Some(("Old", "Hydrated")),
        )
        .unwrap();
    plan.apply(&b).unwrap();
    db.finish_namespace_change(&b, &bind, &job).unwrap();
    assert_eq!(db.send_namespace_changes(&bind, &remote).unwrap(), 1);
}
#[test]
fn skipped_content_revision_can_be_followed_by_an_atomic_rename() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let file = file_state(&db, &bind, "Old/Target.md");
    let FileState::Live {
        file_id,
        revision: rev,
        ..
    } = file
    else {
        panic!()
    };
    remote_operation(
        &remote,
        10,
        &bind.epoch,
        10,
        vec![Change::Update {
            file_id: file_id.clone(),
            expected_revision: rev,
            content: Content::Inline {
                base64: STANDARD.encode(b"new saved body"),
                sha256: scalar(revision(b"new saved body")),
                byte_length: 14,
            },
        }],
    );
    remote_operation(
        &remote,
        11,
        &bind.epoch,
        11,
        vec![Change::Rename {
            file_id: file_id.clone(),
            expected_revision: scalar("2"),
            path: scalar("Final.md"),
            content: None,
        }],
    );
    for id in receive(&mut db, &b, &bind, &remote) {
        assert!(db
            .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
            .unwrap());
    }
    assert_eq!(b.read_note("Final.md").unwrap().content, "new saved body");
    assert!(!b.resolve("Old/Target.md", false).unwrap().exists());
}
#[test]
fn full_snapshot_applies_folder_rename_and_file_tombstone_as_one_local_group() {
    let tmp = tempfile::tempdir().unwrap();
    let (a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let plan = aether_core::renaming::Plan::prepare_directory(&a, "Old", "New").unwrap();
    let id = db
        .prepare_namespace_change(
            &a,
            &remote.binding,
            plan.exchange_group(&a).unwrap(),
            Some(("Old", "New")),
        )
        .unwrap();
    plan.apply(&a).unwrap();
    db.finish_namespace_change(&a, &remote.binding, &id)
        .unwrap();
    db.send_namespace_changes(&remote.binding, &remote).unwrap();
    let asset = file_state(&db, &remote.binding, "New/image.png");
    let FileState::Live {
        file_id,
        revision: rev,
        ..
    } = asset
    else {
        panic!()
    };
    remote_operation(
        &remote,
        10,
        &bind.epoch,
        10,
        vec![Change::Delete {
            file_id,
            expected_revision: rev,
        }],
    );
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert!(b.resolve("New/Empty", false).unwrap().is_dir());
    assert!(!b.resolve("Old", false).unwrap().exists());
    assert!(!b.resolve("New/image.png", false).unwrap().exists());
    assert!(db
        .bases(&bind)
        .unwrap()
        .iter()
        .any(|b| matches!(&b.file,FileState::Deleted{path,..}if path.as_str()=="New/image.png")));
    assert!(
        !db.fetch_namespace_page(&bind, None, &remote)
            .unwrap()
            .has_more
    );
}
#[test]
fn epoch_snapshot_requires_review_and_a_reused_group_id_is_not_skipped() {
    let tmp = tempfile::tempdir().unwrap();
    let (_a, remote, mut db) = uploaded(tmp.path());
    let (b, bind) = receiver(tmp.path(), &mut db, &remote);
    let file = file_state(&db, &bind, "Old/Target.md");
    let FileState::Live {
        file_id,
        revision: rev,
        ..
    } = file
    else {
        panic!()
    };
    remote_operation(
        &remote,
        10,
        &bind.epoch,
        10,
        vec![Change::Rename {
            file_id: file_id.clone(),
            expected_revision: rev,
            path: scalar("Middle.md"),
            content: None,
        }],
    );
    for id in receive(&mut db, &b, &bind, &remote) {
        assert!(db
            .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
            .unwrap());
    }
    let remote = super::reconciliation_epoch::change_epoch(remote, tmp.path());
    assert!(matches!(
        db.fetch_namespace_page(&bind, None, &remote),
        Err(Error::ReconciliationRequired)
    ));
    let run = db.begin_namespace_reconciliation(&bind).unwrap();
    db.receive_reconciliation(&bind, &run, &remote).unwrap();
    let id = db
        .retain_namespace_snapshot(&b, &bind, &run, &BTreeMap::new())
        .unwrap();
    assert!(!db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
        .unwrap());
    assert!(db
        .apply_namespace_group(&b, &bind, &id, &BTreeMap::new(), true, &mut |_| Ok(()))
        .unwrap());
    let adopted = db.binding(&b).unwrap().unwrap();
    assert_ne!(adopted.epoch, bind.epoch);
    remote_operation(
        &remote,
        11,
        &adopted.epoch,
        10,
        vec![Change::Rename {
            file_id,
            expected_revision: scalar("2"),
            path: scalar("Final.md"),
            content: None,
        }],
    );
    for id in receive(&mut db, &b, &adopted, &remote) {
        assert!(db
            .apply_namespace_group(&b, &adopted, &id, &BTreeMap::new(), false, &mut |_| Ok(()))
            .unwrap());
    }
    assert!(b.resolve("Final.md", false).unwrap().is_file());
    assert!(!b.resolve("Middle.md", false).unwrap().exists());
}
