//! Opt-in, isolated real-browser fixture. This worker is absent from production builds.
use super::support::*;
use std::{path::PathBuf, sync::Arc, time::Duration};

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
    store.apply_json(&actor,&fixture.op(2,vec![create(4,"Guide.md",b"# Guide\n\n[[A#Before]]\n\n[Other](B.md)\n\n![[image.png]]\n\n<iframe src=\"https://unavailable.example.test\"></iframe>\n")]))?;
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
