use super::reconciliation::{remote_edit, uploaded};
use super::*;

fn apply(remote: &Local, changes: Vec<Change>) {
    let result = remote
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
                changes,
            },
        )
        .unwrap();
    assert!(matches!(result.outcome, OperationOutcome::Committed { .. }));
}
fn inline(bytes: &[u8]) -> Content {
    Content::Inline {
        base64: STANDARD.encode(bytes),
        sha256: scalar(revision(bytes)),
        byte_length: bytes.len() as u32,
    }
}
fn receive(
    vault: &Vault,
    remote: &Local,
    store: &mut Store,
    path: &str,
) -> aether_sync::Result<()> {
    let file = store
        .note_base(&remote.binding, path)?
        .file
        .file_id()
        .clone();
    let mut through = None;
    loop {
        let event = store.fetch_note_event(&remote.binding, &file, through.clone(), remote)?;
        through = Some(event.through.clone());
        if let Some(id) = store.retain_note_event(vault, &remote.binding, path, &event, None)? {
            store.apply_retained_note(vault, &remote.binding, &id, None)?;
        }
        if !event.has_more {
            break;
        }
    }
    Ok(())
}

#[test]
fn a_colliding_attachment_for_one_note_does_not_block_an_independent_note() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let bytes = b"\x89PNG\r\n\x1a\nserver";
    apply(
        &remote,
        vec![Change::Create {
            file_id: scalar("fil_00000000000000000000000000000042"),
            path: scalar("clip.png"),
            content: inline(bytes),
        }],
    );
    std::fs::write(vault.root().join("clip.png"), b"Own colliding file").unwrap();
    remote_edit(&remote, &store, "B.md", b"Independent B update");
    receive(&vault, &remote, &mut store, "B.md").unwrap();
    assert_eq!(
        vault.read_note("B.md").unwrap().content,
        "Independent B update"
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "First saved note\r\n"
    );
    assert_eq!(
        std::fs::read(vault.root().join("clip.png")).unwrap(),
        b"Own colliding file"
    );
    remote_edit(&remote, &store, "A.md", b"![[clip.png]]");
    assert!(receive(&vault, &remote, &mut store, "A.md").is_err());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "First saved note\r\n"
    );
    assert_eq!(
        std::fs::read(vault.root().join("clip.png")).unwrap(),
        b"Own colliding file"
    );
}

#[test]
fn restored_binary_conflicts_cannot_be_sent_through_a_referencing_note() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let old = b"\x89PNG\r\n\x1a\nold local";
    let restored = b"\x89PNG\r\n\x1a\nrestored server";
    let asset: FileId = scalar("fil_00000000000000000000000000000042");
    apply(
        &remote,
        vec![Change::Create {
            file_id: asset.clone(),
            path: scalar("clip.png"),
            content: inline(old),
        }],
    );
    remote_edit(&remote, &store, "A.md", b"![[clip.png]]");
    receive(&vault, &remote, &mut store, "A.md").unwrap();
    assert_eq!(std::fs::read(vault.root().join("clip.png")).unwrap(), old);
    apply(
        &remote,
        vec![Change::Update {
            file_id: asset.clone(),
            expected_revision: scalar("1"),
            content: inline(restored),
        }],
    );
    let remote = super::reconciliation_epoch::change_epoch(remote, tmp.path());
    let (_id, target) = super::reconciliation_epoch::adopt(&vault, &remote, &mut store);
    assert!(store
        .prepare_attachment_exchange(&vault, &target, "A.md")
        .is_err());
    assert_eq!(std::fs::read(vault.root().join("clip.png")).unwrap(), old);
    assert_eq!(
        remote
            .server
            .read_file(&remote.actor, &target.vault_id, &asset)
            .unwrap()
            .bytes,
        restored
    );
    let conflicts = store.note_conflicts(&target, "clip.png").unwrap();
    assert_eq!(conflicts.len(), 1);
    let versions = store.note_versions(&target, &conflicts[0].id).unwrap();
    assert_eq!(versions.local_bytes.as_deref(), Some(old.as_slice()));
    assert_eq!(versions.server_bytes.as_deref(), Some(restored.as_slice()));
    assert_eq!(vault.read_note("A.md").unwrap().content, "![[clip.png]]");
}

#[test]
fn expired_cursor_snapshot_publishes_new_attachments_before_referencing_notes() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let bytes = b"\x89PNG\r\n\x1a\nsynthetic attachment";
    let file: FileId = scalar("fil_00000000000000000000000000000042");
    let result = remote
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
                changes: vec![Change::Create {
                    file_id: file,
                    path: scalar("Assets/clip.png"),
                    content: Content::Inline {
                        base64: STANDARD.encode(bytes),
                        sha256: scalar(revision(bytes)),
                        byte_length: bytes.len() as u32,
                    },
                }],
            },
        )
        .unwrap();
    assert!(matches!(result.outcome, OperationOutcome::Committed { .. }));
    remote_edit(&remote, &store, "A.md", b"![[Assets/clip.png]]");
    let db =
        rusqlite::Connection::open(remote.server.layout.metadata.join("server.sqlite")).unwrap();
    db.execute(
        "DELETE FROM journal_events WHERE vault_id=?1",
        [remote.binding.vault_id.as_str()],
    )
    .unwrap();
    let id = store.begin_reconciliation(&remote.binding).unwrap();
    store
        .receive_reconciliation(&remote.binding, &id, &remote)
        .unwrap();
    store.prepare_reconciliation(&remote.binding, &id).unwrap();
    let pending = store
        .reconciliation_pending_files(&remote.binding, &id)
        .unwrap();
    assert_eq!(pending[0].1, "Assets/clip.png");
    for (file, path) in pending {
        if path == "A.md" {
            assert_eq!(
                std::fs::read(vault.root().join("Assets/clip.png")).unwrap(),
                bytes
            );
            std::fs::write(
                vault.root().join("Assets/clip.png"),
                b"Later independent local asset",
            )
            .unwrap();
            assert!(store
                .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
                .is_err());
            assert_eq!(
                vault.read_note("A.md").unwrap().content,
                "First saved note\r\n"
            );
            std::fs::write(vault.root().join("Assets/clip.png"), bytes).unwrap();
        }
        store
            .reconcile_snapshot_note(&vault, &remote.binding, &id, &file, None)
            .unwrap();
    }
    store.finish_reconciliation(&remote.binding, &id).unwrap();
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "![[Assets/clip.png]]"
    );
    assert_eq!(
        vault.read_note("B.md").unwrap().content,
        "Second saved note\r\n"
    );
    assert!(store
        .reconciliation_progress(&remote.binding, &id)
        .unwrap()
        .issues
        .is_empty());
}

