//! Opt-in, deterministic storage/sync baseline; no network or renderer is involved.
use super::*;
use std::{fs, path::Path, time::Instant};

fn database_bytes(path: &Path) -> u64 {
    ["", "-wal", "-shm"]
        .iter()
        .map(
            |suffix| match fs::metadata(format!("{}{suffix}", path.display())) {
                Ok(metadata) => metadata.len(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
                Err(error) => panic!("database size: {error}"),
            },
        )
        .sum()
}

#[cfg(windows)]
fn memory() -> serde_json::Value {
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!("Get-Process -Id {} | Select-Object WorkingSet64,PeakWorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress", std::process::id()),
        ])
        .output()
        .expect("Windows process memory query");
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).expect("process memory JSON")
}
#[cfg(not(windows))]
fn memory() -> serde_json::Value {
    serde_json::Value::Null
}

#[test]
#[ignore = "explicit large-vault measurement; see docs/server-sync-validation.md"]
fn large_vault_transfer_and_queue_baseline() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("Source");
    fs::create_dir(&source).unwrap();
    for folder in 0..64 {
        fs::create_dir(source.join(format!("Notes{folder:02}"))).unwrap();
    }
    for folder in 0..16 {
        fs::create_dir(source.join(format!("Assets{folder:02}"))).unwrap();
    }
    fs::create_dir_all(source.join("Пустая/Empty")).unwrap();
    for n in 0..2048 {
        let mut bytes = format!("\u{feff}# Note {n:04}\r\n[[Notes00/Note0000]]\r\n").into_bytes();
        bytes.resize(1024, b'x');
        fs::write(
            source.join(format!("Notes{:02}/Note{n:04}.md", n / 32)),
            bytes,
        )
        .unwrap();
    }
    for n in 0..512 {
        let bytes: Vec<u8> = (0..16384).map(|i| ((i + n) % 251) as u8).collect();
        fs::write(
            source.join(format!("Assets{:02}/Asset{n:04}.bin", n / 32)),
            bytes,
        )
        .unwrap();
    }
    fs::write(source.join("Board.canvas"), br#"{"nodes":[],"edges":[]}"#).unwrap();
    fs::write(source.join("aether.settings.json"), br#"{"schemaVersion":1,"attachmentFolderPath":"Assets00","newLinkFormat":"shortest","useMarkdownLinks":false}"#).unwrap();
    let vault = Vault::open(&source).unwrap();
    let inventory = vault.transfer_inventory().unwrap();
    let remote = setup(tmp.path(), &vault);
    let dbpath = tmp.path().join("exchange.db");
    let mut db = Store::open(&dbpath).unwrap();
    db.bind(&vault, &remote.binding).unwrap();
    let started = Instant::now();
    let job = db.capture_initial(&vault).unwrap();
    let capture_ms = started.elapsed().as_millis();
    eprintln!("large-vault: captured");
    let started = Instant::now();
    let uploaded_files = db.upload_initial(&job, &remote.binding, &remote).unwrap();
    let upload_ms = started.elapsed().as_millis();
    assert_eq!(uploaded_files, 2562);
    eprintln!("large-vault: uploaded {uploaded_files} files");
    let started = Instant::now();
    let download = db.begin_initial_download(&remote.binding).unwrap();
    db.receive_initial(&download, &remote.binding, &remote)
        .unwrap();
    let receive_ms = started.elapsed().as_millis();
    let started = Instant::now();
    let published = db
        .publish_initial(&download, tmp.path(), "Downloaded", &remote)
        .unwrap();
    let publish_ms = started.elapsed().as_millis();
    assert_eq!(inventory, published.transfer_inventory().unwrap());
    assert_eq!(inventory, vault.transfer_inventory().unwrap());
    assert_eq!(
        aether_core::portable_settings::load(&published)
            .unwrap()
            .settings,
        aether_core::portable_settings::load(&vault)
            .unwrap()
            .settings
    );

    // Measure saved-to-confirmed latency, including time behind preceding saves.
    let mut saved = Vec::new();
    for n in 0..8 {
        let path = format!("Notes00/Note{n:04}.md");
        let base = vault.read_note(&path).unwrap();
        db.save_note(
            &vault,
            &path,
            &format!("Queued edit {n}\r\n"),
            &base.revision,
        )
        .unwrap();
        saved.push(Instant::now());
    }
    let mut latency_ms = Vec::new();
    for saved_at in saved {
        let queued = db.enqueue_next_save(&remote.binding).unwrap().unwrap();
        let claimed = db.claim(&remote.binding).unwrap().unwrap();
        assert_eq!(claimed, queued);
        let receipt = remote.operation(&claimed.body).unwrap();
        assert!(matches!(
            receipt.outcome,
            OperationOutcome::Committed { .. }
        ));
        db.receipt(&remote.binding, &receipt).unwrap();
        latency_ms.push(saved_at.elapsed().as_millis());
    }
    assert!(db.enqueue_next_save(&remote.binding).unwrap().is_none());
    assert_eq!(db.pending(&remote.binding).unwrap(), 0);
    for n in 0..8 {
        let path = format!("Notes00/Note{n:04}.md");
        let base = db.note_base(&remote.binding, &path).unwrap();
        let server_file = remote
            .server
            .read_file(&remote.actor, &remote.binding.vault_id, base.file.file_id())
            .unwrap();
        assert_eq!(
            server_file.bytes,
            vault.read_note(&path).unwrap().content.as_bytes()
        );
    }
    assert!(remote.server.check_integrity(false).unwrap().consistent);
    let server_path = tmp.path().join("server/metadata/server.sqlite");
    let sql = rusqlite::Connection::open(&server_path).unwrap();
    let (events, journal_bytes): (i64, i64) = sql
        .query_row(
            "SELECT count(*),coalesce(sum(length(CAST(event_json AS BLOB))),0) FROM journal_events",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let report = serde_json::json!({
        "fixture": "stage-7.4-v1", "notes": 2048, "attachments": 512,
        "attachmentBytes": 8388608, "noteBytes": 2097152,
        "captureMs": capture_ms, "uploadMs": upload_ms, "receiveMs": receive_ms,
        "publishMs": publish_ms, "uploadedFiles": uploaded_files,
        "initialJournalGroups": events - 8,
        "savedToConfirmedMs": latency_ms, "journalEvents": events,
        "journalJsonBytes": journal_bytes, "serverSqliteIncludingSidecarsBytes": database_bytes(&server_path),
        "clientSqliteIncludingSidecarsBytes": database_bytes(&dbpath), "memory": memory(),
        "os": std::env::consts::OS, "arch": std::env::consts::ARCH,
        "transport": "in-process real server and sync stores; excludes HTTP/TLS/UI"
    });
    println!(
        "STAGE_7_4_RESULT {}",
        serde_json::to_string(&report).unwrap()
    );
}
