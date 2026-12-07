use super::{with_changes, with_vault, AppState};
use aether_core::{
    namespace::{self, MergeChoice, MergeEntry},
    Error, Result,
};
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: String,
    from: String,
    to: String,
    entries: Vec<MergeEntry>,
}

#[tauri::command]
pub async fn preview_folder_merge(
    state: State<'_, AppState>,
    vault_id: String,
    from: String,
    to: String,
) -> Result<Preview> {
    let plans = state.merge_plan.clone();
    let app = state.inner().clone();
    with_vault(state.inner().clone(), vault_id, move |vault| {
        let db = super::sync_connection::store(&app)?;
        let mut baseline = namespace::Tree::new();
        if let Some(binding) = db
            .binding(vault)
            .map_err(super::sync_connection::note::failure)?
        {
            for base in db
                .bases(&binding)
                .map_err(super::sync_connection::note::failure)?
            {
                if let aether_protocol::FileState::Live {
                    path,
                    sha256,
                    byte_length,
                    ..
                } = base.file
                {
                    baseline.insert(
                        path.as_str().to_owned(),
                        aether_core::inventory::Stamp::File {
                            sha256: sha256.as_str().to_owned(),
                            bytes: u64::from(byte_length),
                        },
                    );
                }
            }
            for directory in db
                .directory_bases(&binding)
                .map_err(super::sync_connection::note::failure)?
                .into_iter()
                .filter(|d| !d.deleted)
            {
                baseline.insert(
                    directory.path.as_str().to_owned(),
                    aether_core::inventory::Stamp::Directory,
                );
            }
        }
        let plan = namespace::plan_merge(vault, &from, &to, Some(&baseline))?;
        let result = Preview {
            token: plan.token()?,
            from: plan.from.clone(),
            to: plan.to.clone(),
            entries: plan.entries.clone(),
        };
        *plans.lock().map_err(|_| Error::Conflict)? = Some((vault.info().id, plan));
        Ok(result)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub changes: Vec<Change>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    from: String,
    to: Option<String>,
}

#[tauri::command]
pub async fn apply_folder_merge(
    state: State<'_, AppState>,
    vault_id: String,
    token: String,
    choices: Vec<MergeChoice>,
    dirty_paths: Vec<String>,
) -> Result<Applied> {
    let app = state.inner().clone();
    let plans = state.merge_plan.clone();
    if choices.len() > 16384 || dirty_paths.len() > 256 {
        return Err(Error::Conflict);
    }
    with_changes(state.inner().clone(), vault_id, move |vault| {
        let mut guard = plans.lock().map_err(|_| Error::Conflict)?;
        let (vault_id, plan) = guard.as_ref().ok_or(Error::Conflict)?;
        if *vault_id != vault.info().id || plan.token()? != token {
            return Err(Error::Conflict);
        }
        let selected = plan.select(vault, &choices)?;
        let affected = selected.prepared.group.changed_paths();
        if dirty_paths.iter().any(|p| affected.contains(p)) {
            return Err(Error::Io(
                "Сначала сохраните открытые правки отдельно.".into(),
            ));
        }
        let mut db = super::sync_connection::store(&app)?;
        let binding = db
            .binding(vault)
            .map_err(super::sync_connection::note::failure)?
            .ok_or(Error::Io(
                "Применение плана объединения доступно в подключённом хранилище.".into(),
            ))?;
        db.recover_namespace_changes(vault, &binding)
            .map_err(super::sync_connection::note::failure)?;
        let mut changes = Vec::new();
        for path in &affected {
            if matches!(
                selected.prepared.group.before.get(path),
                Some(aether_core::inventory::Stamp::File { .. })
            ) {
                let to = selected
                    .renames
                    .iter()
                    .find(|(from, _)| from == path)
                    .map(|(_, to)| to.clone())
                    .or_else(|| {
                        selected
                            .prepared
                            .group
                            .after
                            .contains_key(path)
                            .then_some(path.clone())
                    });
                changes.push(Change {
                    from: path.clone(),
                    to,
                });
            }
        }
        let id = db
            .prepare_mapped_namespace_change(vault, &binding, selected.prepared, &selected.renames)
            .map_err(super::sync_connection::note::failure)?;
        db.resume_namespace_change(vault, &binding, &id)
            .map_err(super::sync_connection::note::failure)?;
        *guard = None;
        Ok((Applied { changes }, affected.into_iter().collect()))
    })
    .await
}
