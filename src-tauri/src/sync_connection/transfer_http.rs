use super::cancellation::Signal;
use super::{http::address, AppState};
use aether_protocol::*;
use aether_sync::queue::FailureKind;
use aether_sync::{initial::Remote, Binding, Error, Result};
use reqwest::{redirect::Policy, Client, Method, RequestBuilder};
use serde::de::DeserializeOwned;
use std::{sync::Arc, time::Duration};
use zeroize::Zeroizing;

pub(super) struct TransferClient {
    client: Client,
    pub binding: Binding,
    token: Zeroizing<String>,
    state: AppState,
    generation: u64,
    cancellation: Arc<Signal>,
}
fn failure() -> Error {
    Error::Transport {
        kind: FailureKind::Temporary,
        retry_after_ms: None,
    }
}
impl TransferClient {
    pub(super) fn check_cancelled(&self) -> Result<()> {
        self.cancellation.check()
    }
    pub fn new(
        state: AppState,
        binding: Binding,
        token: Zeroizing<String>,
        generation: u64,
    ) -> Result<Self> {
        address(&binding.server).map_err(|_| failure())?;
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| failure())?;
        let cancellation = {
            let guard = state.vault.lock().map_err(|_| failure())?;
            let session = guard.as_ref().ok_or_else(failure)?;
            if session.generation != generation {
                return Err(failure());
            }
            if super::store(&state)
                .map_err(|_| failure())?
                .queue_status(&binding)?
                .paused
            {
                return Err(Error::Transport {
                    kind: FailureKind::Cancelled,
                    retry_after_ms: None,
                });
            }
            session.requests.register()?
        };
        Ok(Self {
            client,
            binding,
            token,
            state,
            generation,
            cancellation,
        })
    }
    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.binding.server))
            .bearer_auth(self.token.as_str())
    }
    fn bytes(&self, request: RequestBuilder, limit: usize) -> Result<Vec<u8>> {
        self.check()?;
        let result = tauri::async_runtime::block_on(self.cancellation.run(async {
            let mut response = request.send().await.map_err(|_| failure())?;
            let status = response.status().as_u16();
            let retry_after_ms = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .map(|seconds| seconds.saturating_mul(1000).min(86_400_000));
            let mut bytes = Vec::new();
            let bound = if (200..300).contains(&status) {
                limit
            } else {
                MAX_JSON_BYTES
            };
            while let Some(chunk) = response.chunk().await.map_err(|_| failure())? {
                if chunk.len() > bound.saturating_sub(bytes.len()) {
                    return Err(Error::Transport {
                        kind: FailureKind::Permanent,
                        retry_after_ms: None,
                    });
                }
                bytes.extend_from_slice(&chunk);
            }
            if requires_reconciliation(status, &bytes) {
                return Err(Error::ReconciliationRequired);
            }
            if status == 410 {
                return Err(Error::SnapshotExpired);
            }
            if !(200..300).contains(&status) {
                let mut kind = match status {
                    401 | 403 => FailureKind::Authentication,
                    409 => FailureKind::Conflict,
                    413 | 507 => FailureKind::Quota,
                    426 => FailureKind::Incompatible,
                    408 | 429 | 500..=599 => FailureKind::Temporary,
                    _ => FailureKind::Permanent,
                };
                let mut delay = retry_after_ms;
                if let Some(error) = protocol_failure(&bytes) {
                    kind = FailureKind::from_protocol(&error);
                    delay = match error {
                        ProtocolError::RateLimited { retry_after_ms } => {
                            Some(u64::from(retry_after_ms))
                        }
                        ProtocolError::TemporarilyUnavailable { retry_after_ms } => {
                            retry_after_ms.map(u64::from)
                        }
                        _ => delay,
                    };
                }
                return Err(Error::Transport {
                    kind,
                    retry_after_ms: delay,
                });
            }
            Ok(bytes)
        }));
        if result.is_ok() {
            self.check()?;
        }
        self.record_connection_outcome(&result)?;
        result
    }
    fn json<T: DeserializeOwned>(&self, request: RequestBuilder) -> Result<T> {
        serde_json::from_slice(&self.bytes(request, MAX_JSON_BYTES)?).map_err(|_| failure())
    }
    fn record_connection_outcome(&self, result: &Result<Vec<u8>>) -> Result<()> {
        let guard = self.state.vault.lock().map_err(|_| failure())?;
        let Some(session) = guard.as_ref().filter(|session| {
            session.generation == self.generation
                && session.vault.info().id == self.binding.local_path
        }) else {
            return Ok(());
        };
        let db = super::store(&self.state).map_err(Error::Core)?;
        match result {
            Ok(_) => db.connection_ready(&self.binding)?,
            Err(error) => {
                let kind = match error {
                    Error::Transport { kind, .. } => Some(*kind),
                    Error::ReconciliationRequired => Some(FailureKind::Incompatible),
                    _ => None,
                };
                if let Some(kind) = kind.filter(|kind| *kind != FailureKind::Cancelled) {
                    db.connection_failed(&self.binding, kind)?;
                    if kind == FailureKind::Authentication {
                        db.pause_queue(&self.binding, true)?;
                        session.requests.cancel();
                    }
                }
            }
        }
        Ok(())
    }
    pub(super) fn probe_journal(&self, request: &JournalRequest) -> Result<JournalPage> {
        self.journal_page(request, true)
    }
    fn journal_page(&self, request: &JournalRequest, probe: bool) -> Result<JournalPage> {
        let body = encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalRequest(request.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        let mut builder = self
            .request(Method::POST, "/api/journal")
            .header("Content-Type", "application/json");
        if probe {
            builder = builder.header("X-Aether-Sync-Probe", "1");
        }
        let bytes = self.bytes(builder.body(body), MAX_JSON_BYTES)?;
        let envelope = decode_json(std::str::from_utf8(&bytes).map_err(|_| failure())?)
            .map_err(|_| failure())?;
        match envelope.message {
            Message::JournalPage(page) => Ok(page),
            _ => Err(failure()),
        }
    }
}
impl Remote for TransferClient {
    fn snapshot(&self, id: &SnapshotId) -> Result<Snapshot> {
        self.json(
            self.request(
                Method::POST,
                &format!("/api/initial/{}/snapshots", self.binding.vault_id.as_str()),
            )
            .json(&serde_json::json!({"id":id})),
        )
    }
    fn page(&self, id: &SnapshotId, offset: u32) -> Result<SnapshotPage> {
        self.json(self.request(
            Method::GET,
            &format!("/api/snapshots/{}/pages/{offset}", id.as_str()),
        ))
    }
    fn content(&self, id: &SnapshotId, file: &FileId) -> Result<Vec<u8>> {
        self.bytes(
            self.request(
                Method::GET,
                &format!("/api/snapshots/{}/files/{}", id.as_str(), file.as_str()),
            ),
            MAX_FILE_BYTES as usize,
        )
    }
    fn release(&self, id: &SnapshotId) -> Result<()> {
        self.bytes(
            self.request(Method::DELETE, &format!("/api/snapshots/{}", id.as_str())),
            MAX_JSON_BYTES,
        )?;
        Ok(())
    }
    fn journal(&self, request: &JournalRequest) -> Result<JournalPage> {
        self.journal_page(request, false)
    }
    fn revision(&self, file: &FileId, revision: &Revision) -> Result<Vec<u8>> {
        self.bytes(
            self.request(
                Method::GET,
                &format!(
                    "/api/vaults/{}/files/{}/revisions/{}/content",
                    self.binding.vault_id.as_str(),
                    file.as_str(),
                    revision.as_str()
                ),
            ),
            MAX_FILE_BYTES as usize,
        )
    }
    fn blob(&self, id: &UploadId, hash: &Sha256, bytes: &[u8]) -> Result<()> {
        self.bytes(
            self.request(
                Method::PUT,
                &format!(
                    "/api/initial/{}/blobs/{}",
                    self.binding.vault_id.as_str(),
                    id.as_str()
                ),
            )
            .header("Content-Type", "application/octet-stream")
            .header("X-Content-Sha256", hash.as_str())
            .body(bytes.to_vec()),
            MAX_JSON_BYTES,
        )?;
        Ok(())
    }
    fn operation(&self, body: &str) -> Result<OperationResult> {
        let bytes = self.bytes(
            self.request(Method::POST, "/api/operations")
                .header("Content-Type", "application/json")
                .body(body.to_owned()),
            MAX_JSON_BYTES,
        )?;
        let envelope = decode_json(std::str::from_utf8(&bytes).map_err(|_| failure())?)
            .map_err(|_| failure())?;
        match envelope.message {
            Message::OperationResult(result) => Ok(result),
            _ => Err(failure()),
        }
    }
    fn check(&self) -> Result<()> {
        self.check_cancelled()?;
        let guard = self.state.vault.lock().map_err(|_| failure())?;
        let session = guard.as_ref().ok_or_else(failure)?;
        if session.generation != self.generation
            || session.vault.info().id != self.binding.local_path
            || session.vault.directory_identity().map_err(|_| failure())?
                != self.binding.folder_identity
        {
            return Err(Error::Transport {
                kind: FailureKind::Cancelled,
                retry_after_ms: None,
            });
        }
        Ok(())
    }
}

