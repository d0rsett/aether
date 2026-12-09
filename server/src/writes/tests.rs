use super::*;
mod backup;
mod contract;
mod directories;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{path::Path, sync::Arc};

type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;
const TOKEN: &str = "0000000000000000000000000000000000000000000000000000000000000042";
const DEVICE: &str = "dev_00000000000000000000000000000001";
const VAULT: &str = "vlt_00000000000000000000000000000001";
const EPOCH: &str = "epc_00000000000000000000000000000001";
fn file(n: u32) -> FileId {
    FileId::try_from(format!("fil_{n:032x}")).expect("fixture")
}
fn vault() -> VaultId {
    VaultId::try_from(VAULT.to_owned()).expect("fixture")
}
fn rev(n: u32) -> Revision {
    Revision::try_from(n.to_string()).expect("fixture")
}
fn content(bytes: &[u8]) -> Content {
    Content::Inline {
        base64: STANDARD.encode(bytes),
        sha256: Sha256::try_from(revision(bytes)).expect("fixture"),
        byte_length: bytes.len() as u32,
    }
}
fn create(n: u32, path: &str, bytes: &[u8]) -> Change {
    Change::Create {
        file_id: file(n),
        path: RelativePath::try_from(path.to_owned()).expect("fixture"),
        content: content(bytes),
    }
}
fn update(n: u32, base: u32, bytes: &[u8]) -> Change {
    Change::Update {
        file_id: file(n),
        expected_revision: rev(base),
        content: content(bytes),
    }
}
fn operation(n: u32, changes: Vec<Change>) -> Operation {
    Operation {
        directories: Vec::new(),
        vault_id: vault(),
        device_id: DeviceId::try_from(DEVICE.to_owned()).expect("fixture"),
        epoch: Epoch::try_from(EPOCH.to_owned()).expect("fixture"),
        operation_id: OperationId::try_from(format!("op_{n:032x}")).expect("fixture"),
        group_id: GroupId::try_from(format!("grp_{n:032x}")).expect("fixture"),
        changes,
    }
}
fn setup(path: &Path) -> Result<(Store, Actor)> {
    let store = Store::open(path)?;
    let owner = store.initialize_owner("fixture", "synthetic-owner-password")?;
    store.connection()?.execute(
        "INSERT INTO devices VALUES (?1,?2,'Fixture',?3,0,NULL)",
        params![DEVICE, owner, revision(TOKEN.as_bytes())],
    )?;
    store.connection()?.execute(
        "INSERT INTO vaults VALUES (?1,?2,'Fixture',?3,0)",
        params![VAULT, owner, EPOCH],
    )?;
    aether_core::vault::Vault::open(&store.layout.files)?.create_directory_durable(VAULT)?;
    let actor = store.device_actor(TOKEN)?;
    Ok((store, actor))
}
fn committed(result: &OperationResult) -> &CommittedGroup {
    let OperationOutcome::Committed { group } = &result.outcome else {
        panic!("expected commit: {result:?}");
    };
    group
}
fn rejected(result: &OperationResult) -> &ProtocolError {
    let OperationOutcome::Rejected { error } = &result.outcome else {
        panic!("expected rejection: {result:?}");
    };
    error
}
fn events(store: &Store, actor: &Actor) -> Result<JournalPage> {
    store.journal(
        actor,
        &JournalRequest {
            vault_id: vault(),
            after: Cursor {
                epoch: scalar(EPOCH)?,
                sequence: scalar("0")?,
            },
            limit: 100,
            through: None,
        },
    )
}

