use aether_core::vault::Vault;
use aether_protocol::*;
use aether_sync::{
    queue::{FailureKind, Phase},
    Binding, Store,
};
use serde_json::json;
fn setup() -> (tempfile::TempDir, Binding, Store) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("Vault");
    std::fs::create_dir(&path).unwrap();
    let vault = Vault::open(&path).unwrap();
    let binding:Binding=serde_json::from_value(json!({"id":"a".repeat(32),"localPath":vault.info().id,"folderIdentity":vault.directory_identity().unwrap(),"server":"https://synthetic.example.test","ownerId":format!("own_{}","1".repeat(32)),"deviceId":format!("dev_{}","2".repeat(32)),"vaultId":format!("vlt_{}","3".repeat(32)),"epoch":format!("epc_{}","4".repeat(32)),"name":"Synthetic","connected":true})).unwrap();
    let mut store = Store::open(&root.path().join("db")).unwrap();
    store.bind(&vault, &binding).unwrap();
    (root, binding, store)
}

#[test]
fn connection_health_survives_restart_without_resuming_a_revoked_device() {
    let (root, binding, store) = setup();
    store
        .connection_failed(&binding, FailureKind::Authentication)
        .unwrap();
    store.pause_queue(&binding, true).unwrap();
    drop(store);
    let store = Store::open(&root.path().join("db")).unwrap();
    assert_eq!(
        store.connection_failure(&binding).unwrap(),
        Some(FailureKind::Authentication)
    );
    assert!(store.queue_status(&binding).unwrap().paused);
    let mut other = binding.clone();
    other.device_id = format!("dev_{}", "f".repeat(32)).try_into().unwrap();
    assert!(store.connection_ready(&other).is_err());
    store.connection_ready(&binding).unwrap();
    assert_eq!(store.connection_failure(&binding).unwrap(), None);
    assert!(store.queue_status(&binding).unwrap().paused);
}
fn body(binding: &Binding, n: u8) -> String {
    json!({"protocolVersion":2,"message":{"type":"operation","vaultId":binding.vault_id,"deviceId":binding.device_id,"epoch":binding.epoch,"operationId":format!("op_{n:032x}"),"groupId":format!("grp_{n:032x}"),"changes":[{"kind":"create","fileId":format!("fil_{n:032x}"),"path":format!("Note{n}.md"),"content":{"kind":"inline","base64":"","sha256":aether_core::files::revision(b""),"byteLength":0}}]}}).to_string()
}

