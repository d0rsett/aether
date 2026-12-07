use super::support::*;
use serde_json::{json, Value};
use std::fs;

#[test]
fn malformed_paths_bodies_foreign_vaults_and_revoked_devices_cannot_change_notes() -> TestResult {
    let fixture = Fixture::new()?;
    let foreign = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    for path in [
        "../escape.md",
        "/escape.md",
        "C:/escape.md",
        "A\\escape.md",
        ".aether/state.md",
        "CON.md",
    ] {
        let reply = worker.send(&fixture, &fixture.op(2, vec![create(4, path, b"escape")]))?;
        assert_eq!(reply.status, 400, "{path}");
    }
    for body in [
        b"{\xff".as_slice(),
        b"{\"protocolVersion\":2,\"unexpected\":true}",
        b"{\"protocolVersion\":2,\"message\":null}",
    ] {
        assert_eq!(
            request(
                worker.address,
                "POST",
                "/api/operations",
                &fixture.headers(),
                body
            )?
            .status,
            400
        );
    }
    assert_eq!(
        request(
            worker.address,
            "POST",
            "/api/operations",
            &fixture.headers(),
            &vec![b' '; aether_protocol::MAX_JSON_BYTES + 1]
        )?
        .status,
        413
    );
    let mut wrong_vault: Value =
        serde_json::from_str(&fixture.op(2, vec![update(1, 1, b"foreign")]))?;
    wrong_vault["message"]["vaultId"] = json!("vlt_ffffffffffffffffffffffffffffffff");
    assert_eq!(worker.send(&fixture, &wrong_vault.to_string())?.status, 404);
    let mut impersonated: Value =
        serde_json::from_str(&fixture.op(2, vec![update(1, 1, b"foreign")]))?;
    impersonated["message"]["deviceId"] = json!(foreign.device);
    assert_eq!(
        worker.send(&fixture, &impersonated.to_string())?.status,
        404
    );
    assert_eq!(
        request(
            worker.address,
            "GET",
            &format!("/api/vaults/{VAULT}/files/{}/content", file(1)),
            &foreign.headers(),
            b""
        )?
        .status,
        401
    );
    assert_eq!(
        journal(&worker, &fixture)?["message"]["groups"]
            .as_array()
            .ok_or("groups missing")?
            .len(),
        1
    );
    assert_eq!(
        fs::read(fixture.root.join("files").join(VAULT).join("A.md"))?,
        BEFORE
    );
    assert!(!fixture
        .root
        .parent()
        .ok_or("parent missing")?
        .join("escape.md")
        .exists());
    let login = request(
        worker.address,
        "POST",
        "/api/auth/login",
        &format!("Origin: {ORIGIN}\r\n"),
        json!({"username":"fixture","password":PASSWORD})
            .to_string()
            .as_bytes(),
    )?;
    assert_eq!(login.status, 200);
    let cookies = login
        .headers
        .iter()
        .filter(|(name, _)| name == "set-cookie")
        .map(|(_, value)| value.split(';').next().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("; ");
    let csrf = login.json()?["csrfToken"]
        .as_str()
        .ok_or("CSRF missing")?
        .to_owned();
    let owner_headers =
        format!("Cookie: {cookies}\r\nOrigin: {ORIGIN}\r\nX-CSRF-Token: {csrf}\r\n");
    assert_eq!(
        request(
            worker.address,
            "DELETE",
            &format!("/api/devices/{}", fixture.device),
            &owner_headers,
            b""
        )?
        .status,
        204
    );
    for (method, path, body) in [
        ("POST", "/api/operations".to_owned(), fixture.baseline()),
        (
            "GET",
            format!("/api/vaults/{VAULT}/files/{}/content", file(1)),
            String::new(),
        ),
        (
            "GET",
            format!("/api/vaults/{VAULT}/files/{}/revisions/1/content", file(1)),
            String::new(),
        ),
        ("POST", "/api/journal".to_owned(), "{}".into()),
    ] {
        assert_eq!(
            request(
                worker.address,
                method,
                &path,
                &fixture.headers(),
                body.as_bytes()
            )?
            .status,
            401
        );
    }
    worker.stop()?;
    let store = crate::storage::Store::open(&fixture.root)?;
    assert!(!store.check_integrity(false)?.blocked);
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT count(*) FROM journal_events", [], |r| r
                .get::<_, i64>(0))?,
        1
    );
    Ok(())
}

fn directory_link(link: &std::path::Path, target: &std::path::Path) -> TestResult {
    #[cfg(windows)]
    {
        use std::{os::windows::process::CommandExt, process::Command};
        let output = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .creation_flags(0x0800_0000)
            .output()?;
        if !output.status.success() {
            return Err("cannot create isolated junction fixture".into());
        }
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)?;
    Ok(())
}

#[test]
fn actual_directory_links_block_http_writes_without_touching_outside_content() -> TestResult {
    let fixture = Fixture::new()?;
    let outside = tempfile::tempdir()?;
    fs::write(outside.path().join("Keep.md"), b"outside-must-stay")?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    let link = fixture.root.join("files").join(VAULT).join("Link");
    directory_link(&link, outside.path())?;
    let op = fixture.op(2, vec![create(4, "Link/Escape.md", b"scoped-content")]);
    assert_eq!(worker.send(&fixture, &op)?.status, 503);
    assert_eq!(
        fs::read(outside.path().join("Keep.md"))?,
        b"outside-must-stay"
    );
    assert!(!outside.path().join("Escape.md").exists());
    worker.stop()?;
    #[cfg(windows)]
    fs::remove_dir(&link)?;
    #[cfg(unix)]
    fs::remove_file(&link)?;
    {
        let store = crate::storage::Store::open(&fixture.root)?;
        assert_eq!(
            store
                .connection()?
                .query_row("SELECT count(*) FROM journal_events", [], |r| r
                    .get::<_, i64>(0))?,
            1
        );
        assert!(!store.check_integrity(true)?.blocked);
    }
    let mut restarted = Worker::start(&fixture, None)?;
    assert_eq!(restarted.send(&fixture, &op)?.status, 200);
    assert_eq!(
        fs::read(
            fixture
                .root
                .join("files")
                .join(VAULT)
                .join("Link/Escape.md")
        )?,
        b"scoped-content"
    );
    assert!(!outside.path().join("Escape.md").exists());
    restarted.stop()?;
    Ok(())
}
