//! End-to-end acceptance of the actual authenticated HTTP -> store boundary.
mod browser_ui;
mod browsing;
#[cfg(target_os = "linux")]
mod enospc;
mod initial;
mod process;
mod security;
mod support;

use support::*;

#[test]
fn http_worker() -> TestResult {
    let Some(root) = std::env::var_os("AETHER_ACCEPTANCE_ROOT") else {
        return Ok(());
    };
    let control = std::path::PathBuf::from(
        std::env::var_os("AETHER_ACCEPTANCE_CONTROL").ok_or("control missing")?,
    );
    let pause = std::env::var("AETHER_ACCEPTANCE_PAUSE").ok();
    let store = std::sync::Arc::new(crate::storage::Store::open(std::path::Path::new(&root))?);
    if let Some(pause) = pause {
        let control = control.clone();
        *store.write_hook.lock().map_err(|_| crate::Error::Task)? = Some(Box::new(move |point| {
            if control.join("armed").exists() && format!("{point:?}") == pause {
                std::fs::write(control.join("paused"), b"ready")?;
                while !control.join("resume").exists() {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            }
            Ok(())
        }));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        aether_core::files::atomic_write(
            &control.join("address"),
            listener.local_addr()?.to_string().as_bytes(),
            false,
        )?;
        crate::runtime::serve_with_origin(
            store,
            listener,
            std::time::Duration::from_secs(60),
            Some(crate::config::ApiOrigin::parse(ORIGIN)?),
            std::future::pending(),
        )
        .await
    })?;
    Ok(())
}
