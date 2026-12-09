use super::*;

const ORIGINAL: &[u8] = b"\xef\xbb\xbf# Backup\r\n[[Other]]\r\n";

#[test]
fn legacy_schema_backup_migrates_in_staging_without_modifying_the_backup() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = Store::open(&temp.path().join("source"))?;
    let owner = store.initialize_owner("fixture", "synthetic-owner-password")?;
    let hash: String =
        store
            .connection()?
            .query_row("SELECT password_hash FROM owners", [], |row| row.get(0))?;
    let backup = temp.path().join("backup");
    let mut manifest = store.backup(&backup)?;
    let database = backup.join("data/metadata/server.sqlite");
    std::fs::remove_file(&database)?;
    {
        let db = rusqlite::Connection::open(&database)?;
        let sql = include_str!("../../../migrations/001_access.sql");
        db.execute_batch(
            "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL)",
        )?;
        db.execute_batch(sql)?;
        db.execute(
            "INSERT INTO schema_migrations VALUES(1,?1)",
            [revision(sql.as_bytes())],
        )?;
        db.execute(
            "INSERT INTO owners VALUES(1,?1,'fixture',?2,0)",
            params![owner, hash],
        )?;
        db.pragma_update(None, "user_version", 1)?;
    }
    manifest.schema_version = 1;
    manifest.entries.insert(
        "data/metadata/server.sqlite".into(),
        aether_core::inventory::Stamp::File {
            sha256: aether_core::files::file_revision(&database)?,
            bytes: std::fs::metadata(&database)?.len(),
        },
    );
    std::fs::write(backup.join("manifest.json"), serde_json::to_vec(&manifest)?)?;
    crate::backup::verify(&backup)?;
    let target = temp.path().join("restored");
    crate::backup::restore(&backup, &target, false)?;
    let restored = Store::open(&target)?;
    assert_eq!(
        restored
            .login("fixture", "synthetic-owner-password")?
            .identity
            .owner_id,
        owner
    );
    let schema: i64 = restored
        .connection()?
        .pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(schema, crate::migrations::SCHEMA_VERSION as i64);
    assert_eq!(crate::backup::verify(&backup)?.schema_version, 1);
    Ok(())
}

#[test]
fn backup_verification_rejects_future_formats_truncation_and_modified_schema() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, _) = setup(&temp.path().join("source"))?;
    let output = temp.path().join("backup");
    store.backup(&output)?;
    let manifest_path = output.join("manifest.json");
    let original = std::fs::read(&manifest_path)?;
    for (field, value) in [
        ("formatVersion", serde_json::json!(999)),
        ("protocolVersion", serde_json::json!(999)),
        ("schemaVersion", serde_json::json!(999)),
        ("serverVersion", serde_json::json!("999.0.0")),
    ] {
        let mut manifest: serde_json::Value = serde_json::from_slice(&original)?;
        manifest[field] = value;
        std::fs::write(&manifest_path, serde_json::to_vec(&manifest)?)?;
        assert!(crate::backup::verify(&output).is_err());
    }
    std::fs::write(&manifest_path, &original)?;
    let database = output.join("data/metadata/server.sqlite");
    {
        let db = rusqlite::Connection::open(&database)?;
        db.execute(
            "UPDATE schema_migrations SET checksum='modified' WHERE version=1",
            [],
        )?;
    }
    let mut manifest: crate::backup::Manifest = serde_json::from_slice(&original)?;
    manifest.entries.insert(
        "data/metadata/server.sqlite".into(),
        aether_core::inventory::Stamp::File {
            sha256: aether_core::files::file_revision(&database)?,
            bytes: std::fs::metadata(&database)?.len(),
        },
    );
    std::fs::write(&manifest_path, serde_json::to_vec(&manifest)?)?;
    assert!(matches!(crate::backup::verify(&output), Err(Error::Schema)));
    std::fs::write(&database, b"truncated SQLite")?;
    assert!(crate::backup::verify(&output).is_err());
    assert!(crate::backup::restore(&output, &temp.path().join("refused"), false).is_err());
    assert!(!temp.path().join("refused").exists());
    Ok(())
}

