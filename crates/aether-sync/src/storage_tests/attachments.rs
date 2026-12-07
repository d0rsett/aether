use super::*;
use aether_protocol::{Change, Content, Message};
use rusqlite::params;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\noriginal";

fn incoming(store: &Store, binding: &Binding) -> crate::notes::NoteEvent {
    let base = store.note_base(binding, "A.md").unwrap();
    let text = b"![[Media/clip.png]]";
    let note: FileState = serde_json::from_value(json!({"kind":"live","fileId":base.file.file_id(),"path":"A.md","revision":"2","sha256":revision(text),"byteLength":text.len()})).unwrap();
    let asset: FileState = serde_json::from_value(json!({"kind":"live","fileId":"fil_00000000000000000000000000000002","path":"Media/clip.png","revision":"1","sha256":revision(PNG),"byteLength":PNG.len()})).unwrap();
    let cursor = serde_json::from_value(json!({"epoch":binding.epoch,"sequence":"9"})).unwrap();
    store.stage_attachment_bytes(binding, &asset, PNG).unwrap();
    crate::notes::NoteEvent {
        attachments: vec![asset],
        file: Some(note),
        bytes: Some(text.to_vec()),
        cursor,
        through: serde_json::from_value(json!({"epoch":binding.epoch,"sequence":"9"})).unwrap(),
        has_more: false,
    }
}

#[test]
fn explicit_exchange_captures_a_changed_attachment_without_rewriting_unchanged_note_text() {
    let (_root, vault, binding, mut store) = fixture();
    let text = "Original\n![[clip.png]]";
    std::fs::write(vault.root().join("A.md"), text).unwrap();
    let mut base = store.note_base(&binding, "A.md").unwrap();
    if let FileState::Live {
        sha256,
        byte_length,
        ..
    } = &mut base.file
    {
        *sha256 = revision(text.as_bytes()).try_into().unwrap();
        *byte_length = text.len() as u32;
    }
    store.base(&binding, &base).unwrap();
    let asset:FileState=serde_json::from_value(json!({"kind":"live","fileId":"fil_00000000000000000000000000000002","path":"clip.png","revision":"1","sha256":revision(PNG),"byteLength":PNG.len()})).unwrap();
    store
        .base(
            &binding,
            &Base {
                file: asset,
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    let latest = [PNG, b" new local bytes"].concat();
    std::fs::write(vault.root().join("clip.png"), &latest).unwrap();
    store
        .prepare_attachment_exchange(&vault, &binding, "A.md")
        .unwrap();
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
    let queued = store
        .enqueue_next_note_save(&binding, "A.md")
        .unwrap()
        .unwrap();
    let Message::Operation(operation) = aether_protocol::decode_json(&queued.body).unwrap().message
    else {
        panic!("operation");
    };
    assert_eq!(operation.changes.len(), 2);
    assert!(
        matches!(&operation.changes[1],Change::Update {expected_revision,..} if expected_revision.as_str()=="1")
    );
    assert_eq!(
        store
            .queued_uploads(&binding, &queued.operation_id)
            .unwrap()[0]
            .bytes,
        latest
    );
    store
        .prepare_attachment_exchange(&vault, &binding, "A.md")
        .unwrap();
    assert_eq!(
        store
            .enqueue_next_note_save(&binding, "A.md")
            .unwrap()
            .unwrap(),
        queued
    );
    assert_eq!(store.local_saves(&binding).unwrap().len(), 1);
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
}

#[test]
fn incoming_attachment_precedes_note_publication_and_keeps_a_colliding_original() {
    let (_root, vault, binding, mut store) = fixture();
    vault.create_directory("Media").unwrap();
    std::fs::write(
        vault.root().join("Media/clip.png"),
        b"Own untracked content",
    )
    .unwrap();
    let event = incoming(&store, &binding);
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .is_err());
    assert_eq!(vault.read_note("A.md").unwrap().content, "Original\r\n");
    assert_eq!(
        std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
        b"Own untracked content"
    );
    let retained: (Vec<u8>, Vec<u8>) = store
        .db
        .query_row(
            "SELECT local_bytes,bytes FROM incoming_attachments",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(retained.0, b"Own untracked content");
    assert_eq!(retained.1, PNG);
    std::fs::rename(
        vault.root().join("Media/clip.png"),
        vault.root().join("Media/own-copy.png"),
    )
    .unwrap();
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert_eq!(
        std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
        PNG
    );
    assert_eq!(vault.read_note("A.md").unwrap().content, "Original\r\n");
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "![[Media/clip.png]]"
    );
    assert_eq!(
        std::fs::read(vault.root().join("Media/own-copy.png")).unwrap(),
        b"Own untracked content"
    );
}

#[test]
fn one_attachment_never_advances_an_unread_note_cursor_and_replay_rechecks_dependencies() {
    let (_root, vault, binding, mut store) = fixture();
    let other:FileState=serde_json::from_value(json!({"kind":"live","fileId":"fil_00000000000000000000000000000003","path":"B.md","revision":"1","sha256":revision(b"Other"),"byteLength":5})).unwrap();
    std::fs::write(vault.root().join("B.md"), b"Other").unwrap();
    store
        .base(
            &binding,
            &Base {
                file: other.clone(),
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    let event = incoming(&store, &binding);
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert_eq!(
        store
            .note_position(&binding, other.file_id())
            .unwrap()
            .sequence
            .as_str(),
        "0"
    );
    std::fs::remove_file(vault.root().join("Media/clip.png")).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .is_err());
    assert_eq!(vault.read_note("A.md").unwrap().content, "Original\r\n");
    std::fs::write(vault.root().join("Media/clip.png"), PNG).unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    assert_eq!(
        store
            .note_position(&binding, other.file_id())
            .unwrap()
            .sequence
            .as_str(),
        "0"
    );
    let mut next = incoming(&store, &binding);
    if let Some(FileState::Live { revision: rev, .. }) = &mut next.file {
        *rev = "3".to_owned().try_into().unwrap();
    }
    std::fs::write(
        vault.root().join("Media/clip.png"),
        b"Independent local image",
    )
    .unwrap();
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &next, None)
        .is_err());
    assert_eq!(
        std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
        b"Independent local image"
    );
}

