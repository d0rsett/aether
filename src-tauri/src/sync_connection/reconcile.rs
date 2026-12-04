//! Full reconciliation runs only after a cursor/epoch probe requests it (or an
//! explicit force). File publication reuses the established incoming intents.
use super::{
    blocking, credentials, initial::generation, note, store, transfer_http::TransferClient,
    AppState,
};
use aether_core::{Error, Result};
use aether_protocol::*;
use aether_sync::{Binding, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::State;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    path: String,
    content: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileResult {
    changes: Vec<aether_sync::reconcile::PublishedNote>,
    complete: bool,
    warning: Option<String>,
}
fn needs_snapshot(
    db: &Store,
    binding: &Binding,
    remote: &TransferClient,
) -> aether_sync::Result<bool> {
    let after = match db.reconciliation_probe_cursor(binding) {
        Ok(cursor) => cursor,
        Err(aether_sync::Error::ReconciliationRequired) => return Ok(true),
        Err(error) => return Err(error),
    };
    match remote.probe_journal(&JournalRequest {
        vault_id: binding.vault_id.clone(),
        after: after.clone(),
        through: None,
        limit: 1,
    }) {
        Ok(page) if page.vault_id == binding.vault_id && page.after == after => Ok(false),
        Ok(_) => Err(aether_sync::Error::Invalid),
        Err(aether_sync::Error::ReconciliationRequired) => Ok(true),
        Err(error) => Err(error),
    }
}
fn failure(error: aether_sync::Error) -> Error {
    match error {
        aether_sync::Error::Core(error)=>error,
        aether_sync::Error::Transport{kind,..}=>Error::Io(super::queue::failure_message(kind).into()),
        _=>Error::Io("Сверка не завершена. Ваши версии и прогресс сохранены; повторите обмен для продолжения.".into()),
    }
}
#[tauri::command]
pub async fn sync_reconcile(
    state: State<'_, AppState>,
    vault_id: String,
    drafts: Vec<Draft>,
    force: bool,
) -> Result<ReconcileResult> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    if drafts.len() > 256
        || drafts
            .iter()
            .map(|draft| draft.content.len() as u64)
            .sum::<u64>()
            > 128 * 1024 * 1024
    {
        return Err(Error::Io("Слишком много открытого несохранённого текста для обмена. Сохраните часть заметок и повторите действие.".into()));
    }
    blocking(move|| {
        let _gate=app.sync_gate.lock().map_err(|_|Error::NoVault)?;
        let mut db=store(&app)?;
        let mut binding=note::binding(&app,&db,&vault_id,expected)?;
        let mut by_path=BTreeMap::new();
        note::current(&app,&vault_id,expected,|vault| {
            for draft in drafts {
                vault.note_path(&draft.path)?;
                if draft.content.len()>MAX_FILE_BYTES as usize || by_path.insert(draft.path,draft.content).is_some() {return Err(Error::Io("Не удалось проверить открытые заметки для обмена.".into()));}
            }
            Ok(())
        })?;
        if db.queue_status(&binding).map_err(failure)?.paused {return Err(Error::Io("Обмен приостановлен. Возобновите очередь в настройках подключения.".into()));}
        if db.pending_initial_upload(&binding).map_err(failure)?.is_some() {return Err(Error::Io("Сначала завершите начальную передачу хранилища.".into()));}
        let remote=TransferClient::new(app.clone(),binding.clone(),credentials::get(&binding.id)?,expected).map_err(failure)?;
        let pending=db.active_reconciliation(&binding).map_err(failure)?;
        if pending.is_none() && !force && !needs_snapshot(&db,&binding,&remote).map_err(failure)? {
            return Ok(ReconcileResult{changes:Vec::new(),complete:true,warning:None});
        }
        let id=match pending {Some(id)=>id,None=>db.begin_reconciliation(&binding).map_err(failure)?};
        db.receive_reconciliation(&binding,&id,&remote).map_err(failure)?;
        note::current(&app,&vault_id,expected,|_| {
            remote.check_cancelled().map_err(failure)?;
            db.prepare_reconciliation(&binding,&id).map_err(failure)
        })?;
        let epoch_changed=db.reconciliation_metadata(&binding,&id).map_err(failure)?.snapshot.cursor.epoch!=binding.epoch;
        let mut changes=Vec::new();
        let progress=(||->Result<()> {
            for(file,path) in db.reconciliation_pending_files(&binding,&id).map_err(failure)? {
                let draft=by_path.get(&path).map(String::as_str);
                let result=note::current(&app,&vault_id,expected,|vault| {
                    remote.check_cancelled().map_err(failure)?;
                    if epoch_changed {db.stage_epoch_snapshot_note(vault,&binding,&id,&file,draft).map_err(failure)?;Ok(None)} else {db.reconcile_snapshot_note(vault,&binding,&id,&file,draft).map_err(failure)}
                });
                if !epoch_changed {
                    // A publication can precede a failed SQLite acknowledgement.
                    if let Some(published)=note::current(&app,&vault_id,expected,|vault|db.reconciliation_published_note(vault,&binding,&id,&file).map_err(failure))? {changes.push(published);}
                }
                result?;
            }
            note::current(&app,&vault_id,expected,|vault| {
                remote.check_cancelled().map_err(failure)?;
                if epoch_changed {binding=db.adopt_reconciliation_epoch(vault,&binding,&id).map_err(failure)?;}
                db.finish_reconciliation(&binding,&id).map_err(failure)
            })
        })();
        match progress {
            Ok(())=>Ok(ReconcileResult{changes,complete:true,warning:None}),
            Err(error) if changes.is_empty()=>Err(error),
            Err(_)=>Ok(ReconcileResult{changes,complete:false,warning:Some("Часть изменений получена. Сверка прервана; версии сохранены, повторите обмен для продолжения.".into())}),
        }
    }).await
}
