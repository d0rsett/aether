use aether_server::{
    auth,
    config::{Command as Action, Options},
    migrations, runtime,
    storage::Store,
    Error,
};
use rusqlite::{params, Connection};
use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
type TestResult = Result<(), Box<dyn std::error::Error>>;
const PASSWORD: &str = "synthetic-owner-password";
const VAULT: &str = "vlt_00000000000000000000000000000001";
const FILE: &str = "fil_00000000000000000000000000000002";
fn initialized(path: &Path) -> aether_server::Result<Store> {
    let store = Store::open(path)?;
    store.initialize_owner("owner", PASSWORD)?;
    Ok(store)
}
fn cli(args: &[&std::ffi::OsStr]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_aether-server"));
    command.args(args);
    command
}
fn seed_file(path: &Path) -> TestResult {
    let store = initialized(path)?;
    let layout = store.layout.clone();
    drop(store);
    std::fs::create_dir(layout.files.join(VAULT))?;
    std::fs::create_dir(layout.files.join(VAULT).join("Empty"))?;
    std::fs::write(layout.files.join(VAULT).join("Note.md"), b"original\r\n")?;
    let mut db = Connection::open(layout.metadata.join("server.sqlite"))?;
    db.pragma_update(None, "foreign_keys", true)?;
    let tx = db.transaction()?;
    tx.execute("INSERT INTO vaults(id,owner_id,name,epoch) SELECT ?1,id,'Fixture','epc_00000000000000000000000000000003' FROM owners",[VAULT])?;
    tx.execute("INSERT INTO directories VALUES (?1,'Empty')", [VAULT])?;
    let sha = aether_core::files::revision(b"original\r\n");
    tx.execute(
        "INSERT INTO files VALUES (?1,?2,'Note.md',1,0,?3,10)",
        params![VAULT, FILE, sha],
    )?;
    tx.execute(
        "INSERT INTO file_revisions VALUES (?1,?2,1,'Note.md',?3,10,0,NULL,0)",
        params![VAULT, FILE, sha],
    )?;
    tx.commit()?;
    Ok(())
}

#[test]
fn owner_bootstrap_hashes_password_and_cannot_replace_an_existing_owner() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let store = initialized(&root)?;
    assert!(matches!(
        store.initialize_owner("attacker", "another-password"),
        Err(Error::AlreadyInitialized)
    ));
    let db = Connection::open(store.layout.metadata.join("server.sqlite"))?;
    let (username, hash): (String, String) =
        db.query_row("SELECT username,password_hash FROM owners", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    assert_eq!(username, "owner");
    assert!(!hash.contains(PASSWORD));
    assert!(auth::verify_password(PASSWORD, &hash)?);
    assert!(!auth::verify_password("wrong-password", &hash)?);
    assert!(auth::verify_password(PASSWORD, &hash.replace("m=65536", "m=999999999")).is_err());
    assert!(matches!(
        auth::hash_password("short"),
        Err(Error::PasswordPolicy)
    ));
    assert!(matches!(
        auth::hash_password("twelve\ncharacters"),
        Err(Error::PasswordPolicy)
    ));
    let other = auth::hash_password(PASSWORD)?;
    assert_ne!(hash, other);
    Ok(())
}

#[test]
fn refuses_personal_folders_and_an_uninitialized_network_service() -> TestResult {
    let temp = tempfile::tempdir()?;
    std::fs::write(temp.path().join("Keep.md"), "personal")?;
    assert!(Store::open(temp.path()).is_err());
    assert!(!temp.path().join("writer.lock").exists());
    assert_eq!(
        std::fs::read_to_string(temp.path().join("Keep.md"))?,
        "personal"
    );
    let root = temp.path().join("separate");
    let store = Store::open(&root)?;
    assert!(matches!(store.require_owner(), Err(Error::OwnerRequired)));
    drop(store);
    let result = cli(&[
        "serve".as_ref(),
        "--data-dir".as_ref(),
        root.as_os_str(),
        "--bind".as_ref(),
        "127.0.0.1:0".as_ref(),
    ])
    .output()?;
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("Initialize the owner"));
    Ok(())
}

#[test]
fn writer_lock_works_across_processes_and_is_released_after_close() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let store = initialized(&root)?;
    assert!(matches!(Store::open(&root), Err(Error::Locked)));
    let denied = cli(&["check".as_ref(), "--data-dir".as_ref(), root.as_os_str()]).output()?;
    assert!(!denied.status.success());
    assert!(String::from_utf8_lossy(&denied.stderr).contains("holds the data directory lock"));
    drop(store);
    let allowed = cli(&["check".as_ref(), "--data-dir".as_ref(), root.as_os_str()]).output()?;
    assert!(
        allowed.status.success(),
        "{}",
        String::from_utf8_lossy(&allowed.stderr)
    );
    assert!(String::from_utf8_lossy(&allowed.stdout).contains("\"consistent\": true"));
    Ok(())
}