#[test]
fn separate_imports_over_fifty_mib_publish_atomically_and_receive_without_redundant_reads() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let original_bases = store.bases(&remote.binding).unwrap();
    let mut links = Vec::new();
    for index in 0..3 {
        let bytes = vec![index as u8; 20 * 1024 * 1024];
        let imported = aether_core::attachment_import::import(
            &vault,
            "A.md",
            vec![aether_core::attachment_import::Upload {
                name: format!("part-{index}.zip"),
                data: STANDARD.encode(&bytes),
            }],
        )
        .unwrap();
        links.push(imported[0].link.clone());
    }
    let text = links.join("\n");
    let before = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", &text, &before.revision)
        .unwrap();
    let mut assets = Vec::new();
    let mut sent_count = 0;
    while let Some(queued) = store
        .enqueue_next_note_save(&remote.binding, "A.md")
        .unwrap()
    {
        let sent = store.claim(&remote.binding).unwrap().unwrap();
        assert_eq!(sent, queued);
        let Message::Operation(operation) = decode_json(&sent.body).unwrap().message else {
            panic!("operation")
        };
        assert_eq!(operation.changes.len(), 4);
        assert!(matches!(operation.changes[0], Change::Update { .. }));
        for change in &operation.changes[1..] {
            assert!(matches!(change, Change::Create { .. }));
            assets.push(change.file_id().clone());
        }
        for upload in store
            .queued_uploads(&remote.binding, &sent.operation_id)
            .unwrap()
        {
            remote
                .blob(&upload.id, &upload.hash, &upload.bytes)
                .unwrap();
        }
        let receipt = remote.operation(&sent.body).unwrap();
        store.receipt(&remote.binding, &receipt).unwrap();
        sent_count += 1;
    }
    assert_eq!(sent_count, 1);
    let latest = format!("{text}\nUpdated text");
    remote_edit(&remote, &store, "A.md", latest.as_bytes());
    for ready in [true, false] {
        let root = tmp.path().join(if ready { "ready" } else { "missing" });
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("A.md"),
            if ready {
                text.as_bytes()
            } else {
                b"First saved note\r\n"
            },
        )
        .unwrap();
        std::fs::write(root.join("B.md"), b"Second saved note\r\n").unwrap();
        let receiver = Vault::open(&root).unwrap();
        let mut binding = remote.binding.clone();
        binding.id = aether_sync::identifier().unwrap();
        binding.local_path = receiver.info().id;
        binding.folder_identity = receiver.directory_identity().unwrap();
        let mut db = Store::open(&tmp.path().join(format!("receiver-{ready}.db"))).unwrap();
        db.bind(&receiver, &binding).unwrap();
        let bases = if ready {
            store.bases(&remote.binding).unwrap()
        } else {
            original_bases.clone()
        };
        for base in &bases {
            if ready && assets.contains(base.file.file_id()) {
                let path = file_path(&base.file);
                std::fs::copy(vault.root().join(path), root.join(path)).unwrap();
            }
            db.base(&binding, base).unwrap();
        }
        remote.revision_files.borrow_mut().clear();
        let file = db
            .note_base(&binding, "A.md")
            .unwrap()
            .file
            .file_id()
            .clone();
        let mut through = None;
        loop {
            let event = db
                .fetch_note_event(&binding, &file, through.clone(), &remote)
                .unwrap();
            through = Some(event.through.clone());
            if let Some(id) = db
                .retain_note_event(&receiver, &binding, "A.md", &event, None)
                .unwrap()
            {
                db.apply_retained_note(&receiver, &binding, &id, None)
                    .unwrap();
            }
            if !event.has_more {
                break;
            }
        }
        assert_eq!(receiver.read_note("A.md").unwrap().content, latest);
        assert_eq!(
            remote
                .revision_files
                .borrow()
                .iter()
                .filter(|id| assets.contains(id))
                .count(),
            if ready { 0 } else { 3 }
        );
        for asset in &assets {
            let base = db
                .bases(&binding)
                .unwrap()
                .into_iter()
                .find(|b| b.file.file_id() == asset)
                .unwrap();
            let path = file_path(&base.file);
            assert_eq!(
                revision(&std::fs::read(root.join(path)).unwrap()),
                revision(&std::fs::read(vault.root().join(path)).unwrap())
            );
        }
    }
}

fn file_path(file: &FileState) -> &str {
    match file {
        FileState::Live { path, .. } | FileState::Deleted { path, .. } => path.as_str(),
    }
}
