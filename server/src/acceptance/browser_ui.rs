//! Opt-in, isolated real-browser fixture. This worker is absent from production builds.
use super::support::*;
use std::{path::PathBuf, sync::Arc, time::Duration};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncCommand {
    id: String,
    vault_id: aether_protocol::VaultId,
    action: SyncAction,
}
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum SyncAction {
    TrimJournal,
    RotateEpoch,
    RevokeDevice { device: aether_protocol::DeviceId },
}

// Test-only local controls exercise actual persisted server transitions; no
// administrative testing endpoint is included in the shipped server.
fn sync_command(store: &crate::storage::Store, control: &std::path::Path) -> crate::Result<()> {
    let path = control.join("sync-command.json");
    if !path.exists() {
        return Ok(());
    }
    if std::fs::metadata(&path)?.len() > 4096 {
        return Err(crate::Error::Task);
    }
    let command: SyncCommand = serde_json::from_slice(&std::fs::read(&path)?)?;
    if command.id.is_empty() || command.id.len() > 64 {
        return Err(crate::Error::Task);
    }
    let _gate = store.gate.lock().map_err(|_| crate::Error::Task)?;
    let mut db = store.connection()?;
    let tx = db.transaction()?;
    let mut epoch: String = tx.query_row(
        "SELECT epoch FROM vaults WHERE id=?1",
        [command.vault_id.as_str()],
        |row| row.get(0),
    )?;
    match command.action {
        SyncAction::TrimJournal => {
            tx.execute(
                "DELETE FROM journal_events WHERE vault_id=?1",
                [command.vault_id.as_str()],
            )?;
        }
        SyncAction::RotateEpoch => {
            epoch = crate::auth::random_id("epc")?;
            tx.execute(
                "UPDATE vaults SET epoch=?2 WHERE id=?1",
                rusqlite::params![command.vault_id.as_str(), epoch],
            )?;
        }
        SyncAction::RevokeDevice { device } => {
            let changed = tx.execute("UPDATE devices SET revoked_at=1 WHERE id=?1 AND owner_id=(SELECT owner_id FROM vaults WHERE id=?2)", rusqlite::params![device.as_str(), command.vault_id.as_str()])?;
            if changed != 1 {
                return Err(crate::Error::Task);
            }
        }
    }
    tx.commit()?;
    std::fs::remove_file(path)?;
    aether_core::files::atomic_write(
        &control.join("sync-done.json"),
        &serde_json::to_vec(&serde_json::json!({"id":command.id,"epoch":epoch}))?,
        true,
    )?;
    Ok(())
}

#[test]
fn browser_ui_worker() -> TestResult {
    let Some(control) = std::env::var_os("AETHER_BROWSER_UI_CONTROL") else {
        return Ok(());
    };
    let control = PathBuf::from(control);
    let origin = crate::config::ApiOrigin::parse(&std::env::var("AETHER_BROWSER_UI_ORIGIN")?)?;
    let fixture = Fixture::new()?;
    let store = Arc::new(crate::storage::Store::open(&fixture.root)?);
    let actor = store.device_actor(&fixture.token)?;
    store.apply_json(&actor, &fixture.baseline())?;
    store.apply_json(&actor,&fixture.op(2,vec![create(4,"Guide.md",b"# Guide\n\n[[A#Before]]\n\n[Other](B.md)\n\n![[B.md]]\n\n![[image.png]]\n\n<iframe src=\"https://unavailable.example.test\"></iframe>\n")]))?;
    store.apply_json(&actor, &fixture.op(3, vec![create(5, "Board.canvas", br#"{"nodes":[{"id":"text","type":"text","text":"Canvas fixture","x":0,"y":0,"width":240,"height":180},{"id":"note","type":"file","file":"B.md","x":300,"y":0,"width":400,"height":300}],"edges":[],"extension":{"keep":true}}"#)]))?;
    let external = format!(
        "# External\n\n![External fixture]({}/external-fixture.png)\n",
        std::env::var("AETHER_BROWSER_UI_ORIGIN")?
    );
    store.apply_json(
        &actor,
        &fixture.op(4, vec![create(6, "External.md", external.as_bytes())]),
    )?;
    {
        let db = store.connection()?;
        let owner: String = db.query_row("SELECT id FROM owners", [], |row| row.get(0))?;
        db.execute(
            "INSERT INTO vaults VALUES (?1,?2,'Second vault',?3,0)",
            rusqlite::params![
                "vlt_00000000000000000000000000000002",
                owner,
                "epc_00000000000000000000000000000002"
            ],
        )?;
    }
    aether_core::vault::Vault::open(&store.layout.files)?
        .create_directory_durable("vlt_00000000000000000000000000000002")?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        aether_core::files::atomic_write(
            &control.join("address"),
            listener.local_addr()?.to_string().as_bytes(),
            false,
        )?;
        let worker = store.clone();
        let shutdown = async move {
            loop {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if control.join("stop").exists() {
                    break;
                }
                if let Err(error) = sync_command(&worker, &control) {
                    eprintln!("Isolated sync fixture control failed: {error}");
                    break;
                }
                if control.join("expire").exists() {
                    // This control directory belongs only to the fixture's parent test.
                    let result = (|| -> crate::Result<()> {
                        let _gate = worker.gate.lock().map_err(|_| crate::Error::Task)?;
                        worker
                            .connection()?
                            .execute("UPDATE browser_sessions SET last_seen_at=0", [])?;
                        std::fs::remove_file(control.join("expire"))?;
                        std::fs::write(control.join("expired"), b"ready")?;
                        Ok(())
                    })();
                    if result.is_err() {
                        break;
                    }
                }
            }
        };
        crate::runtime::serve_with_origin(
            store,
            listener,
            Duration::from_secs(60),
            Some(origin),
            shutdown,
        )
        .await
    })?;
    Ok(())
}