#[test]
fn offline_backup_cli_verifies_restores_and_exports_without_replacing_existing_data() -> TestResult
{
    let temp = tempfile::tempdir()?;
    let source = temp.path().join("source");
    seed_file(&source)?;
    let backup = temp.path().join("backup");
    let restored = temp.path().join("restored");
    let exported = temp.path().join("exported");
    let store = Store::open(&source)?;
    let refused = cli(&[
        "backup".as_ref(),
        "--data-dir".as_ref(),
        source.as_os_str(),
        "--destination".as_ref(),
        backup.as_os_str(),
    ])
    .output()?;
    assert!(!refused.status.success());
    assert!(!backup.exists());
    drop(store);
    for args in [
        vec![
            "backup".as_ref(),
            "--data-dir".as_ref(),
            source.as_os_str(),
            "--destination".as_ref(),
            backup.as_os_str(),
        ],
        vec![
            "verify-backup".as_ref(),
            "--backup-dir".as_ref(),
            backup.as_os_str(),
        ],
        vec![
            "restore".as_ref(),
            "--backup-dir".as_ref(),
            backup.as_os_str(),
            "--data-dir".as_ref(),
            restored.as_os_str(),
        ],
        vec![
            "check".as_ref(),
            "--data-dir".as_ref(),
            restored.as_os_str(),
        ],
        vec![
            "export".as_ref(),
            "--data-dir".as_ref(),
            restored.as_os_str(),
            "--vault-id".as_ref(),
            VAULT.as_ref(),
            "--destination".as_ref(),
            exported.as_os_str(),
        ],
    ] {
        let result = cli(&args).output()?;
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    assert_eq!(std::fs::read(exported.join("Note.md"))?, b"original\r\n");
    assert!(exported.join("Empty").is_dir());
    assert!(!exported.join("metadata").exists());
    let refused = cli(&[
        "restore".as_ref(),
        "--backup-dir".as_ref(),
        backup.as_os_str(),
        "--data-dir".as_ref(),
        restored.as_os_str(),
    ])
    .output()?;
    assert!(!refused.status.success());
    assert_eq!(std::fs::read(exported.join("Note.md"))?, b"original\r\n");
    Ok(())
}

#[test]
fn cli_password_recovery_preserves_files_and_requires_the_directory_lock() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    seed_file(&root)?;
    let store = Store::open(&root)?;
    let locked = cli(&[
        "reset-password".as_ref(),
        "--data-dir".as_ref(),
        root.as_os_str(),
        "--password-stdin".as_ref(),
    ])
    .output()?;
    assert!(!locked.status.success());
    drop(store);
    let mut child = cli(&[
        "reset-password".as_ref(),
        "--data-dir".as_ref(),
        root.as_os_str(),
        "--password-stdin".as_ref(),
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()?;
    let replacement = "replacement-synthetic-password";
    writeln!(child.stdin.take().ok_or("missing stdin")?, "{replacement}")?;
    let output = child.wait_with_output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!String::from_utf8_lossy(&output.stdout).contains(replacement));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(replacement));
    let store = Store::open(&root)?;
    assert!(store.login("owner", replacement).is_ok());
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("Note.md"))?,
        b"original\r\n"
    );
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn cli_bootstrap_uses_stdin_without_echoing_or_accepting_password_arguments() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let mut child = cli(&[
        "init".as_ref(),
        "--data-dir".as_ref(),
        root.as_os_str(),
        "--username".as_ref(),
        "owner".as_ref(),
        "--password-stdin".as_ref(),
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()?;
    if let Some(mut input) = child.stdin.take() {
        writeln!(input, "{PASSWORD}")?;
    }
    let output = child.wait_with_output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!String::from_utf8_lossy(&output.stdout).contains(PASSWORD));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(PASSWORD));
    let retry = cli(&[
        "init".as_ref(),
        "--data-dir".as_ref(),
        root.as_os_str(),
        "--username".as_ref(),
        "other".as_ref(),
    ])
    .output()?;
    assert!(!retry.status.success());
    assert!(String::from_utf8_lossy(&retry.stderr).contains("Owner already exists"));
    assert!(Options::parse(
        [
            "init",
            "--data-dir",
            "data",
            "--username",
            "owner",
            "--password",
            PASSWORD
        ]
        .map(Into::into)
    )
    .is_err());
    Ok(())
}

