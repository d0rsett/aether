use aether_server::{
    auth,
    config::{Command, Options, USAGE},
    runtime,
    storage::Store,
    Error, Result,
};
use std::{sync::Arc, time::Duration};

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
async fn run() -> Result<()> {
    let options = Options::parse(std::env::args_os().skip(1))?;
    if options.command == Command::Help {
        println!("{USAGE}");
        return Ok(());
    }
    if matches!(options.command, Command::VerifyBackup | Command::Restore) {
        let backup = options
            .backup_dir
            .as_deref()
            .ok_or_else(|| Error::Configuration("Missing --backup-dir".into()))?;
        if options.command == Command::Restore {
            aether_server::backup::restore(
                backup,
                &options.config.data_dir,
                options.preserve_device_access,
            )?;
            println!("Verified storage restored with new journal epochs. Browser sessions are revoked. Review device access before serving.");
        } else {
            aether_server::backup::verify(backup)?;
            println!("Backup manifest, hashes and SQLite integrity verified.");
        }
        return Ok(());
    }
    let store = Arc::new(Store::open_with_quota(
        &options.config.data_dir,
        options.config.content_quota_bytes,
    )?);
    match options.command {
        Command::Init => {
            if store.has_owner()? {
                return Err(Error::AlreadyInitialized);
            }
            let password = auth::read_password(options.password_stdin)?;
            let username = options
                .username
                .as_deref()
                .ok_or_else(|| Error::Configuration("Missing username".into()))?;
            store.initialize_owner(username, &password)?;
            println!(
                "Owner initialized. Start the service with serve using the same data directory."
            );
        }
        Command::Check | Command::Recover => {
            store.require_owner()?;
            let report = store.check_integrity(options.command == Command::Recover)?;
            println!("{}", serde_json::to_string_pretty(&report)?);
            if report.blocked {
                return Err(Error::IntegrityBlocked);
            }
        }
        Command::Serve => {
            store.require_owner()?;
            let listener = tokio::net::TcpListener::bind(options.config.bind).await?;
            println!(
                "Aether server listening on {} ({})",
                listener.local_addr()?,
                if options.config.public_origin.is_some() {
                    "authenticated API enabled"
                } else {
                    "health/readiness only"
                }
            );
            runtime::serve_with_origin(
                store,
                listener,
                Duration::from_secs(options.config.scan_interval_seconds),
                options.config.public_origin,
                async {
                    if runtime::shutdown_signal().await.is_err() {
                        eprintln!("Shutdown signal registration failed; stopping server");
                    }
                },
            )
            .await?;
        }
        Command::ResetPassword => {
            store.require_owner()?;
            let password = auth::read_password(options.password_stdin)?;
            store.reset_owner_password(&password)?;
            println!("Owner password replaced. All sessions and device credentials are revoked; reconnect each device explicitly.");
        }
        Command::Backup => {
            store.backup(
                options
                    .destination
                    .as_deref()
                    .ok_or_else(|| Error::Configuration("Missing --destination".into()))?,
            )?;
            println!("Consistent backup published and verified.");
        }
        Command::Export => {
            store.export_vault(
                options
                    .vault_id
                    .as_ref()
                    .ok_or_else(|| Error::Configuration("Missing --vault-id".into()))?,
                options
                    .destination
                    .as_deref()
                    .ok_or_else(|| Error::Configuration("Missing --destination".into()))?,
            )?;
            println!("Portable vault files exported and verified.");
        }
        Command::VerifyBackup | Command::Restore => return Err(Error::Task),
        Command::Help => {}
    }
    Ok(())
}
