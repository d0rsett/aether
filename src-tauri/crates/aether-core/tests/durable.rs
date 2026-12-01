use aether_core::{files::revision, vault::Vault};
use std::fs;
type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn durable_bytes_are_bounded_scoped_and_never_clobber_existing_files() -> TestResult {
    let temp = tempfile::tempdir()?;
    let stage = tempfile::tempdir()?;
    let vault = Vault::open(temp.path())?;
    let staging = Vault::open(stage.path())?;
    let bytes = b"\xef\xbb\xbf\0\xff\r\n";
    let hash = revision(bytes);
    staging.stage_bytes("file", bytes)?;
    vault.create_directory_durable("Nested")?;
    vault.publish_staged("Nested/Note.md", &staging, "file", &hash)?;
    assert_eq!(
        vault.read_bytes("Nested/Note.md", bytes.len() as u64)?,
        bytes
    );
    assert!(vault
        .read_bytes("Nested/Note.md", bytes.len() as u64 - 1)
        .is_err());
    staging.stage_bytes("file", b"replacement")?;
    assert!(vault
        .publish_staged(
            "Nested/Note.md",
            &staging,
            "file",
            &revision(b"replacement")
        )
        .is_err());
    assert!(vault
        .publish_staged("Other.md", &staging, "file", &hash)
        .is_err());
    assert!(vault
        .remove_bytes_checked("Nested/Note.md", "wrong", 1024)
        .is_err());
    assert_eq!(vault.read_bytes("Nested/Note.md", 1024)?, bytes);
    for path in ["../escape", ".aether/state", "C:/escape", "x\\y", "CON"] {
        assert!(vault.read_bytes(path, 1024).is_err());
        assert!(staging.stage_bytes(path, b"bytes").is_err());
        assert!(vault
            .publish_staged(path, &staging, "file", &revision(b"replacement"))
            .is_err());
        assert!(vault.remove_bytes_checked(path, &hash, 1024).is_err());
    }
    vault.remove_bytes_checked("Nested/Note.md", &hash, 1024)?;
    assert!(!temp.path().join("Nested/Note.md").exists());
    assert_eq!(fs::read(stage.path().join("file"))?, b"replacement");
    Ok(())
}

#[test]
fn rebuilding_a_stage_never_truncates_a_published_hard_link() -> TestResult {
    let temp = tempfile::tempdir()?;
    let vault = Vault::open(temp.path())?;
    fs::write(temp.path().join("published"), b"published-content")?;
    fs::hard_link(temp.path().join("published"), temp.path().join("stage"))?;
    vault.stage_bytes("stage", b"rebuilt-stage")?;
    assert_eq!(
        fs::read(temp.path().join("published"))?,
        b"published-content"
    );
    assert_eq!(fs::read(temp.path().join("stage"))?, b"rebuilt-stage");
    Ok(())
}

#[test]
fn destination_preflight_matches_actual_filesystem_aliases_and_preserves_originals() -> TestResult {
    let temp = tempfile::tempdir()?;
    let scratch = tempfile::tempdir()?;
    let vault = Vault::open(temp.path())?;
    let staging = Vault::open(scratch.path())?;
    fs::write(temp.path().join("Keep.md"), b"keep")?;
    assert!(vault
        .validate_new_paths(&["Keep.md".into()], &staging)
        .is_err());
    assert!(vault
        .validate_new_paths(&["../escape".into()], &staging)
        .is_err());
    vault.validate_new_paths(
        &["Shared/First.md".into(), "Shared/Nested/Second.md".into()],
        &staging,
    )?;
    assert!(!temp.path().join("Shared").exists());
    for (first, second) in [
        ("Case.md", "case.md"),
        ("é.md", "e\u{301}.md"),
        ("σ.md", "ς.md"),
        ("K.md", "K.md"),
    ] {
        let control = tempfile::tempdir_in(temp.path())?;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(control.path().join(first))?;
        let aliases = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(control.path().join(second))
        {
            Ok(_) => false,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => true,
            Err(error) => return Err(error.into()),
        };
        assert_eq!(
            vault
                .validate_new_paths(&[first.into(), second.into()], &staging)
                .is_err(),
            aliases,
            "{first} / {second}"
        );
    }
    assert!(fs::read_dir(scratch.path())?.next().is_none());
    assert_eq!(fs::read(temp.path().join("Keep.md"))?, b"keep");
    Ok(())
}

#[test]
fn existing_directory_aliases_are_rejected_without_changing_their_spelling() -> TestResult {
    let temp = tempfile::tempdir()?;
    let scratch = tempfile::tempdir()?;
    let vault = Vault::open(temp.path())?;
    let staging = Vault::open(scratch.path())?;
    vault.create_directory("Notes")?;
    vault.validate_new_paths(&["Notes/New.md".into()], &staging)?;
    vault.validate_directory_spelling("Notes")?;
    if temp.path().join("notes").exists() {
        assert!(vault.validate_directory_spelling("notes").is_err());
        assert!(vault
            .validate_new_paths(&["notes/New.md".into()], &staging)
            .is_err());
    }
    assert_eq!(fs::read_dir(temp.path())?.count(), 1);
    assert!(fs::read_dir(temp.path().join("Notes"))?.next().is_none());
    Ok(())
}

#[cfg(unix)]
#[test]
fn durable_bytes_reject_links_in_both_source_and_destination() -> TestResult {
    let temp = tempfile::tempdir()?;
    let outside = tempfile::tempdir()?;
    let stage = tempfile::tempdir()?;
    fs::write(outside.path().join("Keep.md"), b"keep")?;
    std::os::unix::fs::symlink(outside.path(), temp.path().join("escape"))?;
    std::os::unix::fs::symlink(outside.path().join("Keep.md"), stage.path().join("file"))?;
    let vault = Vault::open(temp.path())?;
    let staging = Vault::open(stage.path())?;
    assert!(vault.read_bytes("escape/Keep.md", 1024).is_err());
    assert!(staging.stage_bytes("file", b"lost").is_err());
    assert!(vault
        .publish_staged("New.md", &staging, "file", &revision(b"keep"))
        .is_err());
    assert!(vault
        .remove_bytes_checked("escape/Keep.md", &revision(b"keep"), 1024)
        .is_err());
    assert_eq!(fs::read(outside.path().join("Keep.md"))?, b"keep");
    Ok(())
}
