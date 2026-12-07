//! Watcher hints accelerate observation; a periodic scan also covers missed events.
use super::AppState;
use aether_core::{Error, Result};
use aether_sync::reconcile::Scan;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
        Arc, Mutex, Weak,
    },
    time::Duration,
};

pub(crate) struct Scanning {
    sender: SyncSender<()>,
    stopped: Arc<AtomicBool>,
}

fn pass(
    active: &Weak<Mutex<Option<crate::Session>>>,
    gate: &Mutex<()>,
    database: &Path,
    generation: u64,
    stopped: &AtomicBool,
) -> Result<Option<Scan>> {
    let active = active.upgrade().ok_or(Error::NoVault)?;
    // Opening/migrating SQLite and reading original files never holds the UI lock.
    let mut db = aether_sync::Store::open(database).map_err(super::exchange)?;
    let (vault, binding, plan) = {
        let Ok(_gate) = gate.try_lock() else {
            return Ok(Some(Scan {
                settling: 1,
                ..Default::default()
            }));
        };
        let guard = active.lock().map_err(|_| Error::NoVault)?;
        let session = guard
            .as_ref()
            .filter(|session| session.generation == generation)
            .ok_or(Error::NoVault)?;
        let Some(binding) = db.binding(&session.vault).map_err(super::exchange)? else {
            return Ok(None);
        };
        let plan = db.saved_scan_plan(&binding).map_err(super::exchange)?;
        (session.vault.clone(), binding, plan)
    };
    let mut scan = Scan {
        binding: Some(binding.clone()),
        ..db.scan_untracked_files(&vault, &binding)
            .map_err(super::exchange)?
    };
    for file in plan {
        if stopped.load(Ordering::Acquire) {
            return Err(Error::NoVault);
        }
        let observed = db
            .observe_scan_file(&vault, file)
            .map_err(super::exchange)?;
        {
            // A receipt/local save can complete while the file is being read.
            // The Store token revalidates that metadata before accepting it.
            let Ok(_gate) = gate.try_lock() else {
                scan.settling += 1;
                return Ok(Some(scan));
            };
            let guard = active.lock().map_err(|_| Error::NoVault)?;
            let session = guard
                .as_ref()
                .filter(|session| session.generation == generation)
                .ok_or(Error::NoVault)?;
            if db
                .binding(&session.vault)
                .map_err(super::exchange)?
                .as_ref()
                != Some(&binding)
            {
                scan.settling += 1;
                return Ok(Some(scan));
            }
            scan.append(
                db.commit_scan_file(&session.vault, &binding, observed)
                    .map_err(super::exchange)?,
            );
        }
        std::thread::yield_now();
    }
    if let Ok(_gate) = gate.try_lock() {
        let guard = active.lock().map_err(|_| Error::NoVault)?;
        let session = guard
            .as_ref()
            .filter(|session| session.generation == generation)
            .ok_or(Error::NoVault)?;
        if db
            .binding(&session.vault)
            .map_err(super::exchange)?
            .as_ref()
            == Some(&binding)
        {
            db.cleanup_reconciliation_cache_now(&binding)
                .map_err(super::exchange)?;
        }
    }
    Ok(Some(scan))
}
impl Scanning {
    pub(crate) fn wake(&self) {
        // A single pending hint is enough. Never block the index callback.
        let _ = self.sender.try_send(());
    }
    pub(crate) fn start(state: &AppState, generation: u64) -> Result<Self> {
        let active = Arc::downgrade(&state.vault);
        let gate = state.sync_gate.clone();
        let database = state
            .settings_path
            .parent()
            .ok_or(Error::NoVault)?
            .join("sync/exchange.sqlite3");
        let (sender, receiver) = mpsc::sync_channel(1);
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = stopped.clone();
        std::thread::Builder::new()
            .name("aether-saved-scan".into())
            .spawn(move || {
                while !stop.load(Ordering::Acquire) {
                    let result = pass(&active, &gate, &database, generation, &stop);
                    if matches!(result, Err(Error::NoVault)) {
                        break;
                    }
                    let delay = {
                        let Some(active) = active.upgrade() else {
                            break;
                        };
                        let Ok(mut guard) = active.lock() else { break };
                        let Some(session) = guard
                            .as_mut()
                            .filter(|session| session.generation == generation)
                        else {
                            break;
                        };
                        match result {
                            Ok(Some(scan)) if scan.binding.is_none() => 2,
                            Ok(scan) => {
                                let delay = if scan.as_ref().is_some_and(|scan| scan.settling > 0) {
                                    2
                                } else {
                                    30
                                };
                                session.scan = scan;
                                session.scan_error = false;
                                delay
                            }
                            Err(_) => {
                                session.scan_error = true;
                                30
                            }
                        }
                    };
                    // No active-vault ownership is retained across the timed wait.
                    match receiver.recv_timeout(Duration::from_secs(delay)) {
                        Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .map_err(|_| {
                Error::Io(
                    "Не удалось запустить проверку сохранённых файлов. Переоткройте хранилище."
                        .into(),
                )
            })?;
        Ok(Self { sender, stopped })
    }
}
impl Drop for Scanning {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.wake();
    }
}
