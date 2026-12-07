use super::support::*;
use crate::storage::Store;
use aether_protocol::*;
use rusqlite::params;

fn scalar<T: TryFrom<String>>(input: impl Into<String>) -> TestResult<T> {
    T::try_from(input.into()).map_err(|_| "invalid test scalar".into())
}
#[test]
fn snapshot_pins_bytes_across_edits_and_deletes_and_expires_explicitly() -> TestResult {
    let fixture = Fixture::new()?;
    let store = Store::open(&fixture.root)?;
    let actor = store.device_actor(&fixture.token)?;
    store.apply_json(&actor, &fixture.baseline())?;
    let vault = scalar(VAULT)?;
    let snapshot = store.snapshot(
        &actor,
        &vault,
        &scalar("snp_11111111111111111111111111111111")?,
    )?;
    let page = store.snapshot_page(&actor, &snapshot.id, 0)?;
    page.validate()?;
    assert_eq!(page.snapshot, snapshot);
    assert_eq!(page.files.len(), 3);
    let file = scalar(file(1))?;
    store.apply_json(&actor, &fixture.op(2, vec![update(1, 1, AFTER)]))?;
    store.apply_json(
        &actor,
        &fixture.op(
            3,
            vec![serde_json::json!({"kind":"delete","fileId":file,"expectedRevision":"2"})],
        ),
    )?;
    assert_eq!(store.snapshot_content(&actor, &snapshot.id, &file)?, BEFORE);
    assert_eq!(
        store.snapshot(&actor, &snapshot.vault_id, &snapshot.id)?,
        snapshot
    );
    let journal = store.journal(
        &actor,
        &JournalRequest {
            vault_id: vault,
            after: snapshot.cursor.clone(),
            through: None,
            limit: 10,
        },
    )?;
    assert_eq!(journal.groups.len(), 2);
    assert!(matches!(
        journal.groups[1].files[0],
        FileState::Deleted { .. }
    ));
    store.connection()?.execute(
        "UPDATE initial_snapshots SET expires_at=0 WHERE id=?1",
        [snapshot.id.as_str()],
    )?;
    assert!(matches!(
        store.snapshot_content(&actor, &snapshot.id, &file),
        Err(crate::Error::SnapshotExpired)
    ));
    Ok(())
}
#[test]
fn initial_creation_is_retryable_and_binary_objects_are_bound_and_validated() -> TestResult {
    let fixture = Fixture::new()?;
    let store = Store::open(&fixture.root)?;
    let actor = store.device_actor(&fixture.token)?;
    let vault: VaultId = scalar("vlt_11111111111111111111111111111111")?;
    let first = store.create_initial_vault(&actor, &vault, "New vault")?;
    assert_eq!(
        store
            .create_initial_vault(&actor, &vault, "New vault")?
            .epoch,
        first.epoch
    );
    assert!(store
        .create_initial_vault(&actor, &scalar(VAULT)?, "Cannot reuse registered vault")
        .is_err());
    assert!(store
        .create_initial_vault(&actor, &vault, "Another name")
        .is_err());
    let bytes = vec![42; MAX_INLINE_BYTES as usize + 17];
    let hash: Sha256 = scalar(aether_core::files::revision(&bytes))?;
    let upload: UploadId = scalar("upl_11111111111111111111111111111111")?;
    assert!(store
        .initial_blob(&actor, &vault, &upload, &hash, b"wrong")
        .is_err());
    store.initial_blob(&actor, &vault, &upload, &hash, &bytes)?;
    store.initial_blob(&actor, &vault, &upload, &hash, &bytes)?;
    let operation=serde_json::json!({"protocolVersion":2,"message":{"type":"operation","vaultId":vault,"deviceId":fixture.device,"operationId":"op_11111111111111111111111111111111","groupId":"grp_11111111111111111111111111111111","epoch":first.epoch,"changes":[{"kind":"create","fileId":"fil_11111111111111111111111111111111","path":"Assets/payload.bin","content":{"kind":"upload","uploadId":upload,"sha256":hash,"byteLength":bytes.len()}}]}}).to_string();
    let result = store.apply_json(&actor, &operation)?;
    assert!(matches!(result.outcome, OperationOutcome::Committed { .. }));
    assert_eq!(
        store
            .read_file(
                &actor,
                &vault,
                &scalar("fil_11111111111111111111111111111111")?
            )?
            .bytes,
        bytes
    );
    assert!(store.check_integrity(false)?.consistent);
    // Missing expiration is not silently treated as a successful empty file.
    store.connection()?.execute(
        "UPDATE initial_blobs SET expires_at=0 WHERE id=?1",
        [upload.as_str()],
    )?;
    let another = operation
        .replace(
            "op_11111111111111111111111111111111",
            "op_22222222222222222222222222222222",
        )
        .replace(
            "grp_11111111111111111111111111111111",
            "grp_22222222222222222222222222222222",
        )
        .replace(
            "fil_11111111111111111111111111111111",
            "fil_22222222222222222222222222222222",
        )
        .replace("Assets/payload.bin", "Assets/other.bin");
    assert!(matches!(
        store.apply_json(&actor, &another),
        Err(crate::Error::Protocol(ProtocolError::UploadNotReady { .. }))
    ));
    Ok(())
}
#[test]
fn initial_vault_directory_intent_is_completed_after_restart() -> TestResult {
    let fixture = Fixture::new()?;
    let store = Store::open(&fixture.root)?;
    let owner: String = store
        .connection()?
        .query_row("SELECT id FROM owners", [], |r| r.get(0))?;
    let id = "vlt_33333333333333333333333333333333";
    store.connection()?.execute(
        "INSERT INTO vaults VALUES(?1,?2,'Interrupted','epc_33333333333333333333333333333333',0)",
        params![id, owner],
    )?;
    store.connection()?.execute(
        "INSERT INTO initial_vaults VALUES(?1,?2,'Interrupted',0)",
        params![id, owner],
    )?;
    drop(store);
    let store = Store::open(&fixture.root)?;
    assert!(store.layout.files.join(id).is_dir());
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn pending_vault_failure_does_not_expose_it_or_latch_an_integrity_block() -> TestResult {
    let fixture = Fixture::new()?;
    let store = Store::open(&fixture.root)?;
    let actor = store.device_actor(&fixture.token)?;
    store.apply_json(&actor, &fixture.baseline())?;
    let owner: String = store
        .connection()?
        .query_row("SELECT id FROM owners", [], |r| r.get(0))?;
    let id = "vlt_44444444444444444444444444444444";
    store.connection()?.execute(
        "INSERT INTO vaults VALUES(?1,?2,'Pending','epc_44444444444444444444444444444444',0)",
        params![id, owner],
    )?;
    store.connection()?.execute(
        "INSERT INTO initial_vaults VALUES(?1,?2,'Pending',0)",
        params![id, owner],
    )?;
    std::fs::write(store.layout.files.join(id), b"Temporary obstruction")?;
    assert!(store.vaults(&actor)?.iter().all(|vault| vault.id != id));
    assert!(store
        .read_file(&actor, &scalar(VAULT)?, &scalar(file(1))?)
        .is_err());
    let blocked: bool =
        store
            .connection()?
            .query_row("SELECT blocked FROM integrity_state", [], |r| r.get(0))?;
    assert!(!blocked);
    std::fs::remove_file(store.layout.files.join(id))?;
    assert_eq!(
        store
            .read_file(&actor, &scalar(VAULT)?, &scalar(file(1))?)?
            .bytes,
        BEFORE
    );
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn snapshot_releases_free_slots_and_unknown_and_foreign_ids_are_indistinguishable() -> TestResult {
    let fixture = Fixture::new()?;
    let store = Store::open(&fixture.root)?;
    let actor = store.device_actor(&fixture.token)?;
    store.apply_json(&actor, &fixture.baseline())?;
    let login = store.login("fixture", PASSWORD)?;
    let (owner, _) = store.session_actor(&login.token, Some(&login.csrf), true)?;
    let grant = store.issue_device(&owner, "Another client")?;
    let other = store.device_actor(&grant.token)?;
    for n in 10..16 {
        let id = scalar(format!("snp_{n:032x}"))?;
        let snapshot = store.snapshot(&actor, &scalar(VAULT)?, &id)?;
        assert!(matches!(
            store.snapshot_page(&other, &snapshot.id, 0),
            Err(crate::Error::Protocol(ProtocolError::NotFound {}))
        ));
        assert!(matches!(
            store.snapshot_page(&other, &scalar(format!("snp_{:032x}", 999))?, 0),
            Err(crate::Error::Protocol(ProtocolError::NotFound {}))
        ));
        store.release_snapshot(&actor, &snapshot.id)?;
        store.release_snapshot(&actor, &snapshot.id)?;
        assert!(matches!(
            store.snapshot_page(&actor, &snapshot.id, 0),
            Err(crate::Error::SnapshotExpired)
        ));
        assert!(matches!(
            store.snapshot(&actor, &snapshot.vault_id, &snapshot.id),
            Err(crate::Error::SnapshotExpired)
        ));
    }
    Ok(())
}
