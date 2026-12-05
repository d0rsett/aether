use aether_core::vault::Vault;
use aether_protocol::*;
use aether_sync::{records::*, Binding, Store};
use serde_json::json;

fn binding(vault: &Vault) -> Binding {
    serde_json::from_value(json!({"id":"a".repeat(32),"localPath":vault.info().id,"folderIdentity":vault.directory_identity().unwrap(),"server":"https://synthetic.example.test","ownerId":format!("own_{}","1".repeat(32)),"deviceId":format!("dev_{}","2".repeat(32)),"vaultId":format!("vlt_{}","3".repeat(32)),"epoch":format!("epc_{}","4".repeat(32)),"name":"Synthetic","connected":true})).unwrap()
}
fn body(binding: &Binding, n: u8) -> String {
    json!({"protocolVersion":1,"message":{"type":"operation","vaultId":binding.vault_id,"deviceId":binding.device_id,"epoch":binding.epoch,"operationId":format!("op_{n:032x}"),"groupId":format!("grp_{n:032x}"),"changes":[{"kind":"create","fileId":format!("fil_{n:032x}"),"path":format!("Note{n}.md"),"content":{"kind":"inline","base64":"","sha256":aether_core::files::revision(b""),"byteLength":0}}]}}).to_string()
}
fn result(body: &str) -> OperationResult {
    let Message::Operation(op) = decode_json(body).unwrap().message else {
        panic!()
    };
    serde_json::from_value(json!({"vaultId":op.vault_id,"deviceId":op.device_id,"operationId":op.operation_id,"outcome":{"status":"committed","group":{"groupId":op.group_id,"deviceId":op.device_id,"operationId":op.operation_id,"cursor":{"epoch":op.epoch,"sequence":"1"},"files":[{"kind":"live","fileId":op.changes[0].file_id(),"path":"Note1.md","revision":"1","sha256":aether_core::files::revision(b""),"byteLength":0}]}}})).unwrap()
}
#[test]
fn immutable_queue_survives_restart_unknown_retry_and_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let binding = binding(&vault);
    let path = dir.path().join("db.sqlite");
    let mut store = Store::open(&path).unwrap();
    store.bind(&vault, &binding).unwrap();
    let first = body(&binding, 1);
    store.enqueue(&binding, &first).unwrap();
    store.enqueue(&binding, &first).unwrap();
    assert!(store
        .enqueue(&binding, &first.replace("Note1.md", "Other.md"))
        .is_err());
    store.enqueue(&binding, &body(&binding, 2)).unwrap();
    let sent = store.claim(&binding).unwrap().unwrap();
    assert_eq!(sent.body, first);
    assert!(store.claim(&binding).unwrap().is_none());
    drop(store);
    let mut store = Store::open(&path).unwrap();
    // Merely opening a second handle never changes a live sender's state.
    assert!(store.claim(&binding).unwrap().is_none());
    store.recover_sends().unwrap();
    assert_eq!(store.claim(&binding).unwrap().unwrap(), sent);
    let mut wrong = result(&first);
    wrong.device_id = format!("dev_{}", "9".repeat(32)).try_into().unwrap();
    assert!(store.receipt(&binding, &wrong).is_err());
    let receipt = result(&first);
    let mut wrong_content = receipt.clone();
    if let OperationOutcome::Committed { group } = &mut wrong_content.outcome {
        if let FileState::Live { sha256, .. } = &mut group.files[0] {
            *sha256 = "f".repeat(64).try_into().unwrap();
        }
    }
    assert!(store.receipt(&binding, &wrong_content).is_err());
    let mut wrong_kind = receipt.clone();
    if let OperationOutcome::Committed { group } = &mut wrong_kind.outcome {
        group.files[0]=serde_json::from_value(json!({"kind":"deleted","fileId":group.files[0].file_id(),"path":"Note1.md","revision":"1"})).unwrap();
    }
    assert!(store.receipt(&binding, &wrong_kind).is_err());
    store.receipt(&binding, &receipt).unwrap();
    store.receipt(&binding, &receipt).unwrap();
    assert_eq!(store.pending(&binding).unwrap(), 1);
    assert_eq!(
        store.claim(&binding).unwrap().unwrap().body,
        body(&binding, 2)
    );
    let json = std::fs::read(&path).unwrap();
    assert!(!json.windows(6).any(|s| s == b"Bearer"));
}
#[test]
fn binding_is_scoped_to_app_database_and_canonical_folder_and_disconnect_retains_queue() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("original");
    std::fs::create_dir(&folder).unwrap();
    let vault = Vault::open(&folder).unwrap();
    let binding = binding(&vault);
    let mut store = Store::open(&dir.path().join("exchange.db")).unwrap();
    store.bind(&vault, &binding).unwrap();
    assert!(store.bind(&vault, &binding).is_err());
    store.enqueue(&binding, &body(&binding, 1)).unwrap();
    let copy = dir.path().join("copy");
    std::fs::create_dir(&copy).unwrap();
    assert!(store
        .binding(&Vault::open(&copy).unwrap())
        .unwrap()
        .is_none());
    let other = Store::open(&dir.path().join("other-installation.db")).unwrap();
    assert!(other.binding(&vault).unwrap().is_none());
    let mut wrong = binding.clone();
    wrong.device_id = format!("dev_{}", "9".repeat(32)).try_into().unwrap();
    assert!(store.enqueue(&wrong, &body(&wrong, 1)).is_err());
    store.disconnect(&binding).unwrap();
    assert!(store.binding(&vault).unwrap().is_none());
    assert!(store.claim(&binding).is_err());
    let db = rusqlite::Connection::open(dir.path().join("exchange.db")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM queue", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
}
#[test]
fn recovery_records_migrate_roundtrip_and_future_schema_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let binding = binding(&vault);
    let path = dir.path().join("db");
    let mut store = Store::open(&path).unwrap();
    store.bind(&vault, &binding).unwrap();
    let receipt = result(&body(&binding, 1));
    let OperationOutcome::Committed { group } = receipt.outcome else {
        panic!()
    };
    let base = Base {
        file: group.files[0].clone(),
        epoch: binding.epoch.clone(),
        content: None,
    };
    store.base(&binding, &base).unwrap();
    let download = Download {
        file_id: group.files[0].file_id().clone(),
        revision: "1".to_owned().try_into().unwrap(),
        sha256: aether_core::files::revision(b"").try_into().unwrap(),
        byte_length: 10,
        received: 3,
        temporary_id: "a".repeat(32),
    };
    store.download(&binding, &download).unwrap();
    let mut invalid = download.clone();
    invalid.received = 11;
    assert!(store.download(&binding, &invalid).is_err());
    let Message::Operation(op) = decode_json(&body(&binding, 1)).unwrap().message else {
        panic!()
    };
    let Change::Create { content, .. } = op.changes[0].clone() else {
        panic!()
    };
    store
        .conflict(
            &binding,
            &Conflict {
                file_id: base.file.file_id().clone(),
                base: Some(base),
                local: content,
                server: group.files[0].clone(),
            },
        )
        .unwrap();
    store
        .incoming(
            &binding,
            &Incoming {
                group,
                applied: false,
            },
        )
        .unwrap();
    drop(store);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.bases(&binding).unwrap().len(), 1);
    assert_eq!(store.downloads(&binding).unwrap()[0].received, 3);
    assert_eq!(store.conflicts(&binding).unwrap().len(), 1);
    assert!(!store.incoming_operations(&binding).unwrap()[0].applied);
    drop(store);
    rusqlite::Connection::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", 99)
        .unwrap();
    assert!(matches!(
        Store::open(&path),
        Err(aether_sync::Error::Schema)
    ));
}

