use super::{
    active, blocking, credentials, exchange, http, store, transfer_http::TransferClient, AppState,
};
use aether_core::{settings::Settings, vault::Vault, Error, Result};
use aether_protocol::VaultId;
use aether_sync::{Binding, Store};
use serde::Serialize;
use std::path::PathBuf;
use tauri::State;
use zeroize::Zeroizing;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialResult {
    files: u32,
    path: Option<String>,
    warning: Option<String>,
}
fn transfer(error: aether_sync::Error) -> Error {
    match error{
        aether_sync::Error::Remote(message)=>Error::Io(message),
        aether_sync::Error::SnapshotExpired=>Error::Io("Срок действия снимка истёк. Повторите скачивание в новую папку.".into()),
        aether_sync::Error::Core(aether_core::Error::AlreadyExists)=>Error::Io("Папка уже существует. Выберите другое имя; объединение хранилищ не выполняется.".into()),
        _=>Error::Io("Начальная передача не завершена. Существующие файлы сохранены. Проверьте свободное место и повторите действие.".into()),
    }
}
pub(super) fn generation(state: &AppState, id: &str) -> Result<u64> {
    let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
    let current = guard.as_ref().ok_or(Error::NoVault)?;
    if current.vault.info().id != id {
        return Err(Error::NoVault);
    }
    Ok(current.generation)
}
fn check(state: &AppState, id: &str, expected: u64) -> Result<()> {
    if generation(state, id)? != expected {
        return Err(Error::NoVault);
    }
    Ok(())
}
fn send_capture(
    state: &AppState,
    db: &mut Store,
    binding: &Binding,
    id: &str,
    expected: u64,
    warning: Option<String>,
) -> Result<InitialResult> {
    let token = credentials::get(&binding.id)?;
    let remote =
        TransferClient::new(state.clone(), binding.clone(), token, expected).map_err(transfer)?;
    let files = db.upload_initial(id, binding, &remote).map_err(transfer)?;
    Ok(InitialResult {
        files,
        path: None,
        warning,
    })
}
fn commit_upload(
    state: &AppState,
    db: &mut Store,
    source: &Vault,
    binding: &Binding,
    id: &str,
    expected: u64,
) -> Result<()> {
    let guard = state.vault.lock().map_err(|_| Error::NoVault)?;
    let current = guard.as_ref().ok_or(Error::NoVault)?;
    if current.generation != expected || current.vault.info().id != source.info().id {
        return Err(Error::NoVault);
    }
    db.bind_initial_upload(source, binding, id)
        .map_err(transfer)?;
    current.requests.resume().map_err(transfer)
}
#[tauri::command]
// Keep the existing flat IPC contract; the optional flag adds no unchecked input.
#[allow(clippy::too_many_arguments)]
pub async fn sync_initial_upload(
    state: State<'_, AppState>,
    vault_id: String,
    server: String,
    username: String,
    password: String,
    remember_password: Option<bool>,
    label: String,
    name: String,
) -> Result<InitialResult> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    let password = Zeroizing::new(password);
    blocking(move||{
        let _gate=app.sync_gate.lock().map_err(|_|Error::NoVault)?;check(&app,&vault_id,expected)?;
        let server=http::address(&server)?;
        if name.trim().is_empty()||name.len()>256{return Err(Error::Io("Укажите название нового серверного хранилища.".into()));}
        let source=active(&app,&vault_id)?;let mut db=store(&app)?;
        if db.binding(&source).map_err(exchange)?.is_some(){return Err(exchange(aether_sync::Error::Bound));}
        // Both the capture and deterministic target ID survive a pre-binding failure.
        let job=db.prepare_initial_upload(&source,&server,&name).map_err(transfer)?;
        if let Some(binding)=db.initial_binding_intent(&job).map_err(transfer)?{
            if let Some(secret)=credentials::maybe_get(&binding.id)?{
                if http::verify_device(&server,&secret,&binding.owner_id,&binding.device_id)?{
                    commit_upload(&app,&mut db,&source,&binding,&job,expected)?;
                    return send_capture(&app,&mut db,&binding,&job,expected,None);
                }
            }
        }
        check(&app,&vault_id,expected)?;
        let target:VaultId=format!("vlt_{job}").try_into().map_err(|_|Error::NoVault)?;
        let session=http::Session::login_saved(&server,&username,&password,remember_password.unwrap_or(false))?;
        let connect=(||{
            session.create_vault(&target,&name)?;
            if let Some(previous)=db.initial_binding_intent(&job).map_err(transfer)?{session.revoke(&previous.device_id)?;}
            let grant=session.register(&target,&label)?;
            let binding=Binding{id:job.clone(),local_path:source.info().id,folder_identity:source.directory_identity()?,server:server.clone(),owner_id:grant.owner,device_id:grant.device,vault_id:grant.vault.id,epoch:grant.vault.epoch,name:grant.vault.name,connected:true};
            // Store only nonsecret recovery metadata before touching system credentials.
            db.save_initial_binding_intent(&job,&binding).map_err(transfer)?;
            credentials::put(&binding.id,&grant.token)?;
            if *credentials::get(&binding.id)?!=*grant.token{return Err(Error::Io("Не удалось проверить сохранённый секрет устройства.".into()));}
            commit_upload(&app,&mut db,&source,&binding,&job,expected)?;Ok(binding)
        })();
        let logout=session.logout();
        let binding=connect?;
        let warning=logout.err().map(|_|"Подключение сохранено. Временная сессия входа не завершена и истечёт автоматически.".into());
        send_capture(&app,&mut db,&binding,&job,expected,warning)
    }).await
}
#[tauri::command]
pub async fn sync_initial_retry(
    state: State<'_, AppState>,
    vault_id: String,
) -> Result<InitialResult> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        check(&app, &vault_id, expected)?;
        let vault = active(&app, &vault_id)?;
        let mut db = store(&app)?;
        let binding = db
            .binding(&vault)
            .map_err(exchange)?
            .ok_or(Error::NoVault)?;
        let job = db
            .pending_initial_upload(&binding)
            .map_err(transfer)?
            .ok_or(Error::NoVault)?;
        send_capture(&app, &mut db, &binding, &job, expected, None)
    })
    .await
}
#[tauri::command]
pub async fn sync_initial_download(
    state: State<'_, AppState>,
    vault_id: String,
    parent: String,
    name: String,
) -> Result<InitialResult> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move||{
        let _gate=app.sync_gate.lock().map_err(|_|Error::NoVault)?;check(&app,&vault_id,expected)?;
        let source=active(&app,&vault_id)?;let mut db=store(&app)?;
        let binding=db.binding(&source).map_err(exchange)?.ok_or(Error::NoVault)?;
        let token=credentials::get(&binding.id)?;let copied_token=Zeroizing::new(token.to_string());
        let remote=TransferClient::new(app.clone(),binding.clone(),token,expected).map_err(transfer)?;
        let parent=PathBuf::from(parent);
        let job=db.begin_initial_download_to(&binding,&parent,&name).map_err(transfer)?;
        db.receive_initial(&job,&binding,&remote).map_err(transfer)?;
        let prepared=db.stage_initial(&job,&parent,&name,&remote).map_err(transfer)?;
        let files=db.initial_count(&job).map_err(transfer)?;
        // Only the final directory publication and metadata commit hold the active-vault guard.
        let guard=app.vault.lock().map_err(|_|Error::NoVault)?;let current=guard.as_ref().ok_or(Error::NoVault)?;
        if current.generation!=expected||current.vault.info().id!=vault_id{return Err(Error::NoVault);}
        remote.check_cancelled().map_err(transfer)?;
        let destination=prepared.finish().map_err(transfer)?;
        let next=Binding{id:job.clone(),local_path:destination.info().id,folder_identity:destination.directory_identity()?,..binding.clone()};
        let path=next.local_path.clone();
        db.save_initial_output_intent(&job,&next).map_err(transfer)?;
        credentials::put(&next.id,&copied_token)?;
        db.bind_initial_download(&job,&binding,&destination,&next).map_err(transfer)?;
        let mut settings=Settings::load(&app.settings_path)?;
        settings.register_recent(&path);
        let warning=settings.save(&app.settings_path).err().map(|_|"Файлы скачаны и подключены, но список недавних хранилищ не сохранён. Откройте новую папку через выбор хранилища.".into());
        Ok(InitialResult{files,path:Some(path),warning})
    }).await
}