#[test]
fn bytes_history_conflicts_and_retries_keep_one_event_and_stable_identity() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let bytes = b"\xef\xbb\xbf# Note\r\n\0\xff";
    let op = operation(1, vec![create(1, "Notes/Привет.md", bytes)]);
    let first = store.apply(&actor, op.clone())?;
    assert_eq!(committed(&first).cursor.sequence.as_str(), "1");
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, bytes);
    assert_eq!(store.apply(&actor, op.clone())?, first);
    let mut reused = op;
    reused.changes = vec![create(1, "Other.md", b"different")];
    assert!(matches!(
        store.apply(&actor, reused),
        Err(Error::Protocol(ProtocolError::OperationIdReused {}))
    ));
    let save = operation(2, vec![update(1, 1, b"new\r\n")]);
    store.apply(&actor, save.clone())?;
    let stale = operation(3, vec![update(1, 1, b"stale")]);
    let result = store.apply(&actor, stale.clone())?;
    assert!(
        matches!(rejected(&result),ProtocolError::Conflict { current_revision: Some(r),.. } if r==&rev(2))
    );
    store.apply(&actor, operation(4, vec![update(1, 2, b"third")]))?;
    assert_eq!(store.apply(&actor, stale)?, result);
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(1))?,
        bytes
    );
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(2))?,
        b"new\r\n"
    );
    assert_eq!(events(&store, &actor)?.groups.len(), 3);
    assert!(!store.check_integrity(false)?.blocked);
    drop(store);
    let reopened = Store::open(temp.path())?;
    assert_eq!(
        reopened.apply(&actor, save)?.outcome,
        OperationOutcome::Committed {
            group: events(&reopened, &actor)?.groups[1].clone()
        }
    );
    Ok(())
}

#[test]
fn a_group_renames_and_deletes_recoverably_without_reusing_tombstones() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let result = store.apply(&actor, crash_operation())?;
    assert_eq!(committed(&result).files.len(), 4);
    assert_group(&store, &actor)?;
    let reuse = store.apply(&actor, operation(3, vec![create(3, "D.md", b"resurrect")]))?;
    assert!(matches!(rejected(&reuse), ProtocolError::Conflict { .. }));
    let new_identity = store.apply(
        &actor,
        operation(4, vec![create(5, "D.md", b"new identity")]),
    )?;
    assert_eq!(committed(&new_identity).files[0].file_id(), &file(5));
    Ok(())
}

