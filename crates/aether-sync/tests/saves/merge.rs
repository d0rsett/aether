use super::*;

#[test]
fn another_saved_note_can_be_enqueued_and_sent_while_a_known_conflict_is_pending() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let a = vault.read_note("A.md").unwrap();
    store
        .save_note(&vault, "A.md", "Local A", &a.revision)
        .unwrap();
    let first = store
        .enqueue_next_note_save(&binding, "A.md")
        .unwrap()
        .unwrap();
    store
        .claim_exact(&binding, &first.operation_id)
        .unwrap()
        .unwrap();
    let base = store.note_base(&binding, "A.md").unwrap();
    let receipt:OperationResult=serde_json::from_value(json!({"vaultId":binding.vault_id,"deviceId":binding.device_id,"operationId":first.operation_id,"outcome":{"status":"rejected","error":{"code":"conflict","fileId":base.file.file_id(),"currentRevision":"8"}}})).unwrap();
    store.receipt(&binding, &receipt).unwrap();
    let event = incoming::incoming(&store, &binding, b"Conflicting server A", "19");
    store
        .retain_note_event(&vault, &binding, "A.md", &event, None)
        .unwrap()
        .unwrap();
    let b = vault.create_note("B.md", "Original B").unwrap();
    let state:FileState=serde_json::from_value(json!({"kind":"live","fileId":format!("fil_{}","6".repeat(32)),"path":"B.md","revision":"1","sha256":revision(b.content.as_bytes()),"byteLength":b.content.len()})).unwrap();
    store
        .base(
            &binding,
            &aether_sync::records::Base {
                file: state,
                epoch: binding.epoch.clone(),
                content: None,
            },
        )
        .unwrap();
    store
        .save_note(&vault, "B.md", "Saved independent B", &b.revision)
        .unwrap();
    let queued = store
        .enqueue_next_note_save(&binding, "B.md")
        .unwrap()
        .unwrap();
    let claimed = store
        .claim_exact(&binding, &queued.operation_id)
        .unwrap()
        .unwrap();
    assert_eq!(queued, claimed);
    let Message::Operation(request) = decode_json(&claimed.body).unwrap().message else {
        panic!("fixture")
    };
    assert!(
        matches!(&request.changes[0],Change::Update{expected_revision,..} if expected_revision.as_str()=="1")
    );
    assert_eq!(store.note_conflict_list(&binding).unwrap().len(), 1);
    assert_eq!(vault.read_note("A.md").unwrap().content, "Local A");
    assert_eq!(
        vault.read_note("B.md").unwrap().content,
        "Saved independent B"
    );
}

#[test]
fn displaced_editor_text_remains_exportable_after_resolution_and_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let before = vault.read_note("A.md").unwrap();
    let event = incoming::incoming(&store, &binding, b"Remote", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Original draft"))
        .unwrap()
        .unwrap();
    store
        .retain_conflict_draft(&binding, &id, "Later editor text displaced by merge")
        .unwrap();
    store
        .keep_local_note(
            &vault,
            &binding,
            &id,
            "A.md",
            "Merged result",
            &before.revision,
        )
        .unwrap();
    drop(store);
    let store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    assert!(store.note_conflict_list(&binding).unwrap().is_empty());
    let retained = store.note_version_history(&binding, &id).unwrap();
    let displaced = retained
        .iter()
        .find(|entry| {
            store
                .note_versions(&binding, &entry.id)
                .unwrap()
                .draft_bytes
                .as_deref()
                == Some(b"Later editor text displaced by merge")
        })
        .unwrap();
    store
        .export_note_version(
            &vault,
            &binding,
            &displaced.id,
            "draft",
            "Recovered draft.md",
        )
        .unwrap();
    assert_eq!(
        vault.read_note("Recovered draft.md").unwrap().content,
        "Later editor text displaced by merge"
    );
    assert_eq!(vault.read_note("A.md").unwrap().content, "Merged result");
}

#[test]
fn merge_buffers_survive_restart_and_new_conflicts_without_writing_the_original() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, binding, mut store) = setup(tmp.path());
    let original = vault.read_note("A.md").unwrap();
    let event = incoming::incoming(&store, &binding, b"Remote first", "19");
    let id = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Local unsaved"))
        .unwrap()
        .unwrap();
    assert!(store.merge_draft(&binding, &id).unwrap().is_none());
    let saved = store
        .save_merge_draft(&binding, &id, "Prepared combination", 0)
        .unwrap();
    assert_eq!(saved.version, 1);
    assert_eq!(vault.read_note("A.md").unwrap().content, original.content);
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let loaded = store.merge_draft(&binding, &id).unwrap().unwrap();
    assert_eq!(loaded.content, "Prepared combination");
    assert_eq!(loaded.source_id, id);
    assert!(store
        .save_merge_draft(&binding, &id, "Stale replacement", 0)
        .is_err());
    let mut event = incoming::incoming(&store, &binding, b"Remote second", "20");
    if let Some(FileState::Live { revision, .. }) = &mut event.file {
        *revision = "9".to_owned().try_into().unwrap();
    }
    let next = store
        .retain_note_event(&vault, &binding, "A.md", &event, Some("Later editor text"))
        .unwrap()
        .unwrap();
    let list = store.note_conflict_list(&binding).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, next);
    assert_eq!(
        store.merge_draft(&binding, &next).unwrap().unwrap().content,
        "Prepared combination"
    );
    store
        .save_merge_draft(&binding, &next, "Updated combination", 1)
        .unwrap();
    assert!(store
        .save_merge_draft(&binding, &id, "Delayed old writer", 1)
        .is_err());
    assert_eq!(
        store.merge_draft(&binding, &next).unwrap().unwrap().content,
        "Updated combination"
    );
    let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM merge_drafts", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        2
    );
    assert_eq!(vault.read_note("A.md").unwrap().content, original.content);
    assert_eq!(
        store
            .note_versions(&binding, &id)
            .unwrap()
            .draft_bytes
            .unwrap(),
        b"Local unsaved"
    );
}
