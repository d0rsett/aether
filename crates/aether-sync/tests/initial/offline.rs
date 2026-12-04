use super::reconciliation::uploaded;
use super::*;
use aether_sync::queue::FailureKind;

#[test]
fn a_gap_in_a_journal_page_never_advances_the_note_and_valid_pagination_can_resume() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    super::reconciliation::remote_edit(&remote, &store, "A.md", b"First incoming page");
    super::reconciliation::remote_edit(&remote, &store, "A.md", b"Last incoming page");
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let before = vault.read_note("A.md").unwrap();
    let position = store.note_position(&remote.binding, &file).unwrap();
    remote.journal_gap.set(true);
    assert!(matches!(
        store.fetch_note_event(&remote.binding, &file, None, &remote),
        Err(Error::Invalid)
    ));
    assert_eq!(
        store.note_position(&remote.binding, &file).unwrap(),
        position
    );
    assert_eq!(vault.read_note("A.md").unwrap().content, before.content);
    assert!(store
        .pending_note_updates(&remote.binding, "A.md")
        .unwrap()
        .is_empty());
    let mut through = None;
    let mut pages = 0;
    loop {
        let event = store
            .fetch_note_event(&remote.binding, &file, through.clone(), &remote)
            .unwrap();
        through = Some(event.through.clone());
        if let Some(id) = store
            .retain_note_event(&vault, &remote.binding, "A.md", &event, None)
            .unwrap()
        {
            store
                .apply_retained_note(&vault, &remote.binding, &id, None)
                .unwrap();
        }
        pages += 1;
        assert!(pages <= 4);
        if !event.has_more {
            break;
        }
    }
    assert!(pages >= 2);
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Last incoming page"
    );
    assert_eq!(
        store.note_position(&remote.binding, &file).unwrap(),
        through.unwrap()
    );
}

#[test]
fn thirty_days_offline_preserves_save_order_unknown_identity_and_converges_after_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let mut revision = vault.read_note("A.md").unwrap().revision;
    for text in ["Offline first", "Offline second", "Offline first"] {
        revision = store
            .save_note(&vault, "A.md", text, &revision)
            .unwrap()
            .revision;
    }
    let first = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let sent = store.claim_at(&remote.binding, 0).unwrap().unwrap();
    store
        .queue_failure(
            &remote.binding,
            &sent.operation_id,
            FailureKind::Temporary,
            0,
            0,
            None,
        )
        .unwrap();
    for day in [1i64, 15, 30] {
        drop(store);
        store = Store::open(&tmp.path().join("exchange.db")).unwrap();
        let retry = store
            .claim_at(&remote.binding, day * 86_400_000)
            .unwrap()
            .unwrap();
        assert_eq!(retry, first);
        store
            .queue_failure(
                &remote.binding,
                &retry.operation_id,
                FailureKind::Temporary,
                day * 86_400_000,
                0,
                None,
            )
            .unwrap();
        assert_eq!(store.local_saves(&remote.binding).unwrap().len(), 3);
        assert_eq!(vault.read_note("A.md").unwrap().content, "Offline first");
    }
    store.retry_queue_head(&remote.binding).unwrap();
    let retry = store
        .claim_at(&remote.binding, 31 * 86_400_000)
        .unwrap()
        .unwrap();
    assert_eq!(retry, first);
    remote.lose.set(true);
    assert!(remote.operation(&retry.body).is_err()); // Server committed, response was lost.
    store.unknown(&remote.binding, &retry.operation_id).unwrap();
    drop(store);
    store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let replay = store
        .claim_at(&remote.binding, 31 * 86_400_000)
        .unwrap()
        .unwrap();
    assert_eq!(replay, first);
    let receipt = remote.operation(&replay.body).unwrap();
    store.receipt(&remote.binding, &receipt).unwrap();
    for expected in ["Offline second", "Offline first"] {
        let next = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
        assert_ne!(next.operation_id, first.operation_id);
        let sent = store
            .claim_at(&remote.binding, 31 * 86_400_000)
            .unwrap()
            .unwrap();
        assert_eq!(sent, next);
        let receipt = remote.operation(&sent.body).unwrap();
        store.receipt(&remote.binding, &receipt).unwrap();
        let base = store.note_base(&remote.binding, "A.md").unwrap();
        let state = remote
            .server
            .read_file(&remote.actor, &remote.binding.vault_id, base.file.file_id())
            .unwrap();
        let FileState::Live { revision, .. } = state.state else {
            panic!("live fixture")
        };
        assert_eq!(
            remote.revision(base.file.file_id(), &revision).unwrap(),
            expected.as_bytes()
        );
    }
    assert!(store.enqueue_next_save(&remote.binding).unwrap().is_none());
    assert_eq!(store.pending(&remote.binding).unwrap(), 0);
    let base = store.note_base(&remote.binding, "A.md").unwrap();
    assert!(matches!(base.file, FileState::Live {revision,..} if revision.as_str()=="4"));
    assert_eq!(vault.read_note("A.md").unwrap().revision, revision);
}
