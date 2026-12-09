use super::*;

#[test]
fn periodic_cleanup_keeps_active_snapshots_history_and_operation_identities() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let op = operation(1, vec![create(1, "Note.md", b"pinned")]);
    let receipt = store.apply(&actor, op.clone())?;
    let active = scalar("snp_00000000000000000000000000000001")?;
    let expired = scalar("snp_00000000000000000000000000000002")?;
    store.snapshot(&actor, &vault(), &active)?;
    store.snapshot(&actor, &vault(), &expired)?;
    store.connection()?.execute(
        "UPDATE initial_snapshots SET expires_at=0 WHERE id=?1",
        [expired.as_str()],
    )?;
    store.maintain_temporary_content()?;
    assert_eq!(
        store.snapshot_content(&actor, &active, &file(1))?,
        b"pinned"
    );
    let count: i64 = store.connection()?.query_row(
        "SELECT count(*) FROM initial_snapshot_files",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(count, 1);
    assert_eq!(store.apply(&actor, op)?, receipt);
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn retained_content_quota_preserves_receipts_and_rejects_new_publication() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (mut store, actor) = setup(temp.path())?;
    let original = operation(1, vec![create(1, "Note.md", b"abc")]);
    let receipt = store.apply(&actor, original.clone())?;
    committed(&receipt);
    let session = store.login("fixture", "synthetic-owner-password")?;
    let (owner, _) = store.session_actor(&session.token, None, false)?;
    let usage = store.operations_status(&owner)?;
    store.content_quota_bytes = usage.live_file_bytes + usage.history_bytes;
    {
        let db = store.connection()?;
        store.check_content_quota(&db, 0)?;
        assert!(matches!(
            store.check_content_quota(&db, 1),
            Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
        ));
    }
    store.content_quota_bytes = 0;
    assert_eq!(store.apply(&actor, original)?, receipt);
    let denied = store.apply(&actor, operation(2, vec![create(2, "Denied.md", b"new")]));
    assert!(matches!(
        denied,
        Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
    ));
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, b"abc");
    assert!(!store.layout.files.join(VAULT).join("Denied.md").exists());
    let upload = scalar("upl_00000000000000000000000000000001")?;
    assert!(matches!(
        store.initial_blob(
            &actor,
            &vault(),
            &upload,
            &scalar(revision(b"new"))?,
            b"new"
        ),
        Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
    ));
    let snapshot = scalar("snp_00000000000000000000000000000001")?;
    assert!(matches!(
        store.snapshot(&actor, &vault(), &snapshot),
        Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
    ));
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn operational_diagnostics_report_pending_age_and_retained_storage() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    committed(&store.apply(&actor, operation(1, vec![create(1, "Private.md", b"abc")]))?);
    let session = store.login("fixture", "synthetic-owner-password")?;
    let (owner, _) = store.session_actor(&session.token, None, false)?;
    assert!(matches!(
        store.operations_status(&actor),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    let before = store.operations_status(&owner)?;
    assert_eq!(before.live_file_bytes, 3);
    assert_eq!(before.pending_operations, 0);
    store.connection()?.execute(
        "UPDATE operation_receipts SET state='prepared',created_at=?1",
        [now()? - 120],
    )?;
    let after = store.operations_status(&owner)?;
    assert_eq!(after.pending_operations, 1);
    assert!(after.oldest_pending_seconds >= 120);
    assert!(after.metadata_disk_bytes > 0);
    Ok(())
}

#[test]
fn temporary_uploads_bound_empty_objects_and_only_reclaim_expired_staging() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    committed(&store.apply(
        &actor,
        operation(1, vec![create(1, "Note.md", b"original")]),
    )?);
    let hash: Sha256 = scalar(revision(b""))?;
    store.connection()?.execute(
        "WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<16384)
         INSERT INTO initial_blobs SELECT printf('upl_%032x',value),?1,?2,?3,0,X'',?4 FROM n",
        params![VAULT, actor.device, hash.as_str(), now()? + 1000],
    )?;
    // An identical retry is allowed even at the count limit.
    store.initial_blob(
        &actor,
        &vault(),
        &scalar("upl_00000000000000000000000000000001")?,
        &hash,
        b"",
    )?;
    let next = scalar("upl_00000000000000000000000000010000")?;
    assert!(matches!(
        store.initial_blob(&actor, &vault(), &next, &hash, b""),
        Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
    ));
    store.connection()?.execute(
        "UPDATE initial_blobs SET expires_at=0 WHERE id='upl_00000000000000000000000000000002'",
        [],
    )?;
    store.initial_blob(&actor, &vault(), &next, &hash, b"")?;
    let count: i64 =
        store
            .connection()?
            .query_row("SELECT count(*) FROM initial_blobs", [], |r| r.get(0))?;
    assert_eq!(count, 16384);
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"original"
    );
    Ok(())
}

#[test]
fn a_new_epoch_can_use_its_own_group_binding_without_a_commit_collision() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    store.apply(&actor, baseline())?;
    let epoch = "epc_00000000000000000000000000000002";
    store
        .connection()?
        .execute("UPDATE vaults SET epoch=?1,journal_sequence=0", [epoch])?;
    let mut op = operation(2, vec![update(1, 1, b"new epoch")]);
    op.epoch = scalar(epoch)?;
    op.group_id = baseline().group_id;
    let result = store.apply(&actor, op)?;
    assert_eq!(committed(&result).cursor.sequence.as_str(), "1");
    assert_eq!(committed(&result).cursor.epoch.as_str(), epoch);
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"new epoch"
    );
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM operation_groups", [], |r| r
                .get::<_, i64>(0))?,
        2
    );
    Ok(())
}