#[test]
fn validation_and_access_fail_before_publication() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let mut wrong_hash = operation(1, vec![create(1, "A.md", b"bytes")]);
    if let Change::Create {
        content: Content::Inline { sha256, .. },
        ..
    } = &mut wrong_hash.changes[0]
    {
        *sha256 = scalar(revision(b"other"))?;
    }
    assert!(matches!(
        rejected(&store.apply(&actor, wrong_hash)?),
        ProtocolError::InvalidRequest {}
    ));
    assert!(store
        .apply_json(
            &actor,
            r#"{"protocolVersion":2,"message":{"type":"operation","unknown":true}}"#
        )
        .is_err());
    let encoded = encode_json(&Envelope {
        protocol_version: 2,
        message: Message::Operation(operation(2, vec![create(2, "A.md", b"good")])),
    })?;
    assert!(store
        .apply_json(&actor, &encoded.replace("A.md", "../escape.md"))
        .is_err());
    assert!(store
        .apply_json(&actor, &" ".repeat(MAX_JSON_BYTES + 1))
        .is_err());
    let mut bad = operation(3, vec![create(3, "A.md", b"good")]);
    bad.epoch = scalar("epc_00000000000000000000000000000002")?;
    assert!(matches!(
        store.apply(&actor, bad),
        Err(Error::Protocol(ProtocolError::EpochMismatch { .. }))
    ));
    let mut other_vault = operation(4, vec![create(4, "A.md", b"good")]);
    other_vault.vault_id = scalar("vlt_00000000000000000000000000000002")?;
    assert!(matches!(
        store.apply(&actor, other_vault),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    let mut other_device = operation(5, vec![create(5, "A.md", b"good")]);
    other_device.device_id = scalar("dev_00000000000000000000000000000002")?;
    assert!(matches!(
        store.apply(&actor, other_device),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    assert!(store.device_actor(&"f".repeat(64)).is_err());
    let valid = operation(6, vec![create(6, "A.md", b"good")]);
    store.apply(&actor, valid.clone())?;
    store
        .connection()?
        .execute("UPDATE devices SET revoked_at=1", [])?;
    assert!(store.device_actor(TOKEN).is_err());
    assert!(matches!(
        store.apply(&actor, valid),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    assert!(store.read_file(&actor, &vault(), &file(6)).is_err());
    assert!(store
        .read_revision(&actor, &vault(), &file(6), &rev(1))
        .is_err());
    assert!(events(&store, &actor).is_err());
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("A.md"))?,
        b"good"
    );
    Ok(())
}

#[test]
fn portable_collisions_and_invalid_groups_do_not_publish_any_files() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    for (index, changes) in [
        vec![create(1, "A.md", b"a"), create(2, "a.md", b"b")],
        vec![create(1, "A.md", b"a"), create(2, "A.md/B.md", b"b")],
    ]
    .into_iter()
    .enumerate()
    {
        assert!(matches!(
            store
                .apply(&actor, operation(index as u32 + 1, changes))?
                .outcome,
            OperationOutcome::Rejected { .. }
        ));
        assert!(events(&store, &actor)?.groups.is_empty());
        assert!(store.vault(&vault())?.inventory()?.is_empty());
    }
    assert!(store.apply(&actor, operation(3, vec![])).is_err());
    assert!(store
        .apply(
            &actor,
            operation(3, vec![create(1, "A.md", b"a"), create(1, "B.md", b"b")])
        )
        .is_err());
    Ok(())
}

#[test]
fn concurrent_rename_delete_edit_commit_only_one_base_and_retry_exact_receipts() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, operation(1, vec![create(1, "A.md", b"before")]))?;
    let store = Arc::new(store);
    let start = Arc::new(std::sync::Barrier::new(4));
    let changes = [
        Change::Rename {
            file_id: file(1),
            expected_revision: rev(1),
            path: scalar("Renamed.md")?,
            content: None,
        },
        Change::Delete {
            file_id: file(1),
            expected_revision: rev(1),
        },
        update(1, 1, b"edited"),
    ];
    let handles: Vec<_> = changes
        .into_iter()
        .enumerate()
        .map(|(i, change)| {
            let store = store.clone();
            let actor = actor.clone();
            let start = start.clone();
            std::thread::spawn(move || {
                let op = operation(i as u32 + 2, vec![change]);
                start.wait();
                let result = store
                    .apply(&actor, op.clone())
                    .expect("concurrent operation");
                assert_eq!(store.apply(&actor, op).expect("retry"), result);
                result
            })
        })
        .collect();
    start.wait();
    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("owned thread"))
        .collect();
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r.outcome, OperationOutcome::Committed { .. }))
            .count(),
        1
    );
    assert_eq!(events(&store, &actor)?.groups.len(), 2);
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn oversized_initial_blob_never_creates_staging_or_visible_files() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let bytes = vec![0; MAX_FILE_BYTES as usize + 1];
    let result = store.initial_blob(
        &actor,
        &vault(),
        &scalar("upl_00000000000000000000000000000001")?,
        &scalar(revision(&bytes))?,
        &bytes,
    );
    assert!(matches!(
        result,
        Err(Error::Protocol(ProtocolError::InvalidRequest {}))
    ));
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM initial_blobs", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    assert!(std::fs::read_dir(store.layout.files.join(VAULT))?
        .next()
        .is_none());
    Ok(())
}

#[test]
fn concurrent_base_revisions_serialize_and_identical_requests_converge() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, operation(1, vec![create(1, "A.md", b"before")]))?;
    let store = Arc::new(store);
    let start = Arc::new(std::sync::Barrier::new(3));
    let handles: Vec<_> = (2..4)
        .map(|n| {
            let store = store.clone();
            let actor = actor.clone();
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                store.apply(
                    &actor,
                    operation(n, vec![update(1, 1, format!("value-{n}").as_bytes())]),
                )
            })
        })
        .collect();
    start.wait();
    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("thread").expect("operation"))
        .collect();
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r.outcome, OperationOutcome::Committed { .. }))
            .count(),
        1
    );
    assert_eq!(events(&store, &actor)?.groups.len(), 2);
    let op = operation(4, vec![update(1, 2, b"identical")]);
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let store = store.clone();
            let actor = actor.clone();
            let op = op.clone();
            std::thread::spawn(move || store.apply(&actor, op))
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|h| h.join().expect("thread").expect("operation"))
        .collect();
    assert!(results.iter().all(|r| r == &results[0]));
    assert_eq!(events(&store, &actor)?.groups.len(), 3);
    Ok(())
}

