use aether_core::{files::revision, vault::Vault};
use aether_protocol::*;
use aether_server::{storage::Store as Server, writes::Actor};
use aether_sync::{initial::Remote, Binding, Error, Store};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::cell::{Cell, RefCell};

#[path = "initial/attachments.rs"]
mod attachments;
#[path = "initial/conflicts.rs"]
mod conflicts;
#[path = "initial/large_vault.rs"]
mod large_vault;
#[path = "initial/namespace.rs"]
mod namespace;
#[path = "initial/offline.rs"]
mod offline;
#[path = "initial/reconciliation.rs"]
mod reconciliation;
#[path = "initial/epoch.rs"]
mod reconciliation_epoch;

fn scalar<T: TryFrom<String>>(s: impl Into<String>) -> T {
    T::try_from(s.into()).unwrap_or_else(|_| panic!("test scalar"))
}
fn network<T>(result: aether_server::Result<T>) -> aether_sync::Result<T> {
    result.map_err(|e| match e {
        aether_server::Error::SnapshotExpired => Error::SnapshotExpired,
        aether_server::Error::Protocol(
            ProtocolError::CursorExpired { .. } | ProtocolError::EpochMismatch { .. },
        ) => Error::ReconciliationRequired,
        other => Error::Remote(other.to_string()),
    })
}
struct Local {
    server: Server,
    actor: Actor,
    binding: Binding,
    lose: Cell<bool>,
    edit: Cell<bool>,
    corrupt: Cell<bool>,
    expired: Cell<bool>,
    malformed: Cell<bool>,
    release_failure: Cell<bool>,
    content_calls: Cell<u32>,
    revision_files: RefCell<Vec<FileId>>,
    fail_content_at: Cell<Option<u32>>,
    journal_gap: Cell<bool>,
}
impl Remote for Local {
    fn snapshot(&self, id: &SnapshotId) -> aether_sync::Result<Snapshot> {
        network(
            self.server
                .snapshot(&self.actor, &self.binding.vault_id, id),
        )
    }
    fn page(&self, id: &SnapshotId, offset: u32) -> aether_sync::Result<SnapshotPage> {
        network(self.server.snapshot_page(&self.actor, id, offset))
    }
    fn content(&self, id: &SnapshotId, file: &FileId) -> aether_sync::Result<Vec<u8>> {
        let call = self.content_calls.get() + 1;
        self.content_calls.set(call);
        if self.fail_content_at.get() == Some(call) {
            self.fail_content_at.set(None);
            return Err(Error::Remote("Interrupted content read".into()));
        }
        if self.expired.replace(false) {
            network(self.server.release_snapshot(&self.actor, id))?;
        }
        let mut bytes = network(self.server.snapshot_content(&self.actor, id, file))?;
        if self.corrupt.replace(false) {
            bytes.push(1);
        }
        if self.edit.replace(false) {
            let current = network(self.server.read_file(
                &self.actor,
                &self.binding.vault_id,
                file,
            ))?;
            let FileState::Live { revision: rev, .. } = current.state else {
                return Err(Error::Invalid);
            };
            let content = b"Concurrent server change\r\n";
            let op = Operation {
                directories: Vec::new(),
                vault_id: self.binding.vault_id.clone(),
                device_id: self.binding.device_id.clone(),
                epoch: self.binding.epoch.clone(),
                operation_id: scalar(format!("op_{}", aether_sync::identifier()?)),
                group_id: scalar(format!("grp_{}", aether_sync::identifier()?)),
                changes: vec![Change::Update {
                    file_id: file.clone(),
                    expected_revision: rev,
                    content: Content::Inline {
                        base64: STANDARD.encode(content),
                        sha256: scalar(revision(content)),
                        byte_length: content.len() as u32,
                    },
                }],
            };
            network(self.server.apply(&self.actor, op))?;
        }
        Ok(bytes)
    }
    fn release(&self, id: &SnapshotId) -> aether_sync::Result<()> {
        if self.release_failure.replace(false) {
            return Err(Error::Remote("Lost release response".into()));
        }
        network(self.server.release_snapshot(&self.actor, id))
    }
    fn journal(&self, request: &JournalRequest) -> aether_sync::Result<JournalPage> {
        let mut page = network(self.server.journal(&self.actor, request))?;
        if self.journal_gap.replace(false) {
            if let Some(group) = page.groups.first_mut() {
                group.cursor.sequence = scalar((group.cursor.sequence.number() + 1).to_string());
            }
        }
        Ok(page)
    }
    fn revision(&self, file: &FileId, rev: &Revision) -> aether_sync::Result<Vec<u8>> {
        self.revision_files.borrow_mut().push(file.clone());
        network(
            self.server
                .read_revision(&self.actor, &self.binding.vault_id, file, rev),
        )
    }
    fn blob(&self, id: &UploadId, hash: &Sha256, bytes: &[u8]) -> aether_sync::Result<()> {
        network(
            self.server
                .initial_blob(&self.actor, &self.binding.vault_id, id, hash, bytes),
        )
    }
    fn operation(&self, body: &str) -> aether_sync::Result<OperationResult> {
        let mut result = network(self.server.apply_json(&self.actor, body))?;
        if self.malformed.replace(false) {
            result.device_id = scalar("dev_ffffffffffffffffffffffffffffffff");
        }
        if self.lose.replace(false) {
            return Err(Error::Remote("Lost response".into()));
        }
        Ok(result)
    }
    fn check(&self) -> aether_sync::Result<()> {
        Ok(())
    }
}
fn setup(root: &std::path::Path, vault: &Vault) -> Local {
    let server = Server::open(&root.join("server")).unwrap();
    server
        .initialize_owner("fixture", "synthetic-owner-password")
        .unwrap();
    let login = server.login("fixture", "synthetic-owner-password").unwrap();
    let (owner, _) = server
        .session_actor(&login.token, Some(&login.csrf), true)
        .unwrap();
    let grant = server
        .issue_device(&owner, "Initial transfer tests")
        .unwrap();
    let actor = server.device_actor(&grant.token).unwrap();
    let id = scalar("vlt_11111111111111111111111111111111");
    let remote = server
        .create_initial_vault(&actor, &id, "Synthetic")
        .unwrap();
    let binding = Binding {
        id: aether_sync::identifier().unwrap(),
        local_path: vault.info().id,
        folder_identity: vault.directory_identity().unwrap(),
        server: "https://synthetic.example.test".into(),
        owner_id: scalar(login.identity.owner_id),
        device_id: scalar(grant.device.id),
        vault_id: id,
        epoch: scalar(remote.epoch),
        name: remote.name,
        connected: true,
    };
    Local {
        server,
        actor,
        binding,
        lose: Cell::new(false),
        edit: Cell::new(false),
        corrupt: Cell::new(false),
        expired: Cell::new(false),
        malformed: Cell::new(false),
        release_failure: Cell::new(false),
        content_calls: Cell::new(0),
        revision_files: RefCell::new(Vec::new()),
        fail_content_at: Cell::new(None),
        journal_gap: Cell::new(false),
    }
}
#[test]
fn initial_upload_survives_unknown_outcome_and_download_catches_concurrent_change() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("Local");
    std::fs::create_dir(&path).unwrap();
    let original = b"\xef\xbb\xbfSaved source\r\n";
    std::fs::write(path.join("A.md"), original).unwrap();
    std::fs::create_dir(path.join("Assets")).unwrap();
    let binary = vec![42; MAX_INLINE_BYTES as usize + 20];
    std::fs::write(path.join("Assets/data.bin"), &binary).unwrap();
    std::fs::create_dir(path.join(".aether")).unwrap();
    std::fs::write(path.join(".aether/private.json"), b"private state").unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(tmp.path(), &vault);
    let dbpath = tmp.path().join("exchange.db");
    let mut db = Store::open(&dbpath).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let job = db.capture_initial(&vault).unwrap();
    remote.lose.set(true);
    assert!(db.upload_initial(&job, &remote.binding, &remote).is_err());
    std::fs::write(path.join("A.md"), b"Newer local edit").unwrap();
    drop(db);
    let mut db = Store::open(&dbpath).unwrap();
    db.recover_sends().unwrap();
    db.retry_queue_head(&remote.binding).unwrap();
    assert_eq!(
        db.upload_initial(&job, &remote.binding, &remote).unwrap(),
        2
    );
    assert_eq!(db.pending(&remote.binding).unwrap(), 0);
    assert_eq!(db.bases(&remote.binding).unwrap().len(), 2);
    assert!(remote.server.check_integrity(false).unwrap().consistent);
    let download = db.begin_initial_download(&remote.binding).unwrap();
    remote.edit.set(true);
    let cursor = db
        .receive_initial(&download, &remote.binding, &remote)
        .unwrap();
    let published = db
        .publish_initial(&download, tmp.path(), "Downloaded", &remote)
        .unwrap();
    let states = db.initial_files(&download).unwrap();
    assert!(states
        .iter()
        .any(|file| file.bytes.as_deref() == Some(b"Concurrent server change\r\n".as_slice())));
    for file in states {
        if let FileState::Live {
            path,
            sha256,
            byte_length,
            ..
        } = file.state
        {
            let bytes = published
                .read_bytes(path.as_str(), u64::from(MAX_FILE_BYTES))
                .unwrap();
            assert_eq!(revision(&bytes), sha256.as_str());
            assert_eq!(bytes.len(), byte_length as usize);
        }
    }
    assert_eq!(
        std::fs::read(path.join("A.md")).unwrap(),
        b"Newer local edit"
    );
    assert!(!published.root().join(".aether/private.json").exists());
    assert_eq!(cursor.sequence.number(), 4);
    assert!(db
        .publish_initial(&download, tmp.path(), "Local", &remote)
        .is_err());
    assert_eq!(
        std::fs::read(path.join("A.md")).unwrap(),
        b"Newer local edit"
    );
}
#[test]
fn corrupt_and_expired_snapshots_never_publish_destination_files() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("Source");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("A.md"), b"A").unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(tmp.path(), &vault);
    let mut db = Store::open(&tmp.path().join("db")).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let upload = db.capture_initial(&vault).unwrap();
    db.upload_initial(&upload, &remote.binding, &remote)
        .unwrap();
    for expired in [false, true] {
        let job = db.begin_initial_download(&remote.binding).unwrap();
        remote.corrupt.set(!expired);
        remote.expired.set(expired);
        assert!(db.receive_initial(&job, &remote.binding, &remote).is_err());
        assert!(!tmp.path().join("Destination").exists());
        assert_eq!(std::fs::read(path.join("A.md")).unwrap(), b"A");
    }
}