#[test]
fn interrupted_attachment_acknowledgement_recovers_without_overwriting_later_local_edits() {
    let (root, vault, binding, mut store) = fixture();
    let event = incoming(&store, &binding);
    store.db.execute_batch("CREATE TRIGGER reject_attachment_ack BEFORE INSERT ON bases WHEN NEW.file_id='fil_00000000000000000000000000000002' BEGIN SELECT RAISE(FAIL,'Synthetic acknowledgement failure'); END;").unwrap();
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .is_err());
    assert_eq!(
        std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
        PNG
    );
    assert_eq!(vault.read_note("A.md").unwrap().content, "Original\r\n");
    drop(store);
    let mut store = Store::open(&root.path().join("exchange.db")).unwrap();
    store
        .db
        .execute_batch("DROP TRIGGER reject_attachment_ack;")
        .unwrap();
    std::fs::write(vault.root().join("Media/clip.png"), b"Later local content").unwrap();
    assert!(store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .is_err());
    assert_eq!(
        std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
        b"Later local content"
    );
    // Restoring the verified bytes lets the retained intent acknowledge without another write.
    std::fs::write(vault.root().join("Media/clip.png"), PNG).unwrap();
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    assert!(store
        .apply_retained_note(&vault, &binding, &id, None)
        .unwrap());
    let applied: bool = store
        .db
        .query_row("SELECT applied FROM incoming_attachments", [], |r| r.get(0))
        .unwrap();
    assert!(applied);
}

