//! Desktop-owned transport and OS credential adapters. No secret crosses the IPC response.
pub(crate) mod cancellation;
pub(crate) mod conflicts;
mod credentials;
mod http;
pub(crate) mod initial;
pub(crate) mod namespace;
pub(crate) mod note;
pub(crate) mod queue;
pub(crate) mod reconcile;
pub(crate) mod scanning;
mod status;
mod transfer_http;
use super::{blocking, AppState};
use aether_core::{vault::Vault, Error, Result};
use aether_protocol::VaultId;
use aether_sync::{Binding, Store};
use serde::Serialize;
use tauri::State;
use zeroize::Zeroizing;

fn exchange(error: aether_sync::Error) -> Error {
    Error::Io(match error {
        aether_sync::Error::Bound => "Эта папка уже подключена. Сначала отключите её от сервера.",
        _ => "Не удалось сохранить данные подключения. Проверьте доступ к папке данных приложения.",
    }.into())
}
pub(crate) fn store(state: &AppState) -> Result<Store> {
    let parent = state.settings_path.parent().ok_or(Error::NoVault)?;
    Store::open(&parent.join("sync/exchange.sqlite3")).map_err(exchange)
}
pub(crate) fn save_local_note(
    state: &AppState,
    vault: &Vault,
    path: &str,
    content: &str,
    expected: &str,
) -> Result<aether_sync::saves::SaveOutcome> {
    let database = state
        .settings_path
        .parent()
        .ok_or(Error::NoVault)?
        .join("sync/exchange.sqlite3");
    if !Store::tracks_note(&database, vault, path).map_err(exchange)? {
        return Ok(aether_sync::saves::SaveOutcome {
            revision: vault.save_note(path, content, expected)?,
            sync_warning: false,
        });
    }
    store(state)?
        .save_note(vault, path, content, expected)
        .map_err(|error| match error {
            aether_sync::Error::Core(error) => error,
            other => exchange(other),
        })
}
fn active(state: &AppState, id: &str) -> Result<Vault> {
    let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
    let session = guard.as_ref().ok_or(Error::NoVault)?;
    if session.vault.info().id != id {
        return Err(Error::NoVault);
    }
    Ok(session.vault.clone())
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    phase: status::ConnectionPhase,
    connection_failure: Option<aether_sync::queue::FailureKind>,
    reconciliation: Option<aether_sync::reconcile::ReconciliationProgress>,
    binding: Option<Binding>,
    pending: u64,
    credential_available: bool,
    initial_upload_pending: bool,
    queue: Option<aether_sync::queue::QueueStatus>,
    scan: Option<aether_sync::reconcile::Scan>,
    scan_error: bool,
}

#[tauri::command]
pub async fn sync_status(state: State<'_, AppState>, vault_id: String) -> Result<Status> {
    let state = state.inner().clone();
    let expected = initial::generation(&state, &vault_id)?;
    blocking(move || {
        let vault = active(&state, &vault_id)?;
        let db = store(&state)?;
        let binding = db.binding(&vault).map_err(exchange)?;
        let pending = binding
            .as_ref()
            .map(|b| Ok::<u64, aether_sync::Error>(db.pending(b)? + db.unsubmitted_saves(b)?))
            .transpose()
            .map_err(exchange)?
            .unwrap_or(0);
        let credential_available = binding
            .as_ref()
            .is_some_and(|b| credentials::get(&b.id).is_ok());
        let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.generation != expected {
            return Err(Error::NoVault);
        }
        let queue = binding
            .as_ref()
            .map(|b| db.queue_status(b))
            .transpose()
            .map_err(exchange)?;
        let reconciliation = binding
            .as_ref()
            .map(|b| db.latest_reconciliation_progress(b))
            .transpose()
            .map_err(exchange)?
            .flatten();
        let failure = binding
            .as_ref()
            .map(|b| db.connection_failure(b))
            .transpose()
            .map_err(exchange)?
            .flatten()
            .or_else(|| {
                queue
                    .as_ref()
                    .and_then(|queue| queue.head.as_ref())
                    .and_then(|head| head.failure)
            });
        let conflicts = binding
            .as_ref()
            .map(|b| db.has_note_conflicts(b))
            .transpose()
            .map_err(exchange)?
            .unwrap_or(false)
            || queue.as_ref().is_some_and(|queue| queue.held > 0)
            || reconciliation
                .as_ref()
                .is_some_and(|progress| !progress.issues.is_empty());
        let phase = status::phase(status::PhaseState {
            connected: binding.is_some(),
            active: session.requests.active().map_err(exchange)?,
            paused: queue.as_ref().is_some_and(|queue| queue.paused),
            credential: credential_available,
            failure,
            conflicts,
            error: session.scan_error
                || reconciliation
                    .as_ref()
                    .is_some_and(|progress| !progress.complete),
        });
        Ok(Status {
            phase,
            connection_failure: failure,
            reconciliation,
            scan: session
                .scan
                .as_ref()
                .filter(|scan| scan.binding.as_ref() == binding.as_ref())
                .cloned(),
            scan_error: session.scan_error,
            queue,
            initial_upload_pending: binding
                .as_ref()
                .map(|b| db.pending_initial_upload(b))
                .transpose()
                .map_err(exchange)?
                .flatten()
                .is_some(),
            binding,
            pending,
            credential_available,
        })
    })
    .await
}