#[test]
fn backup_includes_committed_wal_and_export_remains_an_ordinary_folder() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(&temp.path().join("source"))?;
    store
        .connection()?
        .pragma_update(None, "wal_autocheckpoint", 0)?;
    committed(&store.apply(
        &actor,
        operation(
            1,
            vec![
                create(1, "Note.md", ORIGINAL),
                create(2, "Image.bin", b"\0\xff\r\n"),
            ],
        ),
    )?);
    let source = store.layout.files.join(VAULT);
    std::fs::create_dir(source.join("Empty"))?;
    store
        .connection()?
        .execute("INSERT INTO directories VALUES(?1,'Empty')", [VAULT])?;
    store.connection()?.execute(
        "INSERT INTO directory_versions VALUES(?1,'Empty',1,0)",
        [VAULT],
    )?;
    assert!(std::fs::metadata(store.layout.metadata.join("server.sqlite-wal"))?.len() > 0);
    let backup = temp.path().join("backup");
    let manifest = store.backup(&backup)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&backup)?.permissions().mode() & 0o077, 0);
    }
    assert!(manifest.entries.contains_key("data/metadata/server.sqlite"));
    assert!(!manifest
        .entries
        .keys()
        .any(|path| path.ends_with("-wal") || path.ends_with("writer.lock")));
    crate::backup::verify(&backup)?;
    let output = temp.path().join("export");
    store.export_vault(&vault(), &output)?;
    assert_eq!(std::fs::read(output.join("Note.md"))?, ORIGINAL);
    assert_eq!(std::fs::read(output.join("Image.bin"))?, b"\0\xff\r\n");
    assert!(output.join("Empty").is_dir());
    assert!(!output.join("metadata").exists());
    assert!(!output.join(".aether").exists());
    let restored_path = temp.path().join("restored");
    crate::backup::restore(&backup, &restored_path, true)?;
    let restored = Store::open(&restored_path)?;
    let actor = restored.device_actor(TOKEN)?;
    assert_eq!(
        restored.read_file(&actor, &vault(), &file(1))?.bytes,
        ORIGINAL
    );
    assert!(restored.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn restore_rotates_epochs_and_revokes_access_without_overwriting_newer_source() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(&temp.path().join("source"))?;
    committed(&store.apply(&actor, operation(1, vec![create(1, "Note.md", ORIGINAL)]))?);
    let session = store.login("fixture", "synthetic-owner-password")?;
    let backup = temp.path().join("backup");
    store.backup(&backup)?;
    committed(&store.apply(
        &actor,
        operation(2, vec![update(1, 1, b"newer live source")]),
    )?);
    for (name, preserve) in [("safe", false), ("trusted", true)] {
        let target = temp.path().join(name);
        crate::backup::restore(&backup, &target, preserve)?;
        let restored = Store::open(&target)?;
        assert!(restored.session_actor(&session.token, None, false).is_err());
        assert_eq!(restored.device_actor(TOKEN).is_ok(), preserve);
        let grant = restored.login("fixture", "synthetic-owner-password")?;
        let (owner, _) = restored.session_actor(&grant.token, None, false)?;
        let epoch: String =
            restored
                .connection()?
                .query_row("SELECT epoch FROM vaults", [], |row| row.get(0))?;
        assert_ne!(epoch, EPOCH);
        assert_eq!(
            restored.read_file(&owner, &vault(), &file(1))?.bytes,
            ORIGINAL
        );
        assert!(matches!(
            restored.journal(
                &owner,
                &JournalRequest {
                    vault_id: vault(),
                    after: Cursor {
                        epoch: scalar(EPOCH)?,
                        sequence: scalar("0")?
                    },
                    through: None,
                    limit: 1
                }
            ),
            Err(Error::Protocol(ProtocolError::EpochMismatch { .. }))
        ));
        assert!(restored.check_integrity(false)?.consistent);
    }
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"newer live source"
    );
    crate::backup::verify(&backup)?;
    Ok(())
}

#[test]
fn corrupt_or_occupied_backups_fail_without_publishing_or_replacing_data() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(&temp.path().join("source"))?;
    committed(&store.apply(&actor, operation(1, vec![create(1, "Note.md", ORIGINAL)]))?);
    let backup = temp.path().join("backup");
    store.backup(&backup)?;
    assert!(store.backup(&backup).is_err());
    assert!(store
        .backup(&store.layout.root.join("unsafe-backup"))
        .is_err());
    let occupied = temp.path().join("occupied");
    std::fs::create_dir(&occupied)?;
    std::fs::write(occupied.join("keep.md"), b"keep")?;
    assert!(crate::backup::restore(&backup, &occupied, false).is_err());
    assert_eq!(std::fs::read(occupied.join("keep.md"))?, b"keep");
    std::fs::write(
        backup.join(format!("data/files/{VAULT}/Note.md")),
        b"corrupt",
    )?;
    assert!(crate::backup::verify(&backup).is_err());
    let target = temp.path().join("refused");
    assert!(crate::backup::restore(&backup, &target, false).is_err());
    assert!(!target.exists());
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, ORIGINAL);
    Ok(())
}