#[test]
fn staged_download_resumes_after_restart_and_published_folder_recovers_atomic_binding() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("Source");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("A.md"), b"A").unwrap();
    std::fs::write(path.join("B.md"), b"B").unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(tmp.path(), &vault);
    let dbpath = tmp.path().join("exchange.db");
    let mut db = Store::open(&dbpath).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let upload = db.capture_initial(&vault).unwrap();
    db.upload_initial(&upload, &remote.binding, &remote)
        .unwrap();
    let job = db
        .begin_initial_download_to(&remote.binding, tmp.path(), "Download")
        .unwrap();
    remote.fail_content_at.set(Some(2));
    assert!(db.receive_initial(&job, &remote.binding, &remote).is_err());
    assert_eq!(remote.content_calls.get(), 2);
    assert!(!tmp.path().join("Download").exists());
    drop(db);
    let mut db = Store::open(&dbpath).unwrap();
    assert_eq!(
        db.begin_initial_download_to(&remote.binding, tmp.path(), "Download")
            .unwrap(),
        job
    );
    remote.release_failure.set(true);
    let cursor = db.receive_initial(&job, &remote.binding, &remote).unwrap();
    assert_eq!(remote.content_calls.get(), 3);
    // A lost release does not invalidate verified staged data or reset its cursor.
    assert_eq!(
        db.receive_initial(&job, &remote.binding, &remote).unwrap(),
        cursor
    );
    assert_eq!(remote.content_calls.get(), 3);
    let prepared = db
        .stage_initial(&job, tmp.path(), "Download", &remote)
        .unwrap();
    assert!(!tmp.path().join("Download").exists());
    let downloaded = prepared.finish().unwrap();
    drop(db);
    let mut db = Store::open(&dbpath).unwrap();
    assert_eq!(
        db.begin_initial_download_to(&remote.binding, tmp.path(), "Download")
            .unwrap(),
        job
    );
    assert_eq!(
        db.receive_initial(&job, &remote.binding, &remote).unwrap(),
        cursor
    );
    let recovered = db
        .stage_initial(&job, tmp.path(), "Download", &remote)
        .unwrap()
        .finish()
        .unwrap();
    assert_eq!(recovered.info().id, downloaded.info().id);
    let next = Binding {
        id: job.clone(),
        local_path: recovered.info().id,
        folder_identity: recovered.directory_identity().unwrap(),
        ..remote.binding.clone()
    };
    db.save_initial_output_intent(&job, &next).unwrap();
    // Force failure after inserting the candidate binding but before baseline/cursor commit.
    let wrong = Cursor {
        epoch: scalar("epc_ffffffffffffffffffffffffffffffff"),
        sequence: scalar("0"),
    };
    let inspect = rusqlite::Connection::open(&dbpath).unwrap();
    inspect
        .execute(
            "UPDATE initial_transfers SET cursor_json=?2 WHERE id=?1",
            rusqlite::params![job, serde_json::to_string(&wrong).unwrap()],
        )
        .unwrap();
    assert!(db
        .bind_initial_download(&job, &remote.binding, &recovered, &next)
        .is_err());
    assert!(db.binding(&recovered).unwrap().is_none());
    let partial: i64 = inspect
        .query_row(
            "SELECT count(*) FROM bases WHERE binding_id=?1",
            [&next.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(partial, 0);
    inspect
        .execute(
            "UPDATE initial_transfers SET cursor_json=?2 WHERE id=?1",
            rusqlite::params![job, serde_json::to_string(&cursor).unwrap()],
        )
        .unwrap();
    db.bind_initial_download(&job, &remote.binding, &recovered, &next)
        .unwrap();
    assert_eq!(db.binding_cursor(&next).unwrap(), Some(cursor));
    assert_eq!(db.bases(&next).unwrap().len(), 2);
    assert_eq!(
        db.begin_initial_download_to(&remote.binding, tmp.path(), "Download")
            .unwrap(),
        job
    );
    db.bind_initial_download(&job, &remote.binding, &recovered, &next)
        .unwrap();
    std::fs::write(recovered.root().join("A.md"), b"User edit after download").unwrap();
    assert!(db
        .stage_initial(&job, tmp.path(), "Download", &remote)
        .is_err());
    assert_eq!(
        std::fs::read(recovered.root().join("A.md")).unwrap(),
        b"User edit after download"
    );
    assert_eq!(std::fs::read(path.join("A.md")).unwrap(), b"A");
    std::fs::rename(recovered.root(), tmp.path().join("MovedDownload")).unwrap();
    assert_ne!(
        db.begin_initial_download_to(&remote.binding, tmp.path(), "Download")
            .unwrap(),
        job
    );
}

#[test]
fn upload_intent_and_invalid_receipt_are_recoverable_without_recapturing_newer_text() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("Source");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("A.md"), b"Captured").unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(tmp.path(), &vault);
    let dbpath = tmp.path().join("db");
    let mut db = Store::open(&dbpath).unwrap();
    let job = db
        .prepare_initial_upload(&vault, &remote.binding.server, &remote.binding.name)
        .unwrap();
    let binding = Binding {
        id: job.clone(),
        ..remote.binding.clone()
    };
    db.save_initial_binding_intent(&job, &binding).unwrap();
    drop(db);
    std::fs::write(path.join("A.md"), b"Newer saved local text").unwrap();
    let mut db = Store::open(&dbpath).unwrap();
    assert_eq!(
        db.prepare_initial_upload(&vault, &binding.server, &binding.name)
            .unwrap(),
        job
    );
    assert_eq!(
        db.initial_binding_intent(&job).unwrap(),
        Some(binding.clone())
    );
    db.bind_initial_upload(&vault, &binding, &job).unwrap();
    assert_eq!(
        db.pending_initial_upload(&binding).unwrap(),
        Some(job.clone())
    );
    remote.malformed.set(true);
    assert!(db.upload_initial(&job, &binding, &remote).is_err());
    // A rejected receipt leaves the same immutable operation claimable in this process.
    db.upload_initial(&job, &binding, &remote).unwrap();
    assert_eq!(
        db.initial_files(&job).unwrap()[0].bytes.as_deref(),
        Some(b"Captured".as_slice())
    );
    assert_eq!(db.pending(&binding).unwrap(), 0);
    assert_eq!(db.bases(&binding).unwrap().len(), 1);
    assert_eq!(
        db.binding_cursor(&binding)
            .unwrap()
            .unwrap()
            .sequence
            .number(),
        0
    );
    assert_eq!(
        std::fs::read(path.join("A.md")).unwrap(),
        b"Newer saved local text"
    );
}

#[test]
fn empty_upload_records_a_zero_cursor() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("Empty");
    std::fs::create_dir(&path).unwrap();
    let vault = Vault::open(&path).unwrap();
    let remote = setup(tmp.path(), &vault);
    let mut db = Store::open(&tmp.path().join("db")).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let job = db.capture_initial(&vault).unwrap();
    assert_eq!(
        db.upload_initial(&job, &remote.binding, &remote).unwrap(),
        0
    );
    assert_eq!(
        db.initial_cursor(&job).unwrap().unwrap().sequence.number(),
        0
    );
    assert_eq!(
        db.binding_cursor(&remote.binding)
            .unwrap()
            .unwrap()
            .sequence
            .number(),
        0
    );
}