#[test]
fn metadata_failure_rolls_back_every_row_and_recovers_the_files_on_retry() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    store.connection()?.execute_batch("CREATE TRIGGER fail_event BEFORE INSERT ON journal_events WHEN NEW.sequence=2 BEGIN SELECT RAISE(ABORT,'synthetic metadata failure'); END;")?;
    assert!(matches!(
        store.apply(&actor, crash_operation()),
        Err(Error::Database(_))
    ));
    {
        let db = store.connection()?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM journal_events", [], |r| r
                .get::<_, i64>(0))?,
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM file_revisions", [], |r| r
                .get::<_, i64>(0))?,
            3
        );
        assert_eq!(
            db.query_row("SELECT journal_sequence FROM vaults", [], |r| r
                .get::<_, i64>(0))?,
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT state FROM operation_receipts WHERE operation_id=?1",
                [crash_operation().operation_id.as_str()],
                |r| r.get::<_, String>(0)
            )?,
            "prepared"
        );
        db.execute_batch("DROP TRIGGER fail_event")?;
    }
    assert!(matches!(
        store.check_integrity(false),
        Err(Error::RecoveryRequired)
    ));
    assert_eq!(
        committed(&store.apply(&actor, crash_operation())?)
            .cursor
            .sequence
            .as_str(),
        "2"
    );
    assert_group(&store, &actor)?;
    assert_eq!(events(&store, &actor)?.groups.len(), 2);
    Ok(())
}

#[test]
fn a_failed_intent_transaction_leaves_files_and_operation_identity_untouched() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    store.connection()?.execute_batch("CREATE TRIGGER fail_prepare BEFORE INSERT ON write_objects BEGIN SELECT RAISE(ABORT,'synthetic prepare failure'); END;")?;
    assert!(matches!(
        store.apply(&actor, crash_operation()),
        Err(Error::Database(_))
    ));
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"old-a\r\n"
    );
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM operation_receipts", [], |r| r
                .get::<_, i64>(0))?,
        1
    );
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM write_intent", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    store
        .connection()?
        .execute_batch("DROP TRIGGER fail_prepare")?;
    store.apply(&actor, crash_operation())?;
    assert_group(&store, &actor)?;
    Ok(())
}

#[cfg(windows)]
#[test]
fn a_windows_sharing_denial_retains_the_intent_until_the_lock_is_released() -> TestResult {
    use std::os::windows::fs::OpenOptionsExt;
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let mut locked = None;
    let result = store.apply_with_hook(&actor, crash_operation(), &mut |point| {
        if point == Boundary::Staged {
            locked = Some(
                std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(store.layout.files.join(VAULT).join("A.md"))?,
            );
        }
        Ok(())
    });
    assert!(matches!(result, Err(Error::Core(_))));
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM journal_events", [], |r| r
                .get::<_, i64>(0))?,
        1
    );
    drop(locked);
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("A.md"))?,
        b"old-a\r\n"
    );
    drop(store);
    let store = Store::open(temp.path())?;
    assert_group(&store, &actor)?;
    Ok(())
}

#[test]
fn interrupted_io_keeps_recovery_bytes_and_does_not_publish_a_result() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let failure = store.apply_with_hook(&actor, crash_operation(), &mut |point| {
        if point == Boundary::Removed(0) {
            return Err(std::io::Error::from(std::io::ErrorKind::StorageFull).into());
        }
        Ok(())
    });
    assert!(matches!(failure,Err(Error::Io(e)) if e.kind()==std::io::ErrorKind::StorageFull));
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM journal_events", [], |r| r
                .get::<_, i64>(0))?,
        1
    );
    assert!(matches!(
        store.check_integrity(false),
        Err(Error::RecoveryRequired)
    ));
    drop(store);
    let store = Store::open(temp.path())?;
    assert_group(&store, &actor)?;
    assert_eq!(events(&store, &actor)?.groups.len(), 2);
    Ok(())
}

#[test]
fn a_partial_stage_is_rebuilt_and_an_unknown_current_edit_is_preserved() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    assert!(store
        .apply_with_hook(&actor, crash_operation(), &mut |point| {
            if point == Boundary::Staged {
                return Err(Error::RecoveryRequired);
            }
            Ok(())
        })
        .is_err());
    std::fs::write(store.layout.metadata.join("staging/f-0"), b"partial")?;
    std::fs::write(
        store.layout.files.join(VAULT).join("A.md"),
        b"unknown-external-edit",
    )?;
    let layout = store.layout.clone();
    drop(store);
    assert!(matches!(
        Store::open(temp.path()),
        Err(Error::IntegrityBlocked)
    ));
    assert_eq!(
        std::fs::read(layout.files.join(VAULT).join("A.md"))?,
        b"unknown-external-edit"
    );
    let db = Connection::open(layout.metadata.join("server.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM journal_events", [], |r| r
            .get::<_, i64>(0))?,
        1
    );
    drop(db);
    std::fs::write(layout.files.join(VAULT).join("A.md"), b"old-a\r\n")?;
    let store = Store::open(temp.path())?;
    assert_group(&store, &actor)?;
    Ok(())
}

