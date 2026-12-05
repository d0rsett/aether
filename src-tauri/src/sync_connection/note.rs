use super::{
    blocking, credentials, exchange, initial::generation, store, transfer_http::TransferClient,
    AppState,
};
use aether_core::{files::Note, vault::Vault, Error, Result};
use aether_protocol::*;
use aether_sync::{initial::Remote, notes::NoteConflict, Binding, Store};
use serde::Serialize;
use tauri::State;

pub(super) fn failure(error: aether_sync::Error) -> Error {
    match error {
        aether_sync::Error::Core(error)=>error,
        aether_sync::Error::Remote(message)=>Error::Io(message),
        aether_sync::Error::Transport { kind, .. } => Error::Io(super::queue::failure_message(kind).into()),
        _=>Error::Io("Обмен заметкой не завершён. Ваши версии сохранены; проверьте подключение и повторите действие.".into()),
    }
}
pub(super) fn current<T>(
    app: &AppState,
    id: &str,
    expected: u64,
    work: impl FnOnce(&Vault) -> Result<T>,
) -> Result<T> {
    let guard = app.vault.lock().map_err(|_| Error::NoVault)?;
    let session = guard.as_ref().ok_or(Error::NoVault)?;
    if session.generation != expected || session.vault.info().id != id {
        return Err(Error::NoVault);
    }
    work(&session.vault)
}
pub(super) fn binding(app: &AppState, db: &Store, id: &str, expected: u64) -> Result<Binding> {
    current(app, id, expected, |vault| {
        db.binding(vault).map_err(exchange)?.ok_or(Error::Io("Эта заметка ещё не подключена к обмену. Сначала выполните начальную передачу хранилища.".into()))
    })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteExchange {
    note: Note,
    conflicts: Vec<NoteConflict>,
    applied: Vec<String>,
    warning: Option<String>,
}
pub(super) fn result(
    app: &AppState,
    db: &Store,
    binding: &Binding,
    generation: u64,
    path: &str,
    applied: Vec<String>,
    warning: Option<String>,
) -> Result<NoteExchange> {
    current(app, &binding.local_path, generation, |vault| {
        Ok(NoteExchange {
            note: vault.read_note(path)?,
            conflicts: db.note_conflicts(binding, path).map_err(failure)?,
            applied,
            warning,
        })
    })
}
fn finish(
    app: &AppState,
    db: &Store,
    binding: &Binding,
    generation: u64,
    path: &str,
    mut applied: Vec<String>,
    progress: Result<Option<String>>,
) -> Result<NoteExchange> {
    let warning = match progress {
        Ok(warning) => warning,
        Err(error) => {
            current(app, &binding.local_path, generation, |vault| {
                let disk = vault.read_note(path)?;
                for id in db.pending_note_updates(binding, path).map_err(failure)? {
                    let version = db.note_versions(binding, &id).map_err(failure)?;
                    if version
                        .server_bytes
                        .as_deref()
                        .is_some_and(|bytes| aether_core::files::revision(bytes) == disk.revision)
                    {
                        applied.push(id);
                    }
                }
                Ok(())
            })?;
            if applied.is_empty() {
                return Err(error);
            }
            Some("Часть изменений получена. Обмен прерван; версии сохранены, повторите действие для продолжения.".into())
        }
    };
    result(app, db, binding, generation, path, applied, warning)
}
fn queue_warning(db: &Store, binding: &Binding) -> Result<Option<String>> {
    let status = db.queue_status(binding).map_err(failure)?;
    Ok(Some(match status.head.and_then(|head| head.failure) {
        Some(kind) => super::queue::failure_message(kind).to_owned(),
        None => "В очереди остаются неподтверждённые изменения. Разрешите конфликт или выполните обмен предыдущей заметкой.".into(),
    }))
}
fn send(
    db: &mut Store,
    binding: &Binding,
    path: &str,
    remote: &impl Remote,
) -> Result<Option<String>> {
    while let Some(next) = db.enqueue_next_note_save(binding, path).map_err(failure)? {
        let Some(queued) = db
            .claim_exact(binding, &next.operation_id)
            .map_err(failure)?
        else {
            return queue_warning(db, binding);
        };
        let request = (|| {
            let envelope = decode_json(&queued.body).map_err(|_| aether_sync::Error::Invalid)?;
            let Message::Operation(operation) = envelope.message else {
                return Err(aether_sync::Error::Invalid);
            };
            for change in operation.changes {
                if let Change::Update {
                    content:
                        Content::Upload {
                            upload_id,
                            sha256,
                            byte_length,
                        },
                    ..
                } = change
                {
                    let bytes = db
                        .saved_upload_bytes(binding, &queued.operation_id)?
                        .ok_or(aether_sync::Error::Invalid)?;
                    if bytes.len() != byte_length as usize
                        || aether_core::files::revision(&bytes) != sha256.as_str()
                    {
                        return Err(aether_sync::Error::Invalid);
                    }
                    remote.blob(&upload_id, &sha256, &bytes)?;
                }
            }
            let receipt = remote.operation(&queued.body)?;
            db.receipt(binding, &receipt)?;
            Ok(matches!(
                receipt.outcome,
                OperationOutcome::Committed { .. }
            ))
        })();
        match request {
            Ok(true) => {}
            Ok(false) if db.pending(binding).map_err(failure)? == 0 => {}
            Ok(false) => return queue_warning(db, binding),
            Err(error) => {
                db.record_transport_failure(binding, &queued.operation_id, &error)
                    .map_err(failure)?;
                return Err(failure(error));
            }
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn sync_note(
    state: State<'_, AppState>,
    vault_id: String,
    path: String,
    draft: Option<String>,
) -> Result<NoteExchange> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let mut db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        if !db
            .note_conflicts(&binding, &path)
            .map_err(failure)?
            .is_empty()
        {
            current(&app, &vault_id, expected, |vault| {
                db.recover_local_saves(vault, &binding).map_err(failure)?;
                db.recover_local_resolutions(vault, &binding, &path)
                    .map_err(failure)
            })?;
            if !db
                .note_conflicts(&binding, &path)
                .map_err(failure)?
                .is_empty()
                && (db.queue_status(&binding).map_err(failure)?.paused
                    || matches!(
                        db.note_base(&binding, &path),
                        Err(aether_sync::Error::Binding)
                    ))
            {
                return result(&app, &db, &binding, expected, &path, Vec::new(), None);
            }
        }
        if db.queue_status(&binding).map_err(failure)?.paused {
            return Err(Error::Io(
                "Обмен приостановлен. Возобновите очередь в настройках подключения.".into(),
            ));
        }
        if db
            .pending_initial_upload(&binding)
            .map_err(failure)?
            .is_some()
        {
            return Err(Error::Io(
                "Сначала завершите начальную передачу хранилища.".into(),
            ));
        }
        let remote = TransferClient::new(
            app.clone(),
            binding.clone(),
            credentials::get(&binding.id)?,
            expected,
        )
        .map_err(failure)?;
        let mut applied = Vec::new();
        let progress = (|| -> Result<Option<String>> {
            current(&app, &vault_id, expected, |vault| {
                remote.check_cancelled().map_err(failure)?;
                db.recover_local_saves(vault, &binding).map_err(failure)?;
                db.recover_local_resolutions(vault, &binding, &path)
                    .map_err(failure)?;
                for id in db.pending_note_updates(&binding, &path).map_err(failure)? {
                    if db
                        .apply_retained_note(vault, &binding, &id, draft.as_deref())
                        .map_err(failure)?
                    {
                        applied.push(id);
                    }
                }
                Ok(())
            })?;
            let base = db.note_base(&binding, &path).map_err(failure)?;
            let uncertain = db.uncertain_note_ids(&binding, &path).map_err(failure)?;
            if !uncertain.is_empty() {
                let FileState::Live { revision, .. } = &base.file else {
                    return Err(Error::NoVault);
                };
                let bytes = remote
                    .revision(base.file.file_id(), revision)
                    .map_err(failure)?;
                current(&app, &vault_id, expected, |vault| {
                    remote.check_cancelled().map_err(failure)?;
                    for id in uncertain {
                        db.retain_uncertain_note(
                            vault,
                            &binding,
                            &id,
                            &path,
                            &bytes,
                            draft.as_deref(),
                        )
                        .map_err(failure)?;
                    }
                    Ok(())
                })?;
            }
            let warning = if db
                .note_conflicts(&binding, &path)
                .map_err(failure)?
                .is_empty()
            {
                send(&mut db, &binding, &path, &remote)?
            } else {
                None
            };
            let file = base.file.file_id().clone();
            let mut through = None;
            loop {
                let event = db
                    .fetch_note_event(&binding, &file, through.clone(), &remote)
                    .map_err(failure)?;
                through = Some(event.through.clone());
                current(&app, &vault_id, expected, |vault| {
                    remote.check_cancelled().map_err(failure)?;
                    if let Some(id) = db
                        .retain_note_event(vault, &binding, &path, &event, draft.as_deref())
                        .map_err(failure)?
                    {
                        if db
                            .apply_retained_note(vault, &binding, &id, draft.as_deref())
                            .map_err(failure)?
                        {
                            applied.push(id);
                        }
                    }
                    Ok(())
                })?;
                if !event.has_more {
                    break;
                }
            }
            Ok(warning)
        })();
        finish(&app, &db, &binding, expected, &path, applied, progress)
    })
    .await
}

#[tauri::command]
pub async fn sync_protect_draft(
    state: State<'_, AppState>,
    vault_id: String,
    path: String,
    id: String,
    draft: String,
) -> Result<NoteExchange> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let mut db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        current(&app, &vault_id, expected, |_| {
            db.protect_note_draft(&binding, &id, &path, &draft)
                .map_err(failure)
        })?;
        result(&app, &db, &binding, expected, &path, Vec::new(), None)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionPreview {
    retained: Vec<NoteConflict>,
    base_text: Option<String>,
    common_base: bool,
    base_issue: Option<aether_sync::notes::BaseIssue>,
    base_state: FileState,
    base_epoch: Epoch,
    server_state: FileState,
    server_epoch: Epoch,
    local_revision: Option<String>,
    draft_revision: Option<String>,
    observed_revision: Option<String>,
    server_text: Option<String>,
    local_text: Option<String>,
    draft_text: Option<String>,
    observed_text: Option<String>,
    can_resolve: bool,
}
#[tauri::command]
pub async fn sync_note_versions(
    state: State<'_, AppState>,
    vault_id: String,
    path: String,
    id: String,
) -> Result<VersionPreview> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        let versions = db.note_versions(&binding, &id).map_err(failure)?;
        let can_resolve = db
            .note_conflicts(&binding, &path)
            .map_err(failure)?
            .first()
            .is_some_and(|entry| entry.id == id)
            && db
                .note_base(&binding, &path)
                .is_ok_and(|base| base.file.file_id() == versions.server.file_id())
            && matches!(&versions.server,FileState::Live{path:server,..} if server.as_str()==path)
            && db
                .note_exchange_supported(&binding, &path)
                .map_err(failure)?;
        let text = |bytes: Option<Vec<u8>>| bytes.and_then(|bytes| String::from_utf8(bytes).ok());
        let server_text = text(versions.server_bytes);
        let base_text = text(versions.base_bytes);
        let common_base = versions.common_base && base_text.is_some();
        let base_issue = if versions.common_base && base_text.is_none() {
            Some(aether_sync::notes::BaseIssue::Unreadable)
        } else {
            versions.base_issue
        };
        Ok(VersionPreview {
            retained: db.note_version_history(&binding, &id).map_err(failure)?,
            base_text,
            common_base,
            base_issue,
            base_state: versions.base.file,
            base_epoch: versions.base.epoch,
            server_state: versions.server,
            server_epoch: versions.server_epoch,
            local_revision: versions
                .local_bytes
                .as_deref()
                .map(aether_core::files::revision),
            draft_revision: versions
                .draft_bytes
                .as_deref()
                .map(aether_core::files::revision),
            observed_revision: versions
                .observed_bytes
                .as_deref()
                .map(aether_core::files::revision),
            can_resolve: can_resolve && server_text.is_some(),
            server_text,
            local_text: text(versions.local_bytes),
            draft_text: text(versions.draft_bytes),
            observed_text: text(versions.observed_bytes),
        })
    })
    .await
}
#[tauri::command]
pub async fn sync_resolve_note(
    state: State<'_, AppState>,
    vault_id: String,
    path: String,
    id: String,
    choice: String,
    text: ResolutionText,
    revision: String,
) -> Result<NoteExchange> {
    let ResolutionText { content, draft } = text;
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move||{
        let _gate=app.sync_gate.lock().map_err(|_|Error::NoVault)?;
        let mut db=store(&app)?;let binding=binding(&app,&db,&vault_id,expected)?;
        let mut applied=Vec::new();let mut warning=None;
        let operation=current(&app,&vault_id,expected,|vault|{
            if let Some(draft) = draft.as_deref().filter(|draft| *draft != content) {
                db.retain_conflict_draft(&binding,&id,draft).map_err(failure)?;
            }
            match choice.as_str(){
                "local"=>{let outcome=db.keep_local_note(vault,&binding,&id,&path,&content,&revision).map_err(failure)?;if outcome.sync_warning {warning=Some("Заметка сохранена на диск. Подготовка обмена не завершена; сохранённая версия удерживается для восстановления.".into());}},
                "server"=>{let next=db.keep_remote_note(vault,&binding,&id,&path,Some(&content),&revision).map_err(failure)?;if db.apply_retained_note(vault,&binding,&next,None).map_err(failure)?{applied.push(next);}},
                _=>return Err(Error::Io("Выберите версию заметки.".into())),
            }
            Ok(())
        });
        finish(&app,&db,&binding,expected,&path,applied,operation.map(|_|warning))
    }).await
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolutionText {
    content: String,
    draft: Option<String>,
}
#[tauri::command]
pub async fn sync_export_version(
    state: State<'_, AppState>,
    vault_id: String,
    id: String,
    version: String,
    destination: String,
) -> Result<Note> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        current(&app, &vault_id, expected, |vault| {
            aether_core::renaming::assert_writable(vault, &destination)?;
            db.export_note_version(vault, &binding, &id, &version, &destination)
                .map_err(failure)
        })
    })
    .await
}
