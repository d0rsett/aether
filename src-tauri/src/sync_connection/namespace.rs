use super::{
    credentials, initial::generation, note, store, transfer_http::TransferClient, AppState,
};
use aether_core::{
    namespace::{Group, Prepared},
    vault::Vault,
    Error, Result,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::State;
pub(crate) fn recovery_pending(app: &AppState, vault: &Vault) -> Result<bool> {
    let db = store(app)?;
    let Some(binding) = db.binding(vault).map_err(note::failure)? else {
        return Ok(false);
    };
    db.namespace_recovery_pending(&binding)
        .map_err(note::failure)
}
pub(crate) fn recover_activation(app: &AppState, vault: &Vault) -> Result<bool> {
    let mut db = store(app)?;
    if let Some(binding) = db.binding(vault).map_err(note::failure)? {
        let _ = db.recover_applying_namespaces(vault, &binding);
    }
    recovery_pending(app, vault)
}

pub(crate) fn recover(app: &AppState, vault: &Vault) -> Result<()> {
    let mut db = store(app)?;
    if let Some(binding) = db.binding(vault).map_err(note::failure)? {
        db.recover_namespace_changes(vault, &binding)
            .map_err(note::failure)?;
    }
    Ok(())
}

pub(crate) fn mutate<T>(
    app: &AppState,
    vault: &Vault,
    prepare: impl FnOnce() -> Result<Prepared>,
    rename: Option<(&str, &str)>,
    work: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let renames = rename
        .into_iter()
        .map(|(from, to)| (from.to_owned(), to.to_owned()))
        .collect::<Vec<_>>();
    mutate_mapped(app, vault, prepare, &renames, work)
}
pub(crate) fn mutate_mapped<T>(
    app: &AppState,
    vault: &Vault,
    prepare: impl FnOnce() -> Result<Prepared>,
    renames: &[(String, String)],
    work: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let mut db = store(app)?;
    let Some(binding) = db.binding(vault).map_err(note::failure)? else {
        return work();
    };
    db.recover_namespace_changes(vault, &binding)
        .map_err(note::failure)?;
    let id = db
        .prepare_mapped_namespace_change(vault, &binding, prepare()?, renames)
        .map_err(note::failure)?;
    let result = match work() {
        Ok(result) => result,
        Err(error) => {
            db.abort_namespace_preparation(
                vault,
                &binding,
                &id,
                matches!(
                    error,
                    Error::AlreadyExists | Error::Conflict | Error::InvalidPath(_)
                ),
            )
            .map_err(note::failure)?;
            return Err(error);
        }
    };
    db.finish_namespace_change(vault,&binding,&id).map_err(|_|Error::Recovery("Операция выполнена локально; запись обмена не завершена. Повторите обмен файлами для восстановления.".into()))?;
    Ok(result)
}

pub(crate) fn edit(
    vault: &Vault,
    path: &str,
    content: Option<&[u8]>,
    directory: bool,
    deleted: bool,
) -> Result<Prepared> {
    use aether_core::{files::revision, inventory::Stamp};
    let before = vault.transfer_inventory()?;
    let mut after = before.clone();
    let mut objects = BTreeMap::new();
    vault.resolve(path, false)?;
    if deleted {
        after.retain(|p, _| p != path && !p.starts_with(&format!("{path}/")));
    } else {
        if after.contains_key(path) {
            return Err(Error::AlreadyExists);
        }
        let value = if directory {
            Stamp::Directory
        } else {
            let bytes = content.ok_or(Error::Conflict)?;
            let hash = revision(bytes);
            objects.insert(hash.clone(), bytes.to_vec());
            Stamp::File {
                sha256: hash,
                bytes: bytes.len() as u64,
            }
        };
        after.insert(path.to_owned(), value);
    }
    Group::capture(vault, before, after, &objects)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    path: String,
    content: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    #[serde(skip)]
    file_id: String,
    from: String,
    to: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exchange {
    changes: Vec<Change>,
    issues: Vec<aether_sync::namespace::Issue>,
    complete: bool,
}

#[tauri::command]
pub async fn sync_filesystem(
    state: State<'_, AppState>,
    vault_id: String,
    drafts: Vec<Draft>,
    retry: Option<String>,
    cancel: Option<String>,
) -> Result<Exchange> {
    if drafts.len() > 256
        || drafts.iter().map(|d| d.content.len()).sum::<usize>() > 128 * 1024 * 1024
    {
        return Err(Error::Io(
            "Слишком много открытого текста для обмена.".into(),
        ));
    }
    let app = state.inner().clone();
    let expected = generation(&app, &vault_id)?;
    super::blocking(move || {
        let _gate = app.sync_gate.lock().map_err(|_| Error::NoVault)?;
        let mut db = store(&app)?;
        let binding = note::binding(&app, &db, &vault_id, expected)?;
        let mut protected = BTreeMap::new();
        note::current(&app, &vault_id, expected, |vault| {
            for draft in drafts {
                vault.resolve(&draft.path, false)?;
                if protected.insert(draft.path, draft.content).is_some() {
                    return Err(Error::Conflict);
                }
            }
            db.recover_namespace_changes(vault, &binding)
                .map_err(note::failure)
        })?;
        if db.queue_status(&binding).map_err(note::failure)?.paused {
            return Err(Error::Io(
                "Обмен приостановлен. Возобновите очередь в настройках подключения.".into(),
            ));
        }
        let mut changes = Vec::new();
        let mut force_snapshot = false;
        if let Some(id) = &cancel {
            let issue = db
                .namespace_issues(&binding)
                .map_err(note::failure)?
                .into_iter()
                .find(|i| i.id == *id && i.direction == "local")
                .ok_or(Error::Conflict)?;
            if issue.paths.iter().any(|p| protected.contains_key(p)) {
                return Err(Error::Io(
                    "Сначала сохраните открытые правки отдельно.".into(),
                ));
            }
            let paths = db
                .namespace_change_paths(&binding, id, true)
                .map_err(note::failure)?;
            let outcome = note::current(&app, &vault_id, expected, |vault| {
                db.rollback_namespace_change(vault, &binding, id)
                    .map_err(note::failure)
            });
            update_recovery(&app, &db, &vault_id, expected)?;
            outcome?;
            changes.extend(paths.into_iter().map(|(file_id, from, to)| Change {
                file_id,
                from,
                to,
            }));
        }
        if let Some(id) = &retry {
            if let Some(issue) = db
                .namespace_issues(&binding)
                .map_err(note::failure)?
                .into_iter()
                .find(|i| i.id == *id && i.direction == "local")
            {
                if issue.paths.iter().any(|p| protected.contains_key(p)) {
                    return Err(Error::Io(
                        "Сначала сохраните открытые правки отдельно.".into(),
                    ));
                }
                if matches!(issue.phase.as_str(), "prepared" | "rolling_back") {
                    let paths = db
                        .namespace_change_paths(&binding, id, issue.phase == "rolling_back")
                        .map_err(note::failure)?;
                    let outcome = note::current(&app, &vault_id, expected, |vault| {
                        db.resume_namespace_change(vault, &binding, id)
                            .map_err(note::failure)
                    });
                    update_recovery(&app, &db, &vault_id, expected)?;
                    outcome?;
                    changes.extend(paths.into_iter().map(|(file_id, from, to)| Change {
                        file_id,
                        from,
                        to,
                    }));
                } else {
                    db.retry_queue_head(&binding).map_err(note::failure)?;
                }
            }
        }
        let pending = db.namespace_issues(&binding).map_err(note::failure)?;
        for issue in pending.into_iter().filter(|i| i.direction == "incoming") {
            if matches!(issue.phase.as_str(), "prepared" | "applying")
                || retry.as_ref() == Some(&issue.id)
            {
                apply(
                    &app,
                    &mut db,
                    &binding,
                    expected,
                    ApplyGroup {
                        id: &issue.id,
                        retry: retry.as_ref() == Some(&issue.id),
                    },
                    &protected,
                    &mut changes,
                )?;
                let now = note::current(&app, &vault_id, expected, |vault| {
                    db.binding(vault).map_err(note::failure)
                })?;
                if now.as_ref() != Some(&binding) {
                    let effective = now.ok_or(Error::NoVault)?;
                    return Ok(Exchange {
                        complete: true,
                        changes: compose(changes),
                        issues: db.namespace_issues(&effective).map_err(note::failure)?,
                    });
                }
                if retry.as_ref() == Some(&issue.id) {
                    force_snapshot |= db
                        .retire_stale_namespace_snapshot(&binding, &issue.id)
                        .map_err(note::failure)?;
                }
            }
        }
        let held = db.namespace_issues(&binding).map_err(note::failure)?;
        if held.iter().any(|i| i.direction == "incoming") {
            return Ok(Exchange {
                complete: false,
                changes: compose(changes),
                issues: held,
            });
        }
        let remote = TransferClient::new(
            app.clone(),
            binding.clone(),
            credentials::get(&binding.id)?,
            expected,
        )
        .map_err(note::failure)?;
        if let Err(error) = db.send_namespace_changes(&binding, &remote) {
            if matches!(error, aether_sync::Error::ReconciliationRequired) {
            } else if matches!(error, aether_sync::Error::Core(Error::Conflict))
                || !changes.is_empty()
                || cancel.is_some()
            {
                return Ok(Exchange {
                    changes: compose(changes),
                    issues: db.namespace_issues(&binding).map_err(note::failure)?,
                    complete: false,
                });
            } else {
                return Err(note::failure(error));
            }
        }
        let mut through = None;
        let progress = (|| -> Result<()> {
            loop {
                let acquisition = if force_snapshot {
                    Err(aether_sync::Error::ReconciliationRequired)
                } else {
                    db.fetch_namespace_page(&binding, through.clone(), &remote)
                };
                let page = match acquisition {
                    Ok(page) => page,
                    Err(aether_sync::Error::ReconciliationRequired) => {
                        let run = db
                            .begin_namespace_reconciliation(&binding)
                            .map_err(note::failure)?;
                        db.receive_reconciliation(&binding, &run, &remote)
                            .map_err(note::failure)?;
                        let id = note::current(&app, &vault_id, expected, |vault| {
                            remote.check_cancelled().map_err(note::failure)?;
                            db.retain_namespace_snapshot(vault, &binding, &run, &protected)
                                .map_err(note::failure)
                        })?;
                        apply(
                            &app,
                            &mut db,
                            &binding,
                            expected,
                            ApplyGroup {
                                id: &id,
                                retry: false,
                            },
                            &protected,
                            &mut changes,
                        )?;
                        return Ok(());
                    }
                    Err(error) => return Err(note::failure(error)),
                };
                through = Some(page.through.clone());
                let id = note::current(&app, &vault_id, expected, |vault| {
                    remote.check_cancelled().map_err(note::failure)?;
                    db.retain_namespace_page(vault, &binding, &page, &protected)
                        .map_err(note::failure)
                })?;
                if let Some(id) = id {
                    apply(
                        &app,
                        &mut db,
                        &binding,
                        expected,
                        ApplyGroup {
                            id: &id,
                            retry: false,
                        },
                        &protected,
                        &mut changes,
                    )?;
                }
                if !page.has_more {
                    break;
                }
            }
            Ok(())
        })();
        let effective = note::current(&app, &vault_id, expected, |vault| {
            db.binding(vault).map_err(note::failure)
        })?
        .ok_or(Error::NoVault)?;
        let complete = progress.is_ok();
        if let Err(error) = progress {
            if changes.is_empty()
                && db
                    .namespace_issues(&effective)
                    .map_err(note::failure)?
                    .is_empty()
            {
                return Err(error);
            }
        }
        Ok(Exchange {
            complete,
            changes: compose(changes),
            issues: db.namespace_issues(&effective).map_err(note::failure)?,
        })
    })
    .await
}

struct ApplyGroup<'a> {
    id: &'a str,
    retry: bool,
}

fn apply(
    app: &AppState,
    db: &mut aether_sync::Store,
    binding: &aether_sync::Binding,
    generation: u64,
    request: ApplyGroup<'_>,
    drafts: &BTreeMap<String, String>,
    changes: &mut Vec<Change>,
) -> Result<()> {
    let ApplyGroup { id, retry } = request;
    let outcome = note::current(app, &binding.local_path, generation, |vault| {
        let before = db.bases(binding).map_err(note::failure)?;
        if db
            .apply_namespace_group(vault, binding, id, drafts, retry, &mut |_| Ok(()))
            .map_err(note::failure)?
        {
            let effective = db
                .binding(vault)
                .map_err(note::failure)?
                .ok_or(Error::NoVault)?;
            let after = db.bases(&effective).map_err(note::failure)?;
            for old in before {
                let from = match &old.file {
                    aether_protocol::FileState::Live { path, .. } => path.as_str(),
                    _ => continue,
                };
                if let Some(new) = after
                    .iter()
                    .find(|b| b.file.file_id() == old.file.file_id())
                {
                    if new.file != old.file {
                        let to = match &new.file {
                            aether_protocol::FileState::Live { path, .. } => {
                                Some(path.as_str().to_owned())
                            }
                            _ => None,
                        };
                        changes.push(Change {
                            file_id: old.file.file_id().as_str().to_owned(),
                            from: from.to_owned(),
                            to,
                        });
                    }
                } else {
                    changes.push(Change {
                        file_id: old.file.file_id().as_str().to_owned(),
                        from: from.to_owned(),
                        to: None,
                    });
                }
            }
        }
        Ok(())
    });
    update_recovery(app, db, &binding.local_path, generation)?;
    outcome
}

fn compose(changes: Vec<Change>) -> Vec<Change> {
    let mut result: Vec<Change> = Vec::new();
    let mut positions: BTreeMap<String, usize> = BTreeMap::new();
    for change in changes {
        if let Some(position) = positions.get(&change.file_id) {
            result[*position].to = change.to;
        } else {
            positions.insert(change.file_id.clone(), result.len());
            result.push(change);
        }
    }
    result
}

fn update_recovery(
    app: &AppState,
    db: &aether_sync::Store,
    id: &str,
    generation: u64,
) -> Result<()> {
    let mut guard = app.vault.lock().map_err(|_| Error::NoVault)?;
    if let Some(session) = guard
        .as_mut()
        .filter(|s| s.generation == generation && s.vault.info().id == id)
    {
        session.namespace_recovery = match db.binding(&session.vault).map_err(note::failure)? {
            Some(binding) => db
                .namespace_recovery_pending(&binding)
                .map_err(note::failure)?,
            None => false,
        };
    }
    Ok(())
}