#[test]
fn external_edit_latches_quarantine_and_recovery_never_adopts_or_overwrites_content() -> TestResult
{
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    seed_file(&root)?;
    let store = Store::open(&root)?;
    assert!(!store.check_integrity(false)?.blocked);
    let note = store.layout.files.join(VAULT).join("Note.md");
    std::fs::write(&note, b"changed by another editor")?;
    let mismatch = store.check_integrity(false)?;
    assert!(!mismatch.consistent && mismatch.blocked);
    assert!(matches!(
        store.ensure_writable(),
        Err(Error::IntegrityBlocked)
    ));
    assert!(store.check_integrity(true)?.blocked);
    assert_eq!(std::fs::read(&note)?, b"changed by another editor");
    std::fs::write(&note, b"original\r\n")?;
    assert!(store.check_integrity(false)?.blocked);
    drop(store);
    let store = Store::open(&root)?;
    assert!(matches!(
        store.ensure_writable(),
        Err(Error::IntegrityBlocked)
    ));
    let recovered = store.check_integrity(true)?;
    assert!(recovered.consistent && !recovered.blocked);
    store.ensure_writable()?;
    let db = Connection::open(store.layout.metadata.join("server.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT id FROM files", [], |r| r.get::<_, String>(0))?,
        FILE
    );
    Ok(())
}

#[test]
fn missing_new_renamed_and_empty_folder_changes_are_detected() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    seed_file(&root)?;
    let store = Store::open(&root)?;
    let vault = store.layout.files.join(VAULT);
    std::fs::rename(vault.join("Note.md"), vault.join("Moved.md"))?;
    std::fs::remove_dir(vault.join("Empty"))?;
    std::fs::write(vault.join("New.bin"), [0, 1, 2])?;
    let report = store.check_integrity(false)?;
    assert!(report.blocked);
    assert!(report
        .issues
        .iter()
        .any(|i| i.path.ends_with("Note.md") && i.reason == "missing_entry"));
    assert!(report.issues.iter().any(|i| i.path.ends_with("Empty")));
    assert!(report.issues.iter().any(|i| i.path.ends_with("New.bin")));
    assert!(vault.join("Moved.md").exists());
    Ok(())
}

#[test]
fn config_is_provider_independent_and_rejects_unknown_or_duplicate_options() -> TestResult {
    let temp = tempfile::tempdir()?;
    let config = temp.path().join("server.json");
    std::fs::write(
        &config,
        r#"{"dataDir":"persistent-data","bind":"0.0.0.0:4521","scanIntervalSeconds":7,"contentQuotaBytes":123456789}"#,
    )?;
    let opts = Options::parse(
        ["serve".as_ref(), "--config".as_ref(), config.as_os_str()].map(Into::into),
    )?;
    assert_eq!(opts.command, Action::Serve);
    assert_eq!(opts.config.data_dir, temp.path().join("persistent-data"));
    assert_eq!(opts.config.bind.to_string(), "0.0.0.0:4521");
    assert_eq!(opts.config.scan_interval_seconds, 7);
    assert_eq!(opts.config.content_quota_bytes, 123456789);
    let overridden = Options::parse(
        [
            "serve".as_ref(),
            "--config".as_ref(),
            config.as_os_str(),
            "--bind".as_ref(),
            "[::1]:0".as_ref(),
        ]
        .map(Into::into),
    )?;
    assert_eq!(overridden.config.bind.to_string(), "[::1]:0");
    assert!(
        Options::parse(["serve", "--data-dir", "a", "--data-dir", "b"].map(Into::into)).is_err()
    );
    assert!(Options::parse(
        ["serve", "--data-dir", "a", "--scan-interval-seconds", "0"].map(Into::into)
    )
    .is_err());
    std::fs::write(&config, r#"{"dataDir":"data","password":"not-allowed"}"#)?;
    assert!(Options::parse(
        ["serve".as_ref(), "--config".as_ref(), config.as_os_str()].map(Into::into)
    )
    .is_err());
    Ok(())
}

#[test]
fn schema_upgrade_checks_checksums_versions_and_single_owner_constraint() -> TestResult {
    let mut db = Connection::open_in_memory()?;
    migrations::migrate(&mut db)?;
    migrations::migrate(&mut db)?;
    assert!(db
        .execute(
            "INSERT INTO owners VALUES (2,'second','second','invalid',0)",
            []
        )
        .is_err());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
        migrations::SCHEMA_VERSION as i64
    );
    db.execute(
        "UPDATE schema_migrations SET checksum='changed' WHERE version=1",
        [],
    )?;
    assert!(matches!(migrations::migrate(&mut db), Err(Error::Schema)));
    let mut future = Connection::open_in_memory()?;
    future.pragma_update(None, "user_version", 999)?;
    assert!(matches!(
        migrations::migrate(&mut future),
        Err(Error::Schema)
    ));
    let mut unknown = Connection::open_in_memory()?;
    unknown.execute_batch("CREATE TABLE unrelated(value TEXT)")?;
    assert!(matches!(
        migrations::migrate(&mut unknown),
        Err(Error::Schema)
    ));
    Ok(())
}

