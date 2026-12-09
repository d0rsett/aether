use super::*;
mod attachments;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::params;
use serde_json::Value;
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
};
use tokio::sync::oneshot;
type TestResult = std::result::Result<(), Box<dyn std::error::Error + Send + Sync>>;
const VAULT: &str = "vlt_00000000000000000000000000000001";
const FILE: &str = "fil_00000000000000000000000000000001";
const EPOCH: &str = "epc_00000000000000000000000000000001";
struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}
impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("JSON response")
    }
}
async fn request(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &str,
) -> Reply {
    request_typed(
        address,
        method,
        path,
        headers,
        body.as_bytes(),
        "application/json",
    )
    .await
}
async fn request_typed(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &[u8],
    content_type: &str,
) -> Reply {
    let mut request=format!("{method} {path} HTTP/1.1\r\nHost: aether.example.test\r\nConnection: close\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{headers}\r\n",body.len()).into_bytes();
    request.extend_from_slice(body);
    tokio::task::spawn_blocking(move || {
        let mut stream =
            TcpStream::connect_timeout(&address, Duration::from_secs(5)).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .expect("timeout");
        stream.write_all(&request).expect("request");
        let mut response = Vec::new();
        stream
            .take(4 * 1024 * 1024)
            .read_to_end(&mut response)
            .expect("response");
        let boundary = response
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("headers");
        let header = std::str::from_utf8(&response[..boundary]).expect("header UTF-8");
        let status = header
            .lines()
            .next()
            .expect("status")
            .split_whitespace()
            .nth(1)
            .expect("code")
            .parse()
            .expect("numeric status");
        let headers = header
            .lines()
            .skip(1)
            .map(|line| {
                let (n, v) = line.split_once(':').expect("header");
                (n.to_lowercase(), v.trim().to_owned())
            })
            .collect();
        Reply {
            status,
            headers,
            body: response[boundary + 4..].to_vec(),
        }
    })
    .await
    .expect("request thread")
}
fn setup(path: &std::path::Path) -> Result<Arc<Store>> {
    let store = Store::open(path)?;
    let owner = store.initialize_owner("fixture", "synthetic-owner-password")?;
    store.connection()?.execute(
        "INSERT INTO vaults VALUES (?1,?2,'Fixture',?3,0)",
        params![VAULT, owner, EPOCH],
    )?;
    aether_core::vault::Vault::open(&store.layout.files)?.create_directory_durable(VAULT)?;
    Ok(Arc::new(store))
}
async fn start(
    store: Arc<Store>,
) -> (
    SocketAddr,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<()>>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let (stop, stopped) = oneshot::channel();
    let running = tokio::spawn(crate::runtime::serve_with_origin(
        store,
        listener,
        Duration::from_secs(60),
        Some(ApiOrigin::parse("https://aether.example.test").expect("origin")),
        async {
            let _ = stopped.await;
        },
    ));
    (address, stop, running)
}
async fn login(address: SocketAddr) -> (String, String, String) {
    let reply = request(
        address,
        "POST",
        "/api/auth/login",
        "Origin: https://aether.example.test\r\n",
        r#"{"username":"fixture","password":"synthetic-owner-password"}"#,
    )
    .await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let cookies: Vec<_> = reply
        .headers
        .iter()
        .filter(|(n, _)| n == "set-cookie")
        .map(|(_, value)| {
            assert!(value.contains("; Secure; SameSite=Strict;"));
            assert!(value.contains("Path=/"));
            if value.starts_with(SESSION_COOKIE) {
                assert!(value.ends_with("; HttpOnly"));
            }
            value.split(';').next().expect("cookie").to_owned()
        })
        .collect();
    assert_eq!(cookies.len(), 2);
    let json = reply.json();
    (
        cookies.join("; "),
        json["csrfToken"].as_str().expect("csrf").to_owned(),
        json["identity"]["deviceId"]
            .as_str()
            .expect("device")
            .to_owned(),
    )
}
fn operation(device: &str, n: u32, revision: Option<u32>, bytes: &[u8]) -> String {
    let content = json!({"kind":"inline","base64":STANDARD.encode(bytes),"sha256":aether_core::files::revision(bytes),"byteLength":bytes.len()});
    let change = if let Some(revision) = revision {
        json!({"kind":"update","fileId":FILE,"expectedRevision":revision.to_string(),"content":content})
    } else {
        json!({"kind":"create","fileId":FILE,"path":"Note.md","content":content})
    };
    json!({"protocolVersion":2,"message":{"type":"operation","vaultId":VAULT,"deviceId":device,"operationId":format!("op_{n:032x}"),"groupId":format!("grp_{n:032x}"),"epoch":EPOCH,"changes":[change]}}).to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn operations_status_requires_live_owner_session_and_contains_only_aggregates() -> TestResult
{
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store).await;
    assert_eq!(
        request(address, "GET", "/api/operations-status", "", "")
            .await
            .status,
        401
    );
    let (cookie, csrf, device) = login(address).await;
    let headers = format!(
        "Origin: https://aether.example.test\r\nCookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    );
    let private = b"PRIVATE-NOTE-CONTENT";
    let issued = request(
        address,
        "POST",
        "/api/devices",
        &headers,
        r#"{"label":"Fixture desktop"}"#,
    )
    .await;
    assert_eq!(issued.status, 201);
    let issued = issued.json();
    let token = issued["token"].as_str().ok_or("missing token")?;
    assert_eq!(
        request(
            address,
            "GET",
            "/api/operations-status",
            &format!("Authorization: Bearer {token}\r\n"),
            ""
        )
        .await
        .status,
        404
    );
    assert_eq!(
        request(
            address,
            "POST",
            "/api/operations",
            &headers,
            &operation(&device, 1, None, private)
        )
        .await
        .status,
        200
    );
    let reply = request(address, "GET", "/api/operations-status", &headers, "").await;
    assert_eq!(reply.status, 200);
    let response = reply.json();
    assert!(response["admittedStorageJobs"].is_u64());
    assert!(response["oldestStorageJobAgeMs"].is_u64());
    let status = &response["storage"];
    assert_eq!(status["liveFileBytes"], private.len());
    assert_eq!(status["pendingOperations"], 0);
    assert_eq!(status["oldestPendingSeconds"], 0);
    assert!(status["metadataDiskBytes"].as_u64().unwrap_or(0) > 0);
    assert_eq!(status.as_object().expect("aggregates").len(), 9);
    let text = String::from_utf8(reply.body)?;
    for secret in ["PRIVATE-NOTE-CONTENT", "Note.md", VAULT, &device, "fixture"] {
        assert!(!text.contains(secret));
    }
    assert_eq!(
        request(address, "POST", "/api/auth/logout", &headers, "{}")
            .await
            .status,
        204
    );
    assert_eq!(
        request(address, "GET", "/api/operations-status", &headers, "")
            .await
            .status,
        401
    );
    let _ = stop.send(());
    running.await??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cookie_login_writes_retries_reads_history_and_logout_use_real_http() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store.clone()).await;
    assert_eq!(
        request(address, "GET", "/api/auth/session", "", "")
            .await
            .status,
        401
    );
    let (cookie, csrf, device) = login(address).await;
    let headers = format!(
        "Origin: https://aether.example.test\r\nCookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    );
    let body = operation(&device, 1, None, b"\xef\xbb\xbfOld\r\n");
    let first = request(address, "POST", "/api/operations", &headers, &body).await;
    assert_eq!(first.status, 200);
    assert_eq!(first.json()["message"]["outcome"]["status"], "committed");
    let replay = request(address, "POST", "/api/operations", &headers, &body).await;
    assert_eq!(first.body, replay.body);
    assert_ne!(first.header("x-request-id"), replay.header("x-request-id"));
    let saved = request(
        address,
        "POST",
        "/api/operations",
        &headers,
        &operation(&device, 2, Some(1), b"New\r\n"),
    )
    .await;
    assert_eq!(saved.status, 200);
    let path = format!("/api/vaults/{VAULT}/files/{FILE}");
    let file = request(address, "GET", &path, &headers, "").await;
    assert_eq!(file.status, 200);
    assert_eq!(file.json()["revision"], "2");
    let binary = request(address, "GET", &format!("{path}/content"), &headers, "").await;
    assert_eq!(binary.status, 200);
    assert_eq!(binary.body, b"New\r\n");
    assert_eq!(
        binary.header("content-type"),
        Some("application/octet-stream")
    );
    let history = request(
        address,
        "GET",
        &format!("{path}/revisions/1/content"),
        &headers,
        "",
    )
    .await;
    assert_eq!(history.status, 200);
    assert_eq!(history.body, b"\xef\xbb\xbfOld\r\n");
    let journal=json!({"protocolVersion":2,"message":{"type":"journal_request","vaultId":VAULT,"after":{"epoch":EPOCH,"sequence":"0"},"limit":100}}).to_string();
    let events = request(address, "POST", "/api/journal", &headers, &journal).await;
    assert_eq!(events.status, 200);
    assert_eq!(
        events.json()["message"]["groups"]
            .as_array()
            .expect("groups")
            .len(),
        2
    );
    let logout = request(address, "POST", "/api/auth/logout", &headers, "").await;
    assert_eq!(logout.status, 204);
    assert_eq!(
        logout
            .headers
            .iter()
            .filter(|(name, v)| name == "set-cookie" && v.contains("Max-Age=0"))
            .count(),
        2
    );
    assert_eq!(
        request(address, "GET", &path, &headers, "").await.status,
        401
    );
    stop.send(()).expect("stop");
    running.await??;
    assert!(!store.check_integrity(false)?.blocked);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn origin_csrf_ambiguous_credentials_and_unknown_targets_are_denied() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store.clone()).await;
    assert_eq!(
        request(
            address,
            "POST",
            "/api/auth/login",
            "",
            r#"{"username":"fixture","password":"synthetic-owner-password"}"#
        )
        .await
        .status,
        403
    );
    let (cookie, csrf, device) = login(address).await;
    let cookie_header = format!("Origin: https://aether.example.test\r\nCookie: {cookie}\r\n");
    assert_eq!(
        request(
            address,
            "POST",
            "/api/operations",
            &cookie_header,
            &operation(&device, 1, None, b"forbidden")
        )
        .await
        .status,
        403
    );
    let cross_origin = format!(
        "Origin: https://evil.example.test\r\nCookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    );
    assert_eq!(
        request(
            address,
            "POST",
            "/api/operations",
            &cross_origin,
            &operation(&device, 1, None, b"forbidden")
        )
        .await
        .status,
        403
    );
    let headers = format!("{cookie_header}X-CSRF-Token: {csrf}\r\n");
    let created = request(
        address,
        "POST",
        "/api/devices",
        &headers,
        r#"{"label":"Laptop"}"#,
    )
    .await;
    assert_eq!(created.status, 201);
    let issued = created.json();
    let token = issued["token"].as_str().expect("token");
    let device = issued["device"]["id"].as_str().expect("device");
    let bearer = format!("Authorization: Bearer {token}\r\n");
    assert_eq!(
        request(
            address,
            "POST",
            "/api/devices",
            &bearer,
            r#"{"label":"Escalated"}"#
        )
        .await
        .status,
        404
    );
    assert_eq!(
        request(
            address,
            "DELETE",
            &format!("/api/devices/{device}"),
            &bearer,
            ""
        )
        .await
        .status,
        404
    );
    let saved = request(
        address,
        "POST",
        "/api/operations",
        &bearer,
        &operation(device, 1, None, b"device"),
    )
    .await;
    assert_eq!(saved.status, 200);
    let ambiguous = format!("{headers}{bearer}");
    assert_eq!(
        request(address, "GET", "/api/auth/session", &ambiguous, "")
            .await
            .status,
        400
    );
    let missing = request(
        address,
        "GET",
        &format!("/api/vaults/{VAULT}/files/fil_ffffffffffffffffffffffffffffffff/content"),
        &bearer,
        "",
    )
    .await;
    let foreign = request(
        address,
        "GET",
        &format!("/api/vaults/vlt_ffffffffffffffffffffffffffffffff/files/{FILE}/content"),
        &bearer,
        "",
    )
    .await;
    assert_eq!(missing.status, 404);
    assert_eq!(foreign.status, 404);
    assert_eq!(missing.json()["error"], foreign.json()["error"]);
    let revoked = request(
        address,
        "DELETE",
        &format!("/api/devices/{device}"),
        &headers,
        "",
    )
    .await;
    assert_eq!(revoked.status, 204);
    assert_eq!(
        request(address, "GET", "/api/auth/session", &bearer, "")
            .await
            .status,
        401
    );
    assert_eq!(
        request(address, "GET", "/api/subscriptions", "", "")
            .await
            .status,
        401
    );
    assert_eq!(
        request(address, "GET", "/api/uploads", "", "").await.status,
        401
    );
    stop.send(()).expect("stop");
    running.await??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bounded_bodies_protocol_negotiation_and_auth_failure_budgets_are_enforced() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store.clone()).await;
    let (cookie, csrf, _) = login(address).await;
    let headers = format!(
        "Origin: https://aether.example.test\r\nCookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    );
    let large = request(address, "POST", "/api/devices", &headers, &" ".repeat(4097)).await;
    assert_eq!(large.status, 413);
    assert_eq!(large.header("cache-control"), Some("no-store"));
    let invalid = request(
        address,
        "POST",
        "/api/journal",
        &format!("{headers}X-Request-Id: caller-secret\r\n"),
        r#"{"protocolVersion":99,"message":{}}"#,
    )
    .await;
    assert_eq!(invalid.status, 426);
    assert_eq!(invalid.json()["error"]["supportedVersions"], json!([2]));
    assert_ne!(invalid.header("x-request-id"), Some("caller-secret"));
    // Anonymous failures cannot spend this authenticated device's request quota.
    for _ in 0..125 {
        assert_eq!(request(address,"GET","/api/auth/session","Authorization: Bearer ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\r\n","").await.status,401);
    }
    assert_eq!(
        request(address, "GET", "/api/auth/session", &headers, "")
            .await
            .status,
        200
    );
    let mut last = 200;
    for _ in 0..125 {
        last = request(address, "GET", "/api/auth/session", &headers, "")
            .await
            .status;
    }
    assert_eq!(last, 429);
    stop.send(()).expect("stop");
    running.await??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelled_waiters_keep_real_workers_bounded_and_shutdown_waits_for_them() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let api = Api::new(store, ApiOrigin::parse("https://aether.example.test")?)?;
    let (ready, mut started) = tokio::sync::mpsc::channel(8);
    let mut releases = Vec::new();
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let state = api.state.clone();
        let ready = ready.clone();
        let (release, wait) = std::sync::mpsc::channel();
        releases.push(release);
        tasks.push(tokio::spawn(async move {
            state
                .work(move |_| {
                    ready.blocking_send(()).map_err(|_| Error::Task)?;
                    wait.recv().map_err(|_| Error::Task)?;
                    Ok(())
                })
                .await
        }));
    }
    for _ in 0..8 {
        tokio::time::timeout(Duration::from_secs(5), started.recv())
            .await?
            .ok_or("worker missing")?;
    }
    assert!(matches!(
        api.state.work(|_| Ok(())).await,
        Err(Error::Protocol(
            ProtocolError::TemporarilyUnavailable { .. }
        ))
    ));
    for task in tasks {
        task.abort();
    }
    assert_eq!(api.state.blocking.available_permits(), 0);
    let (jobs, age_before) = api.state.workload()?;
    assert_eq!(jobs, 8);
    api.stop();
    assert!(tokio::time::timeout(Duration::from_millis(20), api.drain())
        .await
        .is_err());
    let (jobs, age_after) = api.state.workload()?;
    assert_eq!(jobs, 8);
    assert!(age_after > age_before);
    for release in releases {
        release.send(())?;
    }
    tokio::time::timeout(Duration::from_secs(5), api.drain()).await??;
    assert_eq!(api.state.blocking.available_permits(), 8);
    assert_eq!(api.state.workload()?, (0, 0));
    assert!(api.state.work(|_| Ok(())).await.is_err());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_request_body_times_out_and_does_not_consume_a_login_attempt() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let (address, stop, running) = start(store.clone()).await;
    let reply=tokio::task::spawn_blocking(move || {
        let mut stream=TcpStream::connect_timeout(&address,Duration::from_secs(5)).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(22))).expect("timeout");
        stream.write_all(b"POST /api/auth/login HTTP/1.1\r\nHost: aether.example.test\r\nOrigin: https://aether.example.test\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{").expect("partial body");
        let mut response=String::new();stream.read_to_string(&mut response).expect("timeout response");response
    }).await?;
    assert!(reply.starts_with("HTTP/1.1 503"));
    assert!(reply.contains("x-request-id:"));
    assert_eq!(
        store
            .connection()?
            .query_row("SELECT attempts FROM login_attempts", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    assert_eq!(
        request(address, "GET", "/api/auth/session", "", "")
            .await
            .status,
        401
    );
    stop.send(()).expect("stop");
    running.await??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_stalled_reader_is_disconnected_and_releases_response_admission() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = setup(temp.path())?;
    let data = vec![42u8; 8 * 1024 * 1024];
    let hash = aether_core::files::revision(&data);
    std::fs::write(store.layout.files.join(VAULT).join("Blob.bin"), &data)?;
    {
        let mut db = store.connection()?;
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO files VALUES (?1,?2,'Blob.bin',1,0,?3,?4)",
            params![VAULT, FILE, hash, data.len() as i64],
        )?;
        tx.execute(
            "INSERT INTO file_revisions VALUES (?1,?2,1,'Blob.bin',?3,?4,0,NULL,0)",
            params![VAULT, FILE, hash, data.len() as i64],
        )?;
        tx.commit()?;
    }
    drop(data);
    let grant = store.login("fixture", "synthetic-owner-password")?;
    let api = Api::new(
        store.clone(),
        ApiOrigin::parse("https://aether.example.test")?,
    )?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let (force, forced) = tokio::sync::watch::channel(false);
    let listener =
        crate::transport::Listener::new(listener, forced).with_lifetime(Duration::from_secs(2));
    let server = tokio::spawn(std::future::IntoFuture::into_future(axum::serve(
        listener,
        api.router.clone(),
    )));
    let cookie = format!("Cookie: {SESSION_COOKIE}={}\r\n", grant.token.as_str());
    let peer=tokio::task::spawn_blocking(move || {
        let mut peer=TcpStream::connect_timeout(&address,Duration::from_secs(5)).expect("connect");
        peer.set_read_timeout(Some(Duration::from_secs(5))).expect("timeout");
        peer.write_all(format!("GET /api/vaults/{VAULT}/files/{FILE}/content HTTP/1.1\r\nHost: aether.example.test\r\n{cookie}\r\n").as_bytes()).expect("request");
        let mut headers=Vec::new();let mut byte=[0u8;1];
        while !headers.ends_with(b"\r\n\r\n") {peer.read_exact(&mut byte).expect("headers");headers.push(byte[0]);}
        assert!(headers.starts_with(b"HTTP/1.1 200"));
        // Keep the socket alive but never consume the multi-megabyte response.
        peer
    }).await?;
    assert_eq!(api.state.admission.available_permits(), 31);
    tokio::time::timeout(Duration::from_secs(5), async {
        while api.state.admission.available_permits() != 32 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    drop(peer);
    let _ = force.send(true);
    api.stop();
    api.drain().await?;
    server.abort();
    Ok(())
}
