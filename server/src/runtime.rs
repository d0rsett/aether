use crate::{storage::Store, Result};
use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use serde_json::{json, Value};
use std::{
    future::Future,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{net::TcpListener, sync::watch};

async fn health() -> Json<Value> {
    Json(
        json!({"status":"ok","service":"aether-server","protocolVersion":aether_protocol::PROTOCOL_VERSION}),
    )
}
async fn ready(State(status): State<Arc<AtomicU8>>) -> (StatusCode, Json<Value>) {
    match status.load(Ordering::Acquire) {
        0 => (StatusCode::OK, Json(json!({"status":"ready"}))),
        1 => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"blocked","code":"storage_integrity"})),
        ),
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"status":"unavailable","code":"storage_unavailable"})),
        ),
    }
}

pub async fn serve(
    store: Arc<Store>,
    listener: TcpListener,
    interval: Duration,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<()> {
    serve_with_origin(store, listener, interval, None, shutdown).await
}

pub async fn serve_with_origin(
    store: Arc<Store>,
    listener: TcpListener,
    interval: Duration,
    origin: Option<crate::config::ApiOrigin>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<()> {
    if origin.is_some() && !listener.local_addr()?.ip().is_loopback() {
        return Err(crate::Error::Configuration(
            "The HTTP API backend must bind loopback behind an HTTPS reverse proxy".into(),
        ));
    }
    store.require_owner()?;
    let initial = {
        let store = store.clone();
        tokio::task::spawn_blocking(move || store.check_integrity(false))
            .await
            .map_err(|_| crate::Error::Task)??
    };
    let status = Arc::new(AtomicU8::new(u8::from(initial.blocked)));
    let mut app = Router::new()
        .route("/health", get(health))
        .route("/ready", get(ready))
        .with_state(status.clone());
    let api = origin
        .map(|origin| crate::http::Api::new(store.clone(), origin))
        .transpose()?;
    if let Some(api) = &api {
        app = app.merge(api.router.clone());
    }
    let diagnostic = match &api {
        Some(api) => api.diagnostics(),
        None => crate::http::audit::Audit::new()?,
    };
    let (stop, mut stopped) = watch::channel(false);
    let audit = tokio::spawn(async move {
        let mut tick = tokio::time::interval(interval);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                _ = tick.tick() => {
                    let store=store.clone();
                    let checked = tokio::task::spawn_blocking(move|| {
                        store.maintain_temporary_content()?;
                        store.check_integrity(false)
                    }).await;
                    let next = match checked { Ok(Ok(report)) => u8::from(report.blocked), _ => 2 };
                    let previous = status.swap(next,Ordering::AcqRel);
                    if next != previous { diagnostic.event("system".into(),if next==0 {200}else{503},"storage_readiness_changed"); }
                }
            }
        }
    });
    let (drain, mut draining) = watch::channel(false);
    let (force, forced) = watch::channel(false);
    let mut http = Box::pin(std::future::IntoFuture::into_future(
        axum::serve(crate::transport::Listener::new(listener, forced), app).with_graceful_shutdown(
            async move {
                let _ = draining.changed().await;
            },
        ),
    ));
    tokio::pin!(shutdown);
    let result = tokio::select! {
        result = &mut http => result,
        _ = &mut shutdown => {
            if let Some(api)=&api { api.stop(); }
            let _ = drain.send(true);
            // HTTP waiting can time out; admitted blocking use cases must drain
            // separately before releasing the data-directory writer lock.
            match tokio::time::timeout(Duration::from_secs(10),&mut http).await { Ok(result) => result, Err(_) => {
                let _=force.send(true);
                (&mut http).await
            } }
        }
    };
    let _ = force.send(true);
    if let Some(api) = &api {
        api.stop();
    }
    let _ = stop.send(true);
    audit.await.map_err(|_| crate::Error::Task)?;
    if let Some(api) = &api {
        api.stop();
        api.drain().await?;
    }
    result?;
    Ok(())
}

pub async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! { result=tokio::signal::ctrl_c()=>result?, _=terminate.recv()=>{} }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}