#[test]
fn readers_and_auditors_wait_for_the_whole_group() -> TestResult {
    use std::{sync::mpsc, time::Duration};
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let store = Arc::new(store);
    let (paused_tx, paused_rx) = mpsc::channel();
    let (resume_tx, resume_rx) = mpsc::channel();
    let writer_store = store.clone();
    let writer_actor = actor.clone();
    let writer = std::thread::spawn(move || {
        writer_store.apply_with_hook(&writer_actor, crash_operation(), &mut |point| {
            if point == Boundary::Removed(0) {
                paused_tx.send(()).map_err(|_| Error::Task)?;
                resume_rx.recv().map_err(|_| Error::Task)?;
            }
            Ok(())
        })
    });
    paused_rx.recv_timeout(Duration::from_secs(5))?;
    assert!(store.gate.try_lock().is_err());
    let (completed_tx, completed_rx) = mpsc::channel();
    let reader_store = store.clone();
    let reader_actor = actor.clone();
    let reader = std::thread::spawn(move || {
        let result = reader_store.read_file(&reader_actor, &vault(), &file(1));
        completed_tx.send(()).expect("reader completion");
        result
    });
    let audit_store = store.clone();
    let auditor = std::thread::spawn(move || audit_store.check_integrity(false));
    let premature = completed_rx
        .recv_timeout(Duration::from_millis(100))
        .is_ok();
    resume_tx.send(())?;
    writer.join().expect("writer")?;
    assert_eq!(reader.join().expect("reader")?.bytes, b"new-a\r\n");
    assert!(!auditor.join().expect("auditor")?.blocked);
    assert!(!premature, "reader returned during an incomplete group");
    Ok(())
}

#[test]
fn expired_receipts_are_never_reexecuted_and_journal_fences_are_stable() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let first = operation(1, vec![create(1, "A.md", b"first")]);
    store.apply(&actor, first.clone())?;
    store.apply(&actor, operation(2, vec![update(1, 1, b"second")]))?;
    let request = JournalRequest {
        vault_id: vault(),
        after: Cursor {
            epoch: scalar(EPOCH)?,
            sequence: scalar("0")?,
        },
        through: None,
        limit: 1,
    };
    let page = store.journal(&actor, &request)?;
    assert!(page.has_more);
    assert_eq!(page.groups.len(), 1);
    store.apply(&actor, operation(3, vec![update(1, 2, b"third")]))?;
    let fenced = store.journal(
        &actor,
        &JournalRequest {
            after: page.next.clone(),
            through: Some(page.through),
            ..request
        },
    )?;
    assert!(!fenced.has_more);
    assert_eq!(fenced.next.sequence.as_str(), "2");
    store.connection()?.execute(
        "UPDATE operation_receipts SET result_expires_at=0 WHERE operation_id=?1",
        [first.operation_id.as_str()],
    )?;
    assert!(matches!(
        store.apply(&actor, first),
        Err(Error::Protocol(ProtocolError::OperationResultExpired {}))
    ));
    assert_eq!(events(&store, &actor)?.groups.len(), 3);
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, b"third");
    Ok(())
}

#[test]
fn retries_check_epoch_before_receipts_and_replay_outcomes_in_quarantine() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let op = operation(1, vec![create(1, "A.md", b"initial")]);
    let result = store.apply(&actor, op.clone())?;
    std::fs::write(store.layout.files.join(VAULT).join("A.md"), b"external")?;
    assert!(store.check_integrity(false)?.blocked);
    assert_eq!(store.apply(&actor, op.clone())?, result);
    assert!(matches!(
        store.apply(&actor, operation(2, vec![update(1, 1, b"new")])),
        Err(Error::IntegrityBlocked)
    ));
    store.connection()?.execute(
        "UPDATE vaults SET epoch='epc_00000000000000000000000000000002'",
        [],
    )?;
    assert!(matches!(
        store.apply(&actor, op),
        Err(Error::Protocol(ProtocolError::EpochMismatch { .. }))
    ));
    Ok(())
}

