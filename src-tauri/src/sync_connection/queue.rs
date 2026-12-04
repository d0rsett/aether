use super::{blocking, exchange, initial::generation, store, AppState};
use aether_core::{Error, Result};
use aether_sync::queue::FailureKind;
use tauri::State;

pub(super) fn failure_message(kind: FailureKind) -> &'static str {
    match kind {
        FailureKind::Temporary => {
            "Соединение прервано. Операция сохранена; повтор доступен после задержки."
        }
        FailureKind::Authentication => {
            "Сервер отклонил доступ устройства. Проверьте подключение и разрешения."
        }
        FailureKind::Conflict => {
            "Изменения расходятся с сервером. Откройте конфликтующие версии заметки."
        }
        FailureKind::Incompatible => {
            "Версия сервера или состояние обмена несовместимы. Автоматический повтор остановлен."
        }
        FailureKind::Quota => {
            "Серверу не хватает доступного места или лимита. Освободите место перед повтором."
        }
        FailureKind::Permanent => {
            "Сервер отклонил запрос. Автоматический повтор остановлен; локальные версии сохранены."
        }
        FailureKind::Cancelled => {
            "Передача остановлена. Неподтверждённая операция сохранена для повтора."
        }
    }
}
#[tauri::command]
pub async fn sync_queue_control(
    state: State<'_, AppState>,
    vault_id: String,
    action: String,
) -> Result<()> {
    if !matches!(action.as_str(), "pause" | "resume" | "retry") {
        return Err(Error::NoVault);
    }
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
    if action == "pause" {
        let guard = app.vault.lock().map_err(|_| Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.generation != expected {
            return Err(Error::NoVault);
        }
        let db = store(&app)?;
        let binding = db
            .binding(&session.vault)
            .map_err(exchange)?
            .ok_or(Error::NoVault)?;
        db.pause_queue(&binding, true).map_err(exchange)?;
        session.requests.cancel();
        return Ok(());
    }
        let _gate = app.sync_gate.lock().map_err(|_|Error::NoVault)?;
        let guard = app.vault.lock().map_err(|_|Error::NoVault)?;
        let session = guard.as_ref().ok_or(Error::NoVault)?;
        if session.generation != expected { return Err(Error::NoVault); }
        let mut db = store(&app)?;
        let binding = db.binding(&session.vault).map_err(exchange)?.ok_or(Error::NoVault)?;
        match action.as_str() {
            "resume" => {
                db.pause_queue(&binding, false).map_err(exchange)?;
                session.requests.resume().map_err(exchange)
            },
            _ => db.retry_queue_head(&binding).map_err(|_| Error::Io("Эту операцию нельзя повторить как сетевой запрос. Проверьте конфликтующие версии или окончательный отказ сервера.".into())),
        }
    }).await
}