#[test]
fn migration_preserves_populated_v2_groups_events_and_receipts() -> TestResult {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL)",
    )?;
    for (index, sql) in [
        include_str!("../../../migrations/001_access.sql"),
        include_str!("../../../migrations/002_vaults.sql"),
    ]
    .into_iter()
    .enumerate()
    {
        db.execute_batch(sql)?;
        db.execute(
            "INSERT INTO schema_migrations VALUES (?1,?2)",
            params![index as i64 + 1, revision(sql.as_bytes())],
        )?;
    }
    db.pragma_update(None, "user_version", 2)?;
    db.execute("INSERT INTO owners VALUES (1,'own_00000000000000000000000000000001','fixture','not-a-login-hash',0)",[])?;
    db.execute("INSERT INTO devices VALUES (?1,'own_00000000000000000000000000000001','Fixture',?2,0,NULL)",params![DEVICE,revision(TOKEN.as_bytes())])?;
    db.execute(
        "INSERT INTO vaults VALUES (?1,'own_00000000000000000000000000000001','Fixture',?2,1)",
        params![VAULT, EPOCH],
    )?;
    let op = operation(1, vec![create(1, "A.md", b"bytes")]);
    db.execute("INSERT INTO operation_receipts VALUES (?1,?2,?3,'digest','committed','saved-result',0,9999999999)",params![VAULT,DEVICE,op.operation_id.as_str()])?;
    db.execute(
        "INSERT INTO operation_groups VALUES (?1,?2,?3,?4,?5,1)",
        params![
            VAULT,
            op.group_id.as_str(),
            DEVICE,
            op.operation_id.as_str(),
            EPOCH
        ],
    )?;
    db.execute(
        "INSERT INTO journal_events VALUES (?1,?2,1,?3,'saved-event',0)",
        params![VAULT, EPOCH, op.group_id.as_str()],
    )?;
    crate::migrations::migrate(&mut db)?;
    crate::migrations::migrate(&mut db)?;
    assert_eq!(
        db.query_row("SELECT event_json FROM journal_events", [], |r| r
            .get::<_, String>(0))?,
        "saved-event"
    );
    assert_eq!(
        db.query_row("SELECT result_json FROM operation_receipts", [], |r| r
            .get::<_, String>(
            0
        ))?,
        "saved-result"
    );
    assert_eq!(
        db.query_row("SELECT group_id FROM operation_bindings", [], |r| r
            .get::<_, String>(0))?,
        op.group_id.as_str()
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))?,
        0
    );
    Ok(())
}

#[test]
fn journal_pages_stop_before_the_wire_byte_limit_without_splitting_groups() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let mut db = store.connection()?;
    let tx = db.transaction()?;
    // Historical event fixtures isolate pagination from current-file mutation.
    for n in 1..=24 {
        let op = operation(n, vec![create(1, "A.md", b"")]);
        let files = (1..=128)
            .map(|id| {
                Ok(FileState::Live {
                    file_id: file(id),
                    path: scalar(format!(
                        "{}/{}/{}/{}/Note-{id}.md",
                        "a".repeat(200),
                        "b".repeat(200),
                        "c".repeat(200),
                        "d".repeat(200)
                    ))?,
                    revision: rev(n),
                    sha256: scalar(revision(b""))?,
                    byte_length: 0,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let group = CommittedGroup {
            directories: Vec::new(),
            group_id: op.group_id.clone(),
            device_id: op.device_id.clone(),
            operation_id: op.operation_id.clone(),
            cursor: Cursor {
                epoch: op.epoch.clone(),
                sequence: scalar(n.to_string())?,
            },
            files,
        };
        let result = OperationResult {
            vault_id: op.vault_id.clone(),
            device_id: op.device_id.clone(),
            operation_id: op.operation_id.clone(),
            outcome: OperationOutcome::Committed {
                group: group.clone(),
            },
        };
        insert_receipt(&tx, &op, "fixture-digest", "committed", Some(&result))?;
        tx.execute(
            "INSERT INTO operation_groups VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                VAULT,
                op.group_id.as_str(),
                DEVICE,
                op.operation_id.as_str(),
                EPOCH,
                n
            ],
        )?;
        tx.execute(
            "INSERT INTO journal_events VALUES (?1,?2,?3,?4,?5,0)",
            params![
                VAULT,
                EPOCH,
                n,
                op.group_id.as_str(),
                serde_json::to_string(&group)?
            ],
        )?;
    }
    tx.execute("UPDATE vaults SET journal_sequence=24", [])?;
    tx.commit()?;
    drop(db);
    let page = events(&store, &actor)?;
    assert!(page.has_more);
    assert!(page.groups.len() < 24);
    assert!(page.groups.iter().all(|g| g.files.len() == 128));
    assert!(
        encode_json(&Envelope {
            protocol_version: 2,
            message: Message::JournalPage(page.clone())
        })?
        .len()
            <= MAX_JSON_BYTES
    );
    let tail = store.journal(
        &actor,
        &JournalRequest {
            vault_id: vault(),
            after: page.next,
            through: Some(page.through),
            limit: 512,
        },
    )?;
    assert!(!tail.has_more);
    assert_eq!(page.groups.len() + tail.groups.len(), 24);
    Ok(())
}