#[test]
fn rejected_groups_stay_bound_and_upload_unavailability_is_retryable() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let rejected_op = operation(2, vec![create(1, "Other.md", b"used-id")]);
    assert!(matches!(
        store.apply(&actor, rejected_op.clone())?.outcome,
        OperationOutcome::Rejected { .. }
    ));
    let mut group_reuse = operation(3, vec![create(4, "Other.md", b"free-id")]);
    group_reuse.group_id = rejected_op.group_id;
    assert!(matches!(
        rejected(&store.apply(&actor, group_reuse)?),
        ProtocolError::InvalidRequest {}
    ));
    let mut upload = operation(4, vec![create(5, "Upload.bin", b"ready-later")]);
    if let Change::Create { content, .. } = &mut upload.changes[0] {
        *content = Content::Upload {
            upload_id: scalar("upl_00000000000000000000000000000001")?,
            sha256: scalar(revision(b"ready-later"))?,
            byte_length: 11,
        };
    }
    assert!(matches!(
        store.apply(&actor, upload.clone()),
        Err(Error::Protocol(ProtocolError::UploadNotReady { .. }))
    ));
    assert_eq!(
        store.connection()?.query_row(
            "SELECT count(*) FROM operation_receipts WHERE operation_id=?1",
            [upload.operation_id.as_str()],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    assert!(matches!(
        store.apply(&actor, upload),
        Err(Error::Protocol(ProtocolError::UploadNotReady { .. }))
    ));
    Ok(())
}

#[test]
fn occupied_destinations_are_rejected_including_delete_create_and_swaps() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let rename = |n, path| Change::Rename {
        file_id: file(n),
        expected_revision: rev(1),
        path: scalar(path).expect("fixture"),
        content: None,
    };
    let swaps = operation(2, vec![rename(1, "B.md"), rename(2, "A.md")]);
    assert!(
        matches!(rejected(&store.apply(&actor,swaps)?),ProtocolError::Conflict { file_id,current_revision:Some(r) } if file_id==&file(1) && r==&rev(1))
    );
    let replacement = operation(
        3,
        vec![
            Change::Delete {
                file_id: file(1),
                expected_revision: rev(1),
            },
            create(4, "A.md", b"replacement"),
        ],
    );
    assert!(
        matches!(rejected(&store.apply(&actor,replacement)?),ProtocolError::Conflict { file_id,current_revision:None } if file_id==&file(4))
    );
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"old-a\r\n"
    );
    assert_eq!(events(&store, &actor)?.groups.len(), 1);
    Ok(())
}

#[test]
fn recovery_refreshes_retention_from_commit_and_identical_bytes_advance_revision() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    assert!(store
        .apply_with_hook(
            &actor,
            crash_operation(),
            &mut |point| if point == Boundary::Prepared {
                Err(Error::RecoveryRequired)
            } else {
                Ok(())
            }
        )
        .is_err());
    store.connection()?.execute(
        "UPDATE operation_receipts SET result_expires_at=0 WHERE state='prepared'",
        [],
    )?;
    let time = now()?;
    drop(store);
    let store = Store::open(temp.path())?;
    store.apply(&actor, crash_operation())?;
    let expires: i64 = store.connection()?.query_row(
        "SELECT result_expires_at FROM operation_receipts WHERE operation_id=?1",
        [crash_operation().operation_id.as_str()],
        |r| r.get(0),
    )?;
    assert!(expires >= time + i64::from(MIN_OPERATION_RETENTION_SECONDS));
    let result = store.apply(&actor, operation(3, vec![update(1, 2, b"new-a\r\n")]))?;
    assert_eq!(state_revision(&committed(&result).files[0]), &rev(3));
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(2))?,
        b"new-a\r\n"
    );
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(3))?,
        b"new-a\r\n"
    );
    Ok(())
}