#[test]
fn moved_or_replaced_folders_never_inherit_an_active_binding() {
    let dir = tempfile::tempdir().unwrap();
    let original = dir.path().join("original");
    let moved = dir.path().join("moved");
    std::fs::create_dir(&original).unwrap();
    let vault = Vault::open(&original).unwrap();
    let old = binding(&vault);
    let mut store = Store::open(&dir.path().join("exchange.db")).unwrap();
    store.bind(&vault, &old).unwrap();
    store.enqueue(&old, &body(&old, 1)).unwrap();
    std::fs::rename(&original, &moved).unwrap();
    assert!(store
        .binding(&Vault::open(&moved).unwrap())
        .unwrap()
        .is_none());
    assert!(store.claim(&old).is_err());
    std::fs::create_dir(&original).unwrap();
    let replacement = Vault::open(&original).unwrap();
    assert_ne!(
        replacement.directory_identity().unwrap(),
        old.folder_identity
    );
    assert!(store.binding(&replacement).unwrap().is_none());
    assert!(store.claim(&old).is_err());
    let mut new = binding(&replacement);
    new.id = "b".repeat(32);
    store.bind(&replacement, &new).unwrap();
    assert_eq!(store.pending(&new).unwrap(), 0);
    store.disconnect(&old).unwrap();
    assert_eq!(store.binding(&replacement).unwrap(), Some(new));
}

#[test]
fn version_one_migration_preserves_binding_and_exact_pending_request() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    let expected = binding(&vault);
    let path = dir.path().join("exchange.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(include_str!("../src/schema.sql")).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    db.execute(
        "INSERT INTO bindings VALUES(?1,?2,?3,1,?4)",
        rusqlite::params![
            expected.id,
            expected.local_path,
            expected.folder_identity,
            serde_json::to_string(&expected).unwrap()
        ],
    )
    .unwrap();
    let request = body(&expected, 1);
    db.execute(
        "INSERT INTO queue(binding_id,operation_id,body,state) VALUES(?1,?2,?3,'waiting')",
        rusqlite::params![expected.id, format!("op_{:032x}", 1), request],
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(&path).unwrap();
    assert_eq!(store.binding(&vault).unwrap(), Some(expected.clone()));
    assert_eq!(store.claim(&expected).unwrap().unwrap().body, request);
    let db = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))
            .unwrap(),
        10
    );
}