#[test]
fn a_known_conflict_blocks_shared_files_and_destinations_but_not_an_independent_note() {
    for dependency in [
        "independent",
        "identity",
        "destination",
        "group",
        "unconfirmed",
    ] {
        let (_root, binding, mut store) = setup();
        let mut first: serde_json::Value = serde_json::from_str(&body(&binding, 1)).unwrap();
        if dependency == "group" {
            let second: serde_json::Value = serde_json::from_str(&body(&binding, 2)).unwrap();
            first["message"]["changes"]
                .as_array_mut()
                .unwrap()
                .push(second["message"]["changes"][0].clone());
        }
        store.enqueue(&binding, &first.to_string()).unwrap();
        let sent = store.claim(&binding).unwrap().unwrap();
        if dependency == "unconfirmed" {
            store
                .queue_failure(
                    &binding,
                    &sent.operation_id,
                    FailureKind::Conflict,
                    1000,
                    0,
                    None,
                )
                .unwrap();
        } else {
            let receipt:OperationResult=serde_json::from_value(json!({"vaultId":binding.vault_id,"deviceId":binding.device_id,"operationId":sent.operation_id,"outcome":{"status":"rejected","error":{"code":"conflict","fileId":first["message"]["changes"][0]["fileId"],"currentRevision":"9"}}})).unwrap();
            store.receipt(&binding, &receipt).unwrap();
        }
        let mut later: serde_json::Value = serde_json::from_str(&body(&binding, 2)).unwrap();
        if dependency == "identity" {
            later["message"]["changes"][0]["fileId"] =
                first["message"]["changes"][0]["fileId"].clone();
        }
        if dependency == "destination" {
            later["message"]["changes"][0]["path"] = json!("note1.md");
        }
        store.enqueue(&binding, &later.to_string()).unwrap();
        let Message::Operation(op) = decode_json(&later.to_string()).unwrap().message else {
            panic!("fixture")
        };
        let claimed = store.claim_exact(&binding, &op.operation_id).unwrap();
        assert_eq!(
            claimed.is_some(),
            dependency == "independent",
            "{dependency}"
        );
        if let Some(claimed) = claimed {
            assert_eq!(claimed.body, later.to_string());
        }
        // The rejected request remains unchanged, not marked as successful.
        let status = store.queue_status(&binding).unwrap();
        assert_eq!(status.head.unwrap().phase, Phase::Conflict);
    }
}
#[test]
fn backoff_survives_restart_and_keeps_exact_unknown_request_ahead_of_later_files() {
    let (root, binding, mut store) = setup();
    let first = body(&binding, 1);
    store.enqueue(&binding, &first).unwrap();
    store.enqueue(&binding, &body(&binding, 2)).unwrap();
    let sent = store.claim_at(&binding, 1000).unwrap().unwrap();
    store
        .queue_failure(
            &binding,
            &sent.operation_id,
            FailureKind::Temporary,
            1000,
            0,
            None,
        )
        .unwrap();
    drop(store);
    let mut store = Store::open(&root.path().join("db")).unwrap();
    let head = store.queue_status(&binding).unwrap().head.unwrap();
    assert_eq!(head.phase, Phase::Unknown);
    assert_eq!(head.attempts, 1);
    assert_eq!(head.failure, Some(FailureKind::Temporary));
    assert_eq!(head.next_attempt_at, Some(1500));
    assert!(store.claim_at(&binding, 1499).unwrap().is_none());
    let retry = store.claim_at(&binding, 1500).unwrap().unwrap();
    assert_eq!(retry, sent);
    assert_eq!(retry.body, first);
    store
        .queue_failure(
            &binding,
            &retry.operation_id,
            FailureKind::Temporary,
            2000,
            31,
            None,
        )
        .unwrap();
    assert_eq!(
        store.queue_status(&binding).unwrap().head.unwrap().attempts,
        2
    );
    assert!(store
        .enqueue(&binding, &first.replace("Note1.md", "Other.md"))
        .is_err());
}
#[test]
fn pause_survives_restart_and_manual_retry_does_not_implicitly_resume() {
    let (root, binding, mut store) = setup();
    store.enqueue(&binding, &body(&binding, 1)).unwrap();
    let first = store.claim_at(&binding, 0).unwrap().unwrap();
    store.pause_queue(&binding, true).unwrap();
    store.unknown(&binding, &first.operation_id).unwrap();
    drop(store);
    let mut store = Store::open(&root.path().join("db")).unwrap();
    assert!(store.queue_status(&binding).unwrap().paused);
    store.retry_queue_head(&binding).unwrap();
    assert!(store.claim_at(&binding, i64::MAX).unwrap().is_none());
    store.pause_queue(&binding, false).unwrap();
    assert_eq!(store.claim_at(&binding, 0).unwrap().unwrap(), first);
}
#[test]
fn permanent_transport_failures_stop_automatic_claim_but_manual_retry_preserves_identity() {
    for kind in [
        FailureKind::Authentication,
        FailureKind::Incompatible,
        FailureKind::Quota,
        FailureKind::Permanent,
    ] {
        let (_root, binding, mut store) = setup();
        store.enqueue(&binding, &body(&binding, 1)).unwrap();
        let first = store.claim_at(&binding, 0).unwrap().unwrap();
        store
            .queue_failure(&binding, &first.operation_id, kind, 0, 0, None)
            .unwrap();
        let head = store.queue_status(&binding).unwrap().head.unwrap();
        assert_eq!(head.phase, Phase::Failed);
        assert_eq!(head.failure, Some(kind));
        assert_eq!(head.next_attempt_at, None);
        assert!(store.claim_at(&binding, i64::MAX).unwrap().is_none());
        store.retry_queue_head(&binding).unwrap();
        assert_eq!(store.claim_at(&binding, 0).unwrap().unwrap(), first);
    }
}
#[test]
fn server_delay_and_manual_override_are_durable_without_mutating_the_request() {
    let (_root, binding, mut store) = setup();
    store.enqueue(&binding, &body(&binding, 1)).unwrap();
    let first = store.claim_at(&binding, 0).unwrap().unwrap();
    assert!(store
        .queue_failure(
            &binding,
            &first.operation_id,
            FailureKind::Temporary,
            i64::MAX,
            0,
            None
        )
        .is_err());
    assert_eq!(
        store.queue_status(&binding).unwrap().head.unwrap().phase,
        Phase::Sending
    );
    store
        .queue_failure(
            &binding,
            &first.operation_id,
            FailureKind::Temporary,
            100,
            0,
            Some(7_200_000),
        )
        .unwrap();
    assert_eq!(
        store
            .queue_status(&binding)
            .unwrap()
            .head
            .unwrap()
            .next_attempt_at,
        Some(7_200_100)
    );
    assert!(store.claim_at(&binding, 7_200_099).unwrap().is_none());
    store.retry_queue_head(&binding).unwrap();
    assert_eq!(store.claim_at(&binding, 0).unwrap().unwrap(), first);
}
#[test]
fn authoritative_rejections_cannot_be_retried_as_transport_failures() {
    let (_root, binding, mut store) = setup();
    store.enqueue(&binding, &body(&binding, 1)).unwrap();
    let first = store.claim_at(&binding, 0).unwrap().unwrap();
    store
        .queue_failure(
            &binding,
            &first.operation_id,
            FailureKind::Temporary,
            0,
            0,
            None,
        )
        .unwrap();
    store.claim_at(&binding, 1000).unwrap().unwrap();
    let response:OperationResult=serde_json::from_value(json!({"vaultId":binding.vault_id,"deviceId":binding.device_id,"operationId":first.operation_id,"outcome":{"status":"rejected","error":{"code":"quota_exceeded"}}})).unwrap();
    store.receipt(&binding, &response).unwrap();
    let head = store.queue_status(&binding).unwrap().head.unwrap();
    assert_eq!(head.failure, Some(FailureKind::Quota));
    assert_eq!(head.next_attempt_at, None);
    assert_eq!(head.attempts, 1);
    assert!(store.retry_queue_head(&binding).is_err());
    assert!(store
        .queue_failure(
            &binding,
            &first.operation_id,
            FailureKind::Temporary,
            0,
            0,
            None
        )
        .is_err());
    assert!(store.claim_at(&binding, i64::MAX).unwrap().is_none());
}
#[test]
fn jitter_bounds_and_error_classes_are_explicit() {
    for attempt in [1, 2, 6, 30, u32::MAX] {
        let lower = aether_sync::queue::retry_delay_ms(attempt, 0);
        let varied = aether_sync::queue::retry_delay_ms(attempt, 123);
        assert!(lower > 0 && lower <= 30000);
        assert!(varied >= lower && varied <= 30000);
    }
    assert_eq!(
        FailureKind::from_protocol(&ProtocolError::Unauthenticated {}),
        FailureKind::Authentication
    );
    assert_eq!(
        FailureKind::from_protocol(&ProtocolError::UnsupportedProtocol {
            supported_versions: vec![1]
        }),
        FailureKind::Incompatible
    );
    assert_eq!(
        FailureKind::from_protocol(&ProtocolError::QuotaExceeded {}),
        FailureKind::Quota
    );
    assert_eq!(
        FailureKind::from_protocol(&ProtocolError::RateLimited {
            retry_after_ms: 1000
        }),
        FailureKind::Temporary
    );
    assert!(!FailureKind::Quota.automatic_retry());
    assert!(!FailureKind::Permanent.automatic_retry());
}

