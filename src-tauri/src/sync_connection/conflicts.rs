use super::{
    blocking,
    initial::generation,
    note::{binding, current, failure},
    store, AppState,
};
use aether_core::{Error, Result};
use aether_sync::notes::{MergeDraft, NoteConflict};
use tauri::State;

#[tauri::command]
pub async fn sync_conflicts(
    state: State<'_, AppState>,
    vault_id: String,
    history: Option<bool>,
) -> Result<Vec<NoteConflict>> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        if history.unwrap_or(false) {
            db.note_retained_list(&binding).map_err(failure)
        } else {
            db.note_conflict_list(&binding).map_err(failure)
        }
    })
    .await
}

#[tauri::command]
pub async fn sync_merge_draft(
    state: State<'_, AppState>,
    vault_id: String,
    id: String,
) -> Result<Option<MergeDraft>> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        db.merge_draft(&binding, &id).map_err(failure)
    })
    .await
}

#[tauri::command]
pub async fn sync_save_merge_draft(
    state: State<'_, AppState>,
    vault_id: String,
    id: String,
    content: String,
    version: u32,
) -> Result<MergeDraft> {
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let mut db = store(&app)?;
        let binding = binding(&app, &db, &vault_id, expected)?;
        current(&app, &vault_id, expected, |_| {
            db.save_merge_draft(&binding, &id, &content, version)
                .map_err(failure)
        })
    })
    .await
}
