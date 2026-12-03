use super::{http::address, AppState};
use aether_protocol::*;
use aether_sync::{initial::Remote, Binding, Error, Result};
use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    redirect::Policy,
    Method,
};
use serde::de::DeserializeOwned;
use std::{
    io::Read,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

pub(super) struct TransferClient {
    client: Client,
    pub binding: Binding,
    token: Zeroizing<String>,
    state: AppState,
    generation: u64,
}
fn failure() -> Error {
    Error::Remote("Не удалось передать файлы. Сохранённые данные не изменены; повторите действие после восстановления соединения.".into())
}
impl TransferClient {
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
        Ok(Self {
            client,
            binding,
            token,
            state,
            generation,
        })
    }
    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.binding.server))
            .bearer_auth(self.token.as_str())
    }
    fn send(&self, request: RequestBuilder) -> Result<Response> {
        let started = Instant::now();
        loop {
            self.check()?;
            let response = request
                .try_clone()
                .ok_or_else(failure)?
                .send()
                .map_err(|_| failure())?;
            if matches!(response.status().as_u16(), 429 | 503)
                && started.elapsed() < Duration::from_secs(90)
            {
                for _ in 0..4 {
                    self.check()?;
                    std::thread::sleep(Duration::from_millis(250));
                }
                continue;
            }
            if response.status().as_u16() == 410 {
                return Err(Error::SnapshotExpired);
            }
            if !response.status().is_success() {
                return Err(failure());
            }
            return Ok(response);
        }
    }
    fn bytes(&self, request: RequestBuilder, limit: usize) -> Result<Vec<u8>> {
        let response = self.send(request)?;
        let mut bytes = Vec::new();
        response
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| failure())?;
        self.check()?;
        if bytes.len() > limit {
            return Err(failure());
        }
        Ok(bytes)
    }
    fn json<T: DeserializeOwned>(&self, request: RequestBuilder) -> Result<T> {
        serde_json::from_slice(&self.bytes(request, MAX_JSON_BYTES)?).map_err(|_| failure())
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
        self.send(self.request(Method::DELETE, &format!("/api/snapshots/{}", id.as_str())))?;
        Ok(())
    }
    fn journal(&self, request: &JournalRequest) -> Result<JournalPage> {
        let body = encode_json(&Envelope {
            protocol_version: PROTOCOL_VERSION,
            message: Message::JournalRequest(request.clone()),
        })
        .map_err(|_| Error::Invalid)?;
        let bytes = self.bytes(
            self.request(Method::POST, "/api/journal")
                .header("Content-Type", "application/json")
                .body(body),
            MAX_JSON_BYTES,
        )?;
        let envelope = decode_json(std::str::from_utf8(&bytes).map_err(|_| failure())?)
            .map_err(|_| failure())?;
        match envelope.message {
            Message::JournalPage(page) => Ok(page),
            _ => Err(failure()),
        }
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
        self.send(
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
        let guard = self.state.vault.lock().map_err(|_| failure())?;
        let session = guard.as_ref().ok_or_else(failure)?;
        if session.generation != self.generation
            || session.vault.info().id != self.binding.local_path
            || session.vault.directory_identity().map_err(|_| failure())?
                != self.binding.folder_identity
        {
            return Err(Error::Remote("Хранилище изменилось. Начальная передача остановлена; существующие файлы сохранены.".into()));
        }
        Ok(())
    }
}