#[test]
fn cancelled_attempt_can_be_recorded_while_its_original_folder_is_temporarily_moved() {
    let (root, binding, mut store) = setup();
    store.enqueue(&binding, &body(&binding, 1)).unwrap();
    let first = store.claim_at(&binding, 0).unwrap().unwrap();
    let moved = root.path().join("Moved");
    std::fs::rename(&binding.local_path, &moved).unwrap();
    store
        .queue_failure(
            &binding,
            &first.operation_id,
            FailureKind::Cancelled,
            0,
            0,
            None,
        )
        .unwrap();
    assert!(store.claim_at(&binding, 0).is_err());
    std::fs::rename(&moved, &binding.local_path).unwrap();
    assert_eq!(store.claim_at(&binding, 0).unwrap().unwrap(), first);
}

#[test]
fn disconnect_targets_the_captured_binding_after_a_replacement_folder_is_bound() {
    let (root, original, mut store) = setup();
    store.enqueue(&original, &body(&original, 1)).unwrap();
    store.pause_queue(&original, true).unwrap();
    std::fs::rename(&original.local_path, root.path().join("Moved")).unwrap();
    std::fs::create_dir(&original.local_path).unwrap();
    let vault = Vault::open(std::path::Path::new(&original.local_path)).unwrap();
    let replacement = Binding {
        id: "b".repeat(32),
        folder_identity: vault.directory_identity().unwrap(),
        ..original.clone()
    };
    store.bind(&vault, &replacement).unwrap();
    store.require_saved_binding(&original).unwrap();
    store.disconnect(&original).unwrap();
    assert!(store.require_saved_binding(&original).is_err());
    assert_eq!(store.binding(&vault).unwrap(), Some(replacement.clone()));
    assert!(!store.queue_status(&replacement).unwrap().paused);
}