fn baseline() -> Operation {
    operation(
        1,
        vec![
            create(1, "A.md", b"old-a\r\n"),
            create(2, "B.md", b"old-b"),
            create(3, "D.md", b"deleted-content"),
        ],
    )
}
fn crash_operation() -> Operation {
    operation(
        2,
        vec![
            Change::Rename {
                file_id: file(1),
                expected_revision: rev(1),
                path: scalar("Renamed.md").expect("fixture"),
                content: Some(content(b"new-a\r\n")),
            },
            Change::Rename {
                file_id: file(2),
                expected_revision: rev(1),
                path: scalar("Moved.md").expect("fixture"),
                content: None,
            },
            create(4, "Nested/C.bin", b"\0\xff\xef\xbb\xbf\r\n"),
            Change::Delete {
                file_id: file(3),
                expected_revision: rev(1),
            },
        ],
    )
}
fn assert_group(store: &Store, actor: &Actor) -> TestResult {
    let a = store.read_file(actor, &vault(), &file(1))?;
    assert_eq!(state_path(&a.state), "Renamed.md");
    assert_eq!(a.bytes, b"new-a\r\n");
    assert_eq!(state_revision(&a.state), &rev(2));
    let b = store.read_file(actor, &vault(), &file(2))?;
    assert_eq!(state_path(&b.state), "Moved.md");
    assert_eq!(b.bytes, b"old-b");
    assert_eq!(
        store.read_file(actor, &vault(), &file(4))?.bytes,
        b"\0\xff\xef\xbb\xbf\r\n"
    );
    assert!(matches!(
        store.read_file(actor, &vault(), &file(3)),
        Err(Error::Protocol(ProtocolError::NotFound {}))
    ));
    assert_eq!(
        store.read_revision(actor, &vault(), &file(3), &rev(1))?,
        b"deleted-content"
    );
    assert_eq!(
        store.read_revision(actor, &vault(), &file(1), &rev(1))?,
        b"old-a\r\n"
    );
    assert!(!store.check_integrity(false)?.blocked);
    Ok(())
}

#[test]
fn crash_worker() -> TestResult {
    let Some(root) = std::env::var_os("AETHER_WRITE_TEST_ROOT") else {
        return Ok(());
    };
    let boundary = std::env::var("AETHER_WRITE_TEST_BOUNDARY")?;
    let store = Store::open(Path::new(&root))?;
    let actor = store.device_actor(TOKEN)?;
    store.apply_with_hook(&actor, crash_operation(), &mut |point| {
        if format!("{point:?}") == boundary {
            std::fs::write(
                Path::new(&root).parent().ok_or(Error::Task)?.join("paused"),
                b"ready",
            )?;
            loop {
                std::thread::park();
            }
        }
        Ok(())
    })?;
    Err("requested boundary not reached".into())
}

#[test]
fn process_kills_at_every_write_boundary_recover_exactly_once() -> TestResult {
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    for boundary in [
        "Prepared",
        "Staged",
        "History",
        "Removed(0)",
        "Removed(1)",
        "Removed(2)",
        "Published(0)",
        "Published(1)",
        "Published(2)",
        "Applied",
        "Committed",
        "Cleaned",
    ] {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("data");
        let (store, actor) = setup(&root)?;
        store.apply(&actor, baseline())?;
        drop(store);
        let mut command = Command::new(std::env::current_exe()?);
        command
            .args(["--exact", "writes::tests::crash_worker", "--nocapture"])
            .env("AETHER_WRITE_TEST_ROOT", &root)
            .env("AETHER_WRITE_TEST_BOUNDARY", boundary)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn()?;
        let deadline = Instant::now() + Duration::from_secs(20);
        while !temp.path().join("paused").exists() {
            if let Some(status) = child.try_wait()? {
                panic!("{boundary}: worker exited {status}");
            }
            if Instant::now() >= deadline {
                child.kill()?;
                child.wait()?;
                panic!("{boundary}: worker did not reach boundary");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        child.kill()?;
        child.wait()?;
        let store = Store::open(&root)?;
        assert_group(&store, &actor)?;
        let result = store.apply(&actor, crash_operation())?;
        assert_eq!(
            committed(&result).cursor.sequence.as_str(),
            "2",
            "{boundary}"
        );
        assert_eq!(events(&store, &actor)?.groups.len(), 2, "{boundary}");
        assert_eq!(
            store
                .connection()?
                .query_row("SELECT count(*) FROM write_intent", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            store
                .connection()?
                .query_row("SELECT count(*) FROM file_revisions", [], |r| r
                    .get::<_, i64>(0))?,
            7
        );
        assert_eq!(store.apply(&actor, crash_operation())?, result);
    }
    Ok(())
}
