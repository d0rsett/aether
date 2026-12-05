use super::reconciliation::{remote_edit, uploaded};
use super::*;

fn receive(vault: &Vault, remote: &Local, store: &mut Store) -> Vec<String> {
    let file = store
        .note_base(&remote.binding, "A.md")
        .unwrap()
        .file
        .file_id()
        .clone();
    let mut through = None;
    let mut retained = Vec::new();
    loop {
        let event = store
            .fetch_note_event(&remote.binding, &file, through.clone(), remote)
            .unwrap();
        through = Some(event.through.clone());
        if let Some(id) = store
            .retain_note_event(vault, &remote.binding, "A.md", &event, None)
            .unwrap()
        {
            store
                .apply_retained_note(vault, &remote.binding, &id, None)
                .unwrap();
            retained.push(id);
        }
        if !event.has_more {
            break;
        }
    }
    retained
}

#[test]
fn a_repeated_conflict_keeps_the_prepared_result_and_uses_a_new_latest_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    store
        .save_note(&vault, "A.md", "First local version", &before)
        .unwrap();
    remote_edit(&remote, &store, "A.md", b"First server version");
    receive(&vault, &remote, &mut store);
    let first = store
        .note_conflicts(&remote.binding, "A.md")
        .unwrap()
        .remove(0);
    let current = vault.read_note("A.md").unwrap();
    store
        .keep_local_note(
            &vault,
            &remote.binding,
            &first.id,
            "A.md",
            "Prepared combined result",
            &current.revision,
        )
        .unwrap();
    let old = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    remote_edit(&remote, &store, "A.md", b"Server changed during choice");
    store.claim(&remote.binding).unwrap().unwrap();
    let rejected = remote.operation(&old.body).unwrap();
    assert!(matches!(
        rejected.outcome,
        OperationOutcome::Rejected {
            error: ProtocolError::Conflict { .. }
        }
    ));
    store.receipt(&remote.binding, &rejected).unwrap();
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    receive(&vault, &remote, &mut store);
    let latest = store
        .note_conflicts(&remote.binding, "A.md")
        .unwrap()
        .remove(0);
    assert_ne!(latest.id, first.id);
    let versions = store.note_versions(&remote.binding, &latest.id).unwrap();
    assert_eq!(versions.local_bytes.unwrap(), b"Prepared combined result");
    assert_eq!(
        versions.server_bytes.unwrap(),
        b"Server changed during choice"
    );
    assert_eq!(versions.base_bytes.unwrap(), b"First server version");
    assert!(versions.common_base);
    let current = vault.read_note("A.md").unwrap();
    assert!(store
        .keep_local_note(
            &vault,
            &remote.binding,
            &first.id,
            "A.md",
            "Stale choice",
            &current.revision
        )
        .is_err());
    assert!(store
        .keep_remote_note(
            &vault,
            &remote.binding,
            &first.id,
            "A.md",
            None,
            &current.revision
        )
        .is_err());
    assert_eq!(
        vault.read_note("A.md").unwrap().content,
        "Prepared combined result"
    );
    store
        .keep_local_note(
            &vault,
            &remote.binding,
            &latest.id,
            "A.md",
            &current.content,
            &current.revision,
        )
        .unwrap();
    let next = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    assert_ne!(next.operation_id, old.operation_id);
    let Message::Operation(request) = decode_json(&next.body).unwrap().message else {
        panic!("operation")
    };
    assert!(
        matches!(&request.changes[0],Change::Update{expected_revision,..} if expected_revision.as_str()=="3")
    );
    store.claim(&remote.binding).unwrap().unwrap();
    store
        .receipt(&remote.binding, &remote.operation(&next.body).unwrap())
        .unwrap();
    assert!(store.enqueue_next_save(&remote.binding).unwrap().is_none());
    assert_eq!(store.pending(&remote.binding).unwrap(), 0);
    assert_eq!(
        store
            .note_versions(&remote.binding, &first.id)
            .unwrap()
            .local_bytes
            .unwrap(),
        b"First local version"
    );
}