#[tauri::command]
pub async fn sync_saved_login(server: String, username: String) -> Result<bool> {
    blocking(move || Ok(credentials::owner_get(&server, &username)?.is_some())).await
}
#[tauri::command]
pub async fn sync_forget_login(server: String, username: String) -> Result<()> {
    blocking(move || credentials::owner_delete(&server, &username)).await
}
#[tauri::command]
pub async fn sync_vaults(
    server: String,
    username: String,
    password: String,
    remember_password: Option<bool>,
) -> Result<Vec<http::RemoteVault>> {
    let password = Zeroizing::new(password);
    blocking(move || {
        let session = http::Session::login_saved(
            &server,
            &username,
            &password,
            remember_password.unwrap_or(false),
        )?;
        let result = session.vaults();
        let logout = session.logout();
        let rows = result?;
        logout?;
        Ok(rows)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionOutcome {
    warning: Option<String>,
}

#[tauri::command]
// Keep the existing flat IPC contract; the optional flag adds no unchecked input.
#[allow(clippy::too_many_arguments)]
pub async fn sync_connect(
    state: State<'_, AppState>,
    vault_id: String,
    server: String,
    username: String,
    password: String,
    remember_password: Option<bool>,
    remote_vault: VaultId,
    label: String,
) -> Result<ConnectionOutcome> {
    let state = state.inner().clone();
    let password = Zeroizing::new(password);
    // Capture before waiting for credentials/network so A -> B -> A cannot reuse this action.
    let generation = {
        let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.vault.info().id != vault_id {
            return Err(Error::NoVault);
        }
        session.generation
    };
    blocking(move || {
        let _gate=state.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let vault=active(&state,&vault_id)?;
        let mut db=store(&state)?;
        if db.binding(&vault).map_err(exchange)?.is_some() { return Err(exchange(aether_sync::Error::Bound)); }
        let server=http::address(&server)?;
        let id=aether_sync::identifier().map_err(exchange)?;
        let folder_identity=vault.directory_identity()?;
        let session=http::Session::login_saved(&server,&username,&password,remember_password.unwrap_or(false))?;
        let result=(|| {
            let grant=session.register(&remote_vault,&label)?;
            let binding=Binding {
                id, local_path:vault.info().id,
                folder_identity, server,
                owner_id:grant.owner,device_id:grant.device.clone(),vault_id:grant.vault.id,
                epoch:grant.vault.epoch,name:grant.vault.name,connected:true,
            };
            let persist=(|| {
                credentials::put(&binding.id,&grant.token)?;
                if *credentials::get(&binding.id)? != *grant.token {
                    return Err(Error::Io("Не удалось проверить сохранённый секрет устройства.".into()));
                }
                let guard=state.vault.lock().map_err(|_| Error::NoVault)?;
                let current=guard.as_ref().ok_or(Error::NoVault)?;
                if current.vault.info().id != vault_id || current.generation != generation { return Err(Error::NoVault); }
                db.bind(&current.vault,&binding).map_err(exchange)?;
                current.requests.resume().map_err(exchange)
            })();
            if let Err(error)=persist {
                let revoked=session.revoke(&grant.device);
                let removed=credentials::delete(&binding.id);
                if revoked.is_err() || removed.is_err() {
                    return Err(Error::Io("Подключение не завершено. Проверьте список устройств на сервере и отзовите незавершённое подключение.".into()));
                }
                return Err(error);
            }
            Ok(())
        })();
        let logout=session.logout();
        result?;
        Ok(ConnectionOutcome { warning: logout.err().map(|_| "Подключение сохранено. Временная сессия входа не завершена и истечёт автоматически.".into()) })
    }).await
}

#[tauri::command]
pub async fn sync_disconnect(state: State<'_, AppState>, vault_id: String) -> Result<()> {
    let state = state.inner().clone();
    let (generation, binding) = {
        let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.vault.info().id != vault_id {
            return Err(Error::NoVault);
        }
        // A failed credential removal/disconnect must leave a visible,
        // recoverable pause rather than a silently cancelled active binding.
        let db = store(&state)?;
        let Some(binding) = db.binding(&session.vault).map_err(exchange)? else {
            return Ok(());
        };
        db.pause_queue(&binding, true).map_err(exchange)?;
        session.requests.cancel();
        (session.generation, binding)
    };
    blocking(move || {
        let _gate = state.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.vault.info().id != vault_id || session.generation != generation {
            return Err(Error::NoVault);
        }
        let mut db = store(&state)?;
        // Never reselect by path after waiting: that path may now hold another folder.
        db.require_saved_binding(&binding).map_err(exchange)?;
        credentials::delete(&binding.id)?;
        db.disconnect(&binding).map_err(exchange)?;
        Ok(())
    })
    .await
}