async fn request(
    address: std::net::SocketAddr,
    path: &'static str,
) -> Result<String, Box<dyn std::error::Error>> {
    Ok(
        tokio::task::spawn_blocking(move || -> std::io::Result<String> {
            let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))?;
            stream.set_read_timeout(Some(Duration::from_secs(3)))?;
            write!(
                stream,
                "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
            )?;
            let mut response = String::new();
            stream.read_to_string(&mut response)?;
            Ok(response)
        })
        .await??,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn health_readiness_never_serve_private_files_and_shutdown_releases_listener() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let store = Arc::new(initialized(&root)?);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let running = tokio::spawn(runtime::serve(
        store.clone(),
        listener,
        Duration::from_millis(25),
        async {
            let _ = stopped.await;
        },
    ));
    let health = request(address, "/health").await?;
    assert!(health.starts_with("HTTP/1.1 200"));
    assert!(health.contains("aether-server"));
    assert!(
        !health.contains("dataDir") && !health.contains("password") && !health.contains("owner")
    );
    assert!(request(address, "/ready")
        .await?
        .starts_with("HTTP/1.1 200"));
    for path in [
        "/metadata/server.sqlite",
        "/files/Note.md",
        "/init",
        "/login",
    ] {
        assert!(request(address, path).await?.starts_with("HTTP/1.1 404"));
    }
    std::fs::write(store.layout.files.join("unexpected.md"), "keep")?;
    let mut blocked = false;
    for _ in 0..50 {
        if request(address, "/ready")
            .await?
            .starts_with("HTTP/1.1 503")
        {
            blocked = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(blocked);
    stop.send(()).map_err(|_| "shutdown channel closed")?;
    tokio::time::timeout(Duration::from_secs(5), running).await???;
    assert!(TcpStream::connect(address).is_err());
    assert_eq!(
        std::fs::read_to_string(store.layout.files.join("unexpected.md"))?,
        "keep"
    );
    Ok(())
}

#[test]
fn a_failed_upgrade_keeps_the_previous_schema_and_owner() -> TestResult {
    let mut db = Connection::open_in_memory()?;
    db.pragma_update(None, "foreign_keys", true)?;
    let first = include_str!("../migrations/001_access.sql");
    db.execute_batch(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL)",
    )?;
    db.execute_batch(first)?;
    db.execute(
        "INSERT INTO schema_migrations VALUES (1,?1)",
        [aether_core::files::revision(first.as_bytes())],
    )?;
    db.pragma_update(None, "user_version", 1)?;
    db.execute(
        "INSERT INTO owners VALUES (1,'fixture-owner','retained','fixture-hash',0)",
        [],
    )?;
    db.execute_batch("CREATE TABLE vaults(unrelated TEXT)")?;
    assert!(migrations::migrate(&mut db).is_err());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
        1
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM sqlite_master WHERE name='directories'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    db.execute_batch("DROP TABLE vaults")?;
    migrations::migrate(&mut db)?;
    assert_eq!(
        db.query_row("SELECT username FROM owners", [], |r| r.get::<_, String>(0))?,
        "retained"
    );
    Ok(())
}

fn directory_link(target: &Path, link: &Path) -> TestResult {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)?;
    #[cfg(windows)]
    {
        let output = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()?;
        if !output.status.success() {
            return Err("Could not create isolated junction fixture".into());
        }
    }
    Ok(())
}

#[test]
fn data_directory_links_are_rejected_without_adopting_the_target() -> TestResult {
    let temp = tempfile::tempdir()?;
    let outside = temp.path().join("outside");
    std::fs::create_dir(&outside)?;
    std::fs::write(outside.join("Keep.md"), "outside")?;
    let link = temp.path().join("linked");
    directory_link(&outside, &link)?;
    assert!(Store::open(&link).is_err());
    assert!(!outside.join("format.json").exists());
    assert_eq!(std::fs::read_to_string(outside.join("Keep.md"))?, "outside");
    Ok(())
}

#[test]
fn replacing_a_managed_area_with_a_link_blocks_without_listing_external_files() -> TestResult {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("data");
    let store = initialized(&root)?;
    let outside = temp.path().join("outside");
    std::fs::create_dir(&outside)?;
    std::fs::write(outside.join("Do-not-enumerate.md"), "outside")?;
    std::fs::rename(&store.layout.files, root.join("files-backup"))?;
    directory_link(&outside, &store.layout.files)?;
    let report = store.check_integrity(false)?;
    assert!(report.blocked);
    assert!(!report
        .issues
        .iter()
        .any(|i| i.path.contains("Do-not-enumerate")));
    assert_eq!(
        std::fs::read_to_string(outside.join("Do-not-enumerate.md"))?,
        "outside"
    );
    Ok(())
}