#[test]
fn restoring_a_historical_version_uses_a_new_request_and_increments_the_current_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    remote_edit(&remote, &store, "A.md", b"Historical revision two");
    let historical = receive(&vault, &remote, &mut store).pop().unwrap();
    remote_edit(&remote, &store, "A.md", b"Current revision three");
    receive(&vault, &remote, &mut store);
    drop(store);
    let mut store = Store::open(&tmp.path().join("exchange.db")).unwrap();
    let current = vault.read_note("A.md").unwrap();
    store
        .export_note_version(
            &vault,
            &remote.binding,
            &historical,
            "server",
            "Historical copy.md",
        )
        .unwrap();
    let recovered = vault.read_note("Historical copy.md").unwrap();
    assert_eq!(vault.read_note("A.md").unwrap().content, current.content);
    store
        .save_note(&vault, "A.md", &recovered.content, &current.revision)
        .unwrap();
    let queued = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    let Message::Operation(request) = decode_json(&queued.body).unwrap().message else {
        panic!("operation")
    };
    assert!(
        matches!(&request.changes[0],Change::Update{expected_revision,..} if expected_revision.as_str()=="3")
    );
    store.claim(&remote.binding).unwrap().unwrap();
    store
        .receipt(&remote.binding, &remote.operation(&queued.body).unwrap())
        .unwrap();
    let base = store.note_base(&remote.binding, "A.md").unwrap();
    let FileState::Live {
        file_id, revision, ..
    } = base.file
    else {
        panic!("live fixture")
    };
    assert_eq!(revision.as_str(), "4");
    assert_eq!(
        remote.revision(&file_id, &scalar("4")).unwrap(),
        b"Historical revision two"
    );
    assert_eq!(
        remote.revision(&file_id, &scalar("3")).unwrap(),
        b"Current revision three"
    );
    assert_eq!(
        remote.revision(&file_id, &scalar("2")).unwrap(),
        b"Historical revision two"
    );
    assert_eq!(
        store
            .note_versions(&remote.binding, &historical)
            .unwrap()
            .server_bytes
            .unwrap(),
        b"Historical revision two"
    );
}

#[test]
fn an_equal_unknown_receipt_cannot_skip_a_later_a_after_an_intervening_b() {
    let tmp = tempfile::tempdir().unwrap();
    let (vault, remote, mut store) = uploaded(tmp.path());
    let before = vault.read_note("A.md").unwrap().revision;
    let a = store
        .save_note(&vault, "A.md", "A", &before)
        .unwrap()
        .revision;
    let first = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
    store.claim(&remote.binding).unwrap().unwrap();
    store.unknown(&remote.binding, &first.operation_id).unwrap();
    remote_edit(&remote, &store, "A.md", b"A");
    receive(&vault, &remote, &mut store);
    let b = store.save_note(&vault, "A.md", "B", &a).unwrap().revision;
    store.save_note(&vault, "A.md", "A", &b).unwrap();
    let retry = store.claim(&remote.binding).unwrap().unwrap();
    assert_eq!(retry, first);
    store
        .receipt(&remote.binding, &remote.operation(&retry.body).unwrap())
        .unwrap();
    for expected in [b"B".as_slice(), b"A".as_slice()] {
        let next = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
        assert_ne!(next.operation_id, first.operation_id);
        store
            .claim_exact(&remote.binding, &next.operation_id)
            .unwrap()
            .unwrap();
        store
            .receipt(&remote.binding, &remote.operation(&next.body).unwrap())
            .unwrap();
        let base = store.note_base(&remote.binding, "A.md").unwrap();
        let FileState::Live {
            file_id, revision, ..
        } = base.file
        else {
            panic!("live fixture")
        };
        assert_eq!(remote.revision(&file_id, &revision).unwrap(), expected);
    }
    assert!(store.enqueue_next_save(&remote.binding).unwrap().is_none());
    assert_eq!(vault.read_note("A.md").unwrap().content, "A");
}

#[test]
fn concurrent_equal_bytes_converge_without_rewriting_a_rejected_receipt_as_committed() {
    for receive_first in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let (vault, remote, mut store) = uploaded(tmp.path());
        let before = vault.read_note("A.md").unwrap().revision;
        store
            .save_note(&vault, "A.md", "Equal concurrent bytes\r\n", &before)
            .unwrap();
        let queued = store.enqueue_next_save(&remote.binding).unwrap().unwrap();
        let sent = store.claim(&remote.binding).unwrap().unwrap();
        remote_edit(&remote, &store, "A.md", b"Equal concurrent bytes\r\n");
        if receive_first {
            receive(&vault, &remote, &mut store);
        }
        let receipt = remote.operation(&sent.body).unwrap();
        assert!(matches!(
            receipt.outcome,
            OperationOutcome::Rejected {
                error: ProtocolError::Conflict { .. }
            }
        ));
        store.receipt(&remote.binding, &receipt).unwrap();
        if !receive_first {
            receive(&vault, &remote, &mut store);
        }
        assert!(store
            .note_conflicts(&remote.binding, "A.md")
            .unwrap()
            .is_empty());
        assert!(store.enqueue_next_save(&remote.binding).unwrap().is_none());
        assert_eq!(store.pending(&remote.binding).unwrap(), 0);
        let db = rusqlite::Connection::open(tmp.path().join("exchange.db")).unwrap();
        let (state, body, saved): (String, String, String) = db
            .query_row(
                "SELECT state,body,receipt FROM queue WHERE operation_id=?1",
                [queued.operation_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, "conflict");
        assert_eq!(body, queued.body);
        assert_eq!(
            decode_json(&saved).unwrap().message,
            Message::OperationResult(receipt)
        );
        let base = store.note_base(&remote.binding, "A.md").unwrap();
        assert!(matches!(base.file, FileState::Live {revision,..} if revision.as_str()=="2"));
    }
}