#[test]
fn queued_attachment_bytes_and_identity_survive_restart_and_later_disk_edits() {
    let (root, vault, binding, mut store) = fixture();
    std::fs::write(vault.root().join("clip.png"), PNG).unwrap();
    let before = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", "Original\n![[clip.png]]", &before.revision)
        .unwrap();
    let queued = store
        .enqueue_next_note_save(&binding, "A.md")
        .unwrap()
        .unwrap();
    let message = aether_protocol::decode_json(&queued.body).unwrap().message;
    let Message::Operation(operation) = message else {
        panic!("operation");
    };
    assert_eq!(operation.changes.len(), 2);
    assert!(
        matches!(&operation.changes[1],Change::Create {path,content:Content::Upload {..},..} if path.as_str()=="clip.png")
    );
    let uploads = store
        .queued_uploads(&binding, &queued.operation_id)
        .unwrap();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].bytes, PNG);
    let upload_id = uploads[0].id.clone();
    std::fs::write(
        vault.root().join("clip.png"),
        b"\x89PNG\r\n\x1a\nnewer local bytes",
    )
    .unwrap();
    drop(store);
    let mut store = Store::open(&root.path().join("exchange.db")).unwrap();
    assert_eq!(
        store
            .enqueue_next_note_save(&binding, "A.md")
            .unwrap()
            .unwrap(),
        queued
    );
    let replay = store
        .queued_uploads(&binding, &queued.operation_id)
        .unwrap();
    assert_eq!(replay[0].id, upload_id);
    assert_eq!(replay[0].bytes, PNG);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Original\n![[clip.png]]"
    );
    assert_eq!(
        std::fs::read(vault.root().join("clip.png")).unwrap(),
        b"\x89PNG\r\n\x1a\nnewer local bytes"
    );
}

#[test]
fn failed_attachment_preparation_preserves_the_saved_note_and_does_not_queue_a_broken_group() {
    let (_root, vault, binding, mut store) = fixture();
    std::fs::write(vault.root().join("clip.png"), PNG).unwrap();
    let before = vault.read_note("A.md").unwrap();
    let text = "![[clip.png]]\n![[missing.pdf]]";
    store
        .save_note(&vault, "A.md", text, &before.revision)
        .unwrap();
    assert!(store.enqueue_next_note_save(&binding, "A.md").is_err());
    assert_eq!(store.pending(&binding).unwrap(), 0);
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
    assert_eq!(std::fs::read(vault.root().join("clip.png")).unwrap(), PNG);
    let captures: i64 = store
        .db
        .query_row("SELECT count(*) FROM attachment_captures", [], |r| r.get(0))
        .unwrap();
    assert_eq!(captures, 0);
    std::fs::write(vault.root().join("missing.pdf"), b"%PDF-1.4 synthetic").unwrap();
    let queued = store
        .enqueue_next_note_save(&binding, "A.md")
        .unwrap()
        .unwrap();
    let Message::Operation(operation) = aether_protocol::decode_json(&queued.body).unwrap().message
    else {
        panic!("operation");
    };
    assert_eq!(operation.changes.len(), 3);
    assert_eq!(store.pending(&binding).unwrap(), 1);
    assert_eq!(
        store
            .queued_uploads(&binding, &queued.operation_id)
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn schema_eleven_upgrade_keeps_queued_requests_and_original_files_intact() {
    let (root, vault, binding, mut store) = fixture();
    let before = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", "Legacy queued note", &before.revision)
        .unwrap();
    let queued = store.enqueue_next_save(&binding).unwrap().unwrap();
    store
        .db
        .execute_batch(
            "DROP TABLE namespace_snapshot_runs; ALTER TABLE initial_transfers DROP COLUMN namespace_version; DROP TABLE namespace_objects; DROP TABLE namespace_jobs; DROP TABLE namespace_cursors; DROP TABLE directory_bases; DROP TABLE initial_directories; DROP TABLE reconciliation_directories; DROP TABLE received_attachment_contents; DROP TABLE note_attachment_dependencies; DROP TABLE attachment_dependency_captures; DROP TABLE observed_attachments; DROP TABLE incoming_attachments; DROP TABLE saved_attachments; DROP TABLE attachment_captures; PRAGMA user_version=11;",
        )
        .unwrap();
    drop(store);
    let mut upgraded = Store::open(&root.path().join("exchange.db")).unwrap();
    let version: u32 = upgraded
        .db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 13);
    assert_eq!(
        upgraded.enqueue_next_save(&binding).unwrap().unwrap(),
        queued
    );
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Legacy queued note"
    );
}

