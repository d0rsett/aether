use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn upload_group_and_passive_ranges_use_authenticated_http() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store.clone()).await;
    let (cookie, csrf, device) = login(address).await;
    let headers = format!(
        "Origin: https://aether.example.test\r\nCookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    );
    let bytes = b"ID3 synthetic audio data";
    let hash = aether_core::files::revision(bytes);
    let upload = "upl_00000000000000000000000000000001";
    let upload_path = format!("/api/uploads/{VAULT}/{upload}");
    let mut op: Value = serde_json::from_str(&operation(&device, 1, None, bytes))?;
    op["message"]["changes"][0]["path"] = json!("sound.mp3");
    op["message"]["changes"][0]["content"] =
        json!({"kind":"upload","uploadId":upload,"sha256":hash,"byteLength":bytes.len()});
    let mut note: Value = serde_json::from_str(&operation(&device, 1, None, b"![[sound.mp3]]"))?;
    note["message"]["changes"][0]["fileId"] = json!("fil_00000000000000000000000000000002");
    op["message"]["changes"]
        .as_array_mut()
        .expect("changes")
        .push(note["message"]["changes"][0].clone());
    let missing = request(
        address,
        "POST",
        "/api/operations",
        &headers,
        &op.to_string(),
    )
    .await;
    assert_eq!(missing.status, 400);
    assert_eq!(missing.json()["error"]["code"], "upload_not_ready");
    assert!(std::fs::read_dir(store.layout.files.join(VAULT))?
        .next()
        .is_none());
    let wrong = format!("{headers}X-Content-Sha256: {}\r\n", "0".repeat(64));
    assert_eq!(
        request_typed(
            address,
            "PUT",
            &upload_path,
            &wrong,
            bytes,
            "application/octet-stream"
        )
        .await
        .status,
        400
    );
    let valid = format!("{headers}X-Content-Sha256: {hash}\r\n");
    let interrupted = format!("PUT {upload_path} HTTP/1.1\r\nHost: aether.example.test\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\n{valid}\r\n",bytes.len());
    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))
            .expect("owned upload connection");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        stream
            .write_all(interrupted.as_bytes())
            .expect("upload headers");
        stream.write_all(&bytes[..5]).expect("partial body");
        stream
            .shutdown(std::net::Shutdown::Write)
            .expect("interrupted request");
        let mut response = Vec::new();
        if let Err(error) = stream.read_to_end(&mut response) {
            assert!(
                matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                ),
                "{error}"
            );
        }
    })
    .await?;
    let staged: i64 = store.connection()?.query_row(
        "SELECT count(*) FROM initial_blobs WHERE id=?1",
        [upload],
        |r| r.get(0),
    )?;
    assert_eq!(staged, 0);
    for _ in 0..2 {
        assert_eq!(
            request_typed(
                address,
                "PUT",
                &upload_path,
                &valid,
                bytes,
                "application/octet-stream"
            )
            .await
            .status,
            204
        );
    }
    // Completing a blob alone never publishes a file or a link.
    assert!(std::fs::read_dir(store.layout.files.join(VAULT))?
        .next()
        .is_none());
    let committed = request(
        address,
        "POST",
        "/api/operations",
        &headers,
        &op.to_string(),
    )
    .await;
    assert_eq!(
        committed.json()["message"]["outcome"]["status"],
        "committed"
    );
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("sound.mp3"))?,
        bytes
    );
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("Note.md"))?,
        b"![[sound.mp3]]"
    );
    let path = format!("/api/vaults/{VAULT}/files/{FILE}/media");
    assert_eq!(request(address, "GET", &path, "", "").await.status, 401);
    let full = request(address, "GET", &path, &headers, "").await;
    assert_eq!(full.status, 200);
    assert_eq!(full.body, bytes);
    assert_eq!(full.header("content-type"), Some("audio/mpeg"));
    assert_eq!(full.header("content-disposition"), Some("attachment"));
    let resolved = request(
        address,
        "POST",
        &format!("/api/vaults/{VAULT}/attachment"),
        &headers,
        &json!({"fileId":"fil_00000000000000000000000000000002","target":"sound.mp3","wiki":true})
            .to_string(),
    )
    .await;
    assert_eq!(resolved.status, 200);
    assert_eq!(resolved.json()["fileId"], FILE);
    let planning = json!({"fileId":"fil_00000000000000000000000000000002", "name":"sound.mp3",
        "content":{"kind":"upload","uploadId":upload,"sha256":hash,"byteLength":bytes.len()},
        "rootImages":false,"preferences":{}});
    let plan_path = format!("/api/vaults/{VAULT}/attachment-plan");
    let planned = request(address, "POST", &plan_path, &headers, &planning.to_string()).await;
    assert_eq!(planned.status, 200);
    assert_eq!(planned.json()["path"], "sound 1.mp3");
    assert_eq!(planned.json()["link"], "![[sound 1.mp3]]");
    assert!(!store.layout.files.join(VAULT).join("sound 1.mp3").exists());
    let (other_cookie, other_csrf, _) = login(address).await;
    let other_headers = format!("Origin: https://aether.example.test\r\nCookie: {other_cookie}\r\nX-CSRF-Token: {other_csrf}\r\n");
    let wrong_device = request(
        address,
        "POST",
        &plan_path,
        &other_headers,
        &planning.to_string(),
    )
    .await;
    assert_eq!(wrong_device.json()["error"]["code"], "upload_not_ready");
    for target in [
        "../../outside.mp3",
        "https://outside.test/sound.mp3",
        ".aether/key",
    ] {
        let denied = request(
            address,
            "POST",
            &format!("/api/vaults/{VAULT}/attachment"),
            &headers,
            &json!({"fileId":"fil_00000000000000000000000000000002","target":target,"wiki":true})
                .to_string(),
        )
        .await;
        assert_eq!(denied.status, 404);
    }
    assert_eq!(full.header("x-content-type-options"), Some("nosniff"));
    assert!(full
        .header("content-security-policy")
        .expect("CSP")
        .contains("sandbox"));
    for (range, expected) in [
        ("bytes=0-2", &bytes[..3]),
        ("bytes=-4", &bytes[bytes.len() - 4..]),
        ("bytes=4-", &bytes[4..]),
    ] {
        let part = request(
            address,
            "GET",
            &path,
            &format!("{headers}Range: {range}\r\n"),
            "",
        )
        .await;
        assert_eq!(part.status, 206);
        assert_eq!(part.body, expected);
        assert!(part.header("content-range").is_some());
    }
    assert_eq!(
        request(
            address,
            "GET",
            &path,
            &format!("{headers}Range: bytes=0-1,4-5\r\n"),
            ""
        )
        .await
        .status,
        416
    );
    let no_validator = request(
        address,
        "GET",
        &path,
        &format!("{headers}Range: bytes=0-2\r\nIf-Range: unknown\r\n"),
        "",
    )
    .await;
    assert_eq!(no_validator.status, 200);
    assert_eq!(no_validator.body, bytes);
    let mut collision: Value = serde_json::from_str(&operation(&device, 3, None, b"different"))?;
    collision["message"]["changes"][0]["fileId"] = json!("fil_00000000000000000000000000000003");
    collision["message"]["changes"][0]["path"] = json!("sound.mp3");
    let rejected = request(
        address,
        "POST",
        "/api/operations",
        &headers,
        &collision.to_string(),
    )
    .await;
    assert_eq!(
        rejected.json()["message"]["outcome"]["error"]["code"],
        "conflict"
    );
    assert_eq!(
        std::fs::read(store.layout.files.join(VAULT).join("sound.mp3"))?,
        bytes
    );
    stop.send(()).expect("stop");
    running.await??;
    Ok(())
}