fn requires_reconciliation(status: u16, bytes: &[u8]) -> bool {
    !(200..300).contains(&status)
        && matches!(
            protocol_failure(bytes),
            Some(ProtocolError::CursorExpired { .. } | ProtocolError::EpochMismatch { .. })
        )
}
fn protocol_failure(bytes: &[u8]) -> Option<ProtocolError> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Failure {
        request_id: String,
        error: ProtocolError,
    }
    let response: Failure = serde_json::from_slice(bytes).ok()?;
    if response.request_id.is_empty() || response.request_id.len() > 256 {
        return None;
    }
    // Reuse the protocol's semantic validation (including Retry-After bounds).
    encode_json(&Envelope {
        protocol_version: PROTOCOL_VERSION,
        message: Message::Error {
            error: response.error.clone(),
        },
    })
    .ok()?;
    Some(response.error)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn successful_note_bytes_are_not_interpreted_as_a_control_error() {
        let body=serde_json::to_vec(&serde_json::json!({"requestId":"literal-note-content","error":{"code":"epoch_mismatch","currentEpoch":format!("epc_{}","7".repeat(32))}})).unwrap();
        assert!(requires_reconciliation(409, &body));
        assert!(!requires_reconciliation(200, &body));
        assert!(!requires_reconciliation(206, &body));
    }
    #[test]
    fn http_failure_uses_the_server_contract_and_validates_retry_bounds() {
        for (error, kind) in [
            (
                serde_json::json!({"code":"quota_exceeded"}),
                FailureKind::Quota,
            ),
            (
                serde_json::json!({"code":"unauthenticated"}),
                FailureKind::Authentication,
            ),
            (
                serde_json::json!({"code":"epoch_mismatch","currentEpoch":format!("epc_{}","7".repeat(32))}),
                FailureKind::Incompatible,
            ),
            (
                serde_json::json!({"code":"operation_result_expired"}),
                FailureKind::Permanent,
            ),
            (
                serde_json::json!({"code":"rate_limited","retryAfterMs":7_200_000}),
                FailureKind::Temporary,
            ),
        ] {
            let bytes = serde_json::to_vec(
                &serde_json::json!({"requestId":"synthetic-request", "error":error}),
            )
            .unwrap();
            assert_eq!(
                FailureKind::from_protocol(&protocol_failure(&bytes).unwrap()),
                kind
            );
        }
        assert!(protocol_failure(
            br#"{"requestId":"test","error":{"code":"rate_limited","retryAfterMs":86400001}}"#
        )
        .is_none());
        assert!(protocol_failure(
            br#"{"requestId":"test","error":{"code":"quota_exceeded","extra":true}}"#
        )
        .is_none());
    }
}