#[test]
fn abandoned_downloads_are_retired_without_deleting_retained_conflict_versions() {
    for disconnect in [true, false] {
        let (_root, vault, binding, mut store) = fixture();
        let event = incoming(&store, &binding);
        std::fs::create_dir_all(vault.root().join("Media")).unwrap();
        std::fs::write(vault.root().join("Media/clip.png"), b"Own content").unwrap();
        assert!(store
            .retain_note_event(&vault, &binding, "A.md", &event, None)
            .is_err());
        if disconnect {
            store.disconnect(&binding).unwrap();
        } else {
            let mut changed = binding.clone();
            changed.epoch = "epc_ffffffffffffffffffffffffffffffff"
                .to_owned()
                .try_into()
                .unwrap();
            store
                .db
                .execute(
                    "UPDATE bindings SET json=?2 WHERE id=?1",
                    params![binding.id, serde_json::to_string(&changed).unwrap()],
                )
                .unwrap();
        }
        let path = vault.root().parent().unwrap().join("OtherVault");
        std::fs::create_dir(&path).unwrap();
        let other_vault = Vault::open(&path).unwrap();
        let mut other = binding.clone();
        other.id = crate::identifier().unwrap();
        other.local_path = other_vault.info().id;
        other.folder_identity = other_vault.directory_identity().unwrap();
        store.bind(&other_vault, &other).unwrap();
        store
            .stage_attachment_bytes(&other, &event.attachments[0], PNG)
            .unwrap();
        let abandoned: u32 = store
            .db
            .query_row(
                "SELECT count(*) FROM received_attachment_contents WHERE binding_id=?1",
                [&binding.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(abandoned, 0);
        let retained: (Vec<u8>, Vec<u8>) = store
            .db
            .query_row(
                "SELECT local_bytes,bytes FROM incoming_attachments WHERE binding_id=?1",
                [&binding.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(retained.0, b"Own content");
        assert_eq!(retained.1, PNG);
        assert_eq!(
            std::fs::read(vault.root().join("Media/clip.png")).unwrap(),
            b"Own content"
        );
    }
}

#[test]
fn oversized_atomic_attachment_group_preserves_sources_without_partial_queueing() {
    let (_root, vault, binding, mut store) = fixture();
    let mut links = Vec::new();
    for index in 0..128 {
        let path = format!("clip-{index}.png");
        std::fs::write(vault.root().join(&path), PNG).unwrap();
        links.push(format!("![[{path}]]"));
    }
    let text = links.join("\n");
    let before = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", &text, &before.revision)
        .unwrap();
    assert!(store.enqueue_next_note_save(&binding, "A.md").is_err());
    assert_eq!(store.pending(&binding).unwrap(), 0);
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
    assert_eq!(
        std::fs::read(vault.root().join("clip-127.png")).unwrap(),
        PNG
    );
    let count: u32 = store
        .db
        .query_row("SELECT count(*) FROM saved_attachments", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 128);
}

#[test]
fn transaction_budget_counts_distinct_old_and_new_versions_before_queueing() {
    let (_root, vault, binding, mut store) = fixture();
    let before = vault.read_note("A.md").unwrap();
    let text = "![[clip.png]]";
    store
        .save_note(&vault, "A.md", text, &before.revision)
        .unwrap();
    // Synthetic metadata models two large historical objects without allocating them.
    let mut base = store.note_base(&binding, "A.md").unwrap();
    if let FileState::Live { byte_length, .. } = &mut base.file {
        *byte_length = 64 * 1024 * 1024;
    }
    store.base(&binding, &base).unwrap();
    let asset:FileState=serde_json::from_value(json!({"kind":"live","fileId":"fil_00000000000000000000000000000002","path":"clip.png","revision":"1","sha256":revision(b"old asset"),"byteLength":64*1024*1024})).unwrap();
    store
        .base(
            &binding,
            &Base {
                file: asset,
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    std::fs::write(vault.root().join("clip.png"), PNG).unwrap();
    assert!(store.enqueue_next_note_save(&binding, "A.md").is_err());
    assert_eq!(store.pending(&binding).unwrap(), 0);
    assert_eq!(vault.read_note("A.md").unwrap().content, text);
    assert_eq!(std::fs::read(vault.root().join("clip.png")).unwrap(), PNG);
    // Equal old/new hashes consume one object slot, matching server deduplication.
    let changes = vec![Change::Update {
        file_id: base.file.file_id().clone(),
        expected_revision: "1".to_owned().try_into().unwrap(),
        content: Content::Upload {
            upload_id: format!("upl_{}", crate::identifier().unwrap())
                .try_into()
                .unwrap(),
            sha256: revision(b"Original\r\n").try_into().unwrap(),
            byte_length: 64 * 1024 * 1024,
        },
    }];
    store
        .validate_attachment_group_bytes(&binding, &changes)
        .unwrap();
}
