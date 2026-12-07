use crate::storage::Store;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::params;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

pub(super) type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub(super) const VAULT: &str = "vlt_00000000000000000000000000000001";
pub(super) const EPOCH: &str = "epc_00000000000000000000000000000001";
pub(super) const ORIGIN: &str = "https://aether.example.test";
pub(super) const PASSWORD: &str = "synthetic-acceptance-password";
pub(super) const BEFORE: &[u8] = b"\xef\xbb\xbf# Before\r\n";
pub(super) const AFTER: &[u8] = b"\xef\xbb\xbf# After\r\n";

pub(super) struct Fixture {
    pub root: PathBuf,
    pub control: PathBuf,
    pub device: String,
    pub token: Zeroizing<String>,
    _temp: tempfile::TempDir,
    _volume: Option<tempfile::TempDir>,
}
impl Fixture {
    pub fn new() -> TestResult<Self> {
        Self::create(None)
    }
    #[cfg(target_os = "linux")]
    pub fn on_volume(volume: &Path) -> TestResult<Self> {
        Self::create(Some(volume))
    }
    fn create(volume: Option<&Path>) -> TestResult<Self> {
        let temp = tempfile::tempdir()?;
        let data = volume.map(tempfile::tempdir_in).transpose()?;
        let root = data
            .as_ref()
            .map_or_else(|| temp.path().join("data"), |d| d.path().join("data"));
        let control = temp.path().join("control");
        fs::create_dir(&control)?;
        let store = Store::open(&root)?;
        let owner = store.initialize_owner("fixture", PASSWORD)?;
        let session = store.login("fixture", PASSWORD)?;
        let (actor, _) = store.session_actor(&session.token, Some(&session.csrf), true)?;
        let device = store.issue_device(&actor, "Acceptance client")?;
        store.connection()?.execute(
            "INSERT INTO vaults VALUES (?1,?2,'Synthetic acceptance',?3,0)",
            params![VAULT, owner, EPOCH],
        )?;
        aether_core::vault::Vault::open(&store.layout.files)?.create_directory_durable(VAULT)?;
        drop(store);
        Ok(Self {
            root,
            control,
            device: device.device.id,
            token: device.token,
            _temp: temp,
            _volume: data,
        })
    }
    pub fn headers(&self) -> String {
        format!("Authorization: Bearer {}\r\n", self.token.as_str())
    }
    pub fn op(&self, n: u32, changes: Vec<Value>) -> String {
        json!({"protocolVersion":2,"message":{"type":"operation","vaultId":VAULT,"deviceId":self.device,"operationId":format!("op_{n:032x}"),"groupId":format!("grp_{n:032x}"),"epoch":EPOCH,"changes":changes}}).to_string()
    }
    pub fn baseline(&self) -> String {
        self.op(
            1,
            vec![
                create(1, "A.md", BEFORE),
                create(2, "B.md", b"keep-b"),
                create(3, "D.md", b"deleted-content"),
            ],
        )
    }
    pub fn change(&self) -> String {
        self.op(2,vec![
        json!({"kind":"rename","fileId":file(1),"expectedRevision":"1","path":"Renamed.md","content":content(AFTER)}),
        json!({"kind":"rename","fileId":file(2),"expectedRevision":"1","path":"Moved.md"}),
        create(4,"Nested/C.bin",b"\0\xff\r\n"),
        json!({"kind":"delete","fileId":file(3),"expectedRevision":"1"}),
    ])
    }
}
pub(super) fn file(n: u32) -> String {
    format!("fil_{n:032x}")
}
pub(super) fn content(bytes: &[u8]) -> Value {
    json!({"kind":"inline","base64":STANDARD.encode(bytes),"sha256":aether_core::files::revision(bytes),"byteLength":bytes.len()})
}
pub(super) fn create(id: u32, path: &str, bytes: &[u8]) -> Value {
    json!({"kind":"create","fileId":file(id),"path":path,"content":content(bytes)})
}
pub(super) fn update(id: u32, revision: u32, bytes: &[u8]) -> Value {
    json!({"kind":"update","fileId":file(id),"expectedRevision":revision.to_string(),"content":content(bytes)})
}
pub(super) struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Reply {
    pub fn json(&self) -> TestResult<Value> {
        Ok(serde_json::from_slice(&self.body)?)
    }
}
pub(super) fn open_request(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &[u8],
) -> TestResult<TcpStream> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: aether.example.test\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n",body.len())?;
    stream.write_all(body)?;
    Ok(stream)
}
pub(super) fn request(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &[u8],
) -> TestResult<Reply> {
    let stream = open_request(address, method, path, headers, body)?;
    let mut response = Vec::new();
    stream.take(4 * 1024 * 1024).read_to_end(&mut response)?;
    let boundary = response
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("response incomplete")?;
    let text = std::str::from_utf8(&response[..boundary])?;
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .ok_or("status missing")?
        .parse()?;
    let headers = text
        .lines()
        .skip(1)
        .map(|line| {
            let (n, v) = line.split_once(':').ok_or("malformed header")?;
            Ok((n.to_lowercase(), v.trim().to_owned()))
        })
        .collect::<TestResult<_>>()?;
    Ok(Reply {
        status,
        headers,
        body: response[boundary + 4..].to_vec(),
    })
}
pub(super) struct Worker {
    child: Child,
    pub address: SocketAddr,
    control: PathBuf,
}
impl Worker {
    pub fn start(fixture: &Fixture, pause: Option<&str>) -> TestResult<Self> {
        for name in ["address", "paused", "resume", "armed"] {
            match fs::remove_file(fixture.control.join(name)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        let mut command = Command::new(std::env::current_exe()?);
        command
            .args(["--exact", "acceptance::http_worker", "--nocapture"])
            .env("AETHER_ACCEPTANCE_ROOT", &fixture.root)
            .env("AETHER_ACCEPTANCE_CONTROL", &fixture.control)
            .env_remove("AETHER_ACCEPTANCE_PAUSE")
            .stdout(Stdio::null())
            .stderr(fs::File::create(fixture.control.join("worker.log"))?);
        if let Some(point) = pause {
            command.env("AETHER_ACCEPTANCE_PAUSE", point);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let child = command.spawn()?;
        let mut worker = Self {
            child,
            address: "127.0.0.1:0".parse()?,
            control: fixture.control.clone(),
        };
        worker.wait("address")?;
        worker.address = fs::read_to_string(worker.control.join("address"))?.parse()?;
        assert_eq!(
            request(worker.address, "GET", "/ready", "", b"")?.status,
            200
        );
        Ok(worker)
    }
    pub fn wait(&mut self, marker: &str) -> TestResult {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !self.control.join(marker).exists() {
            if let Some(status) = self.child.try_wait()? {
                return Err(format!("test worker exited before {marker}: {status}").into());
            }
            if Instant::now() >= deadline {
                return Err(format!("test worker did not reach {marker}").into());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(())
    }
    pub fn arm(&self) -> TestResult {
        fs::write(self.control.join("armed"), b"ready")?;
        Ok(())
    }
    pub fn resume(&self) -> TestResult {
        fs::write(self.control.join("resume"), b"ready")?;
        Ok(())
    }
    pub fn send(&self, fixture: &Fixture, body: &str) -> TestResult<Reply> {
        request(
            self.address,
            "POST",
            "/api/operations",
            &fixture.headers(),
            body.as_bytes(),
        )
    }
    pub fn stop(&mut self) -> TestResult {
        if self.child.try_wait()?.is_none() {
            self.child.kill()?;
        }
        self.child.wait()?;
        Ok(())
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
pub(super) fn seed(worker: &Worker, fixture: &Fixture) -> TestResult {
    let reply = worker.send(fixture, &fixture.baseline())?;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.json()?["message"]["outcome"]["status"], "committed");
    Ok(())
}
pub(super) fn journal(worker: &Worker, fixture: &Fixture) -> TestResult<Value> {
    let body=json!({"protocolVersion":2,"message":{"type":"journal_request","vaultId":VAULT,"after":{"epoch":EPOCH,"sequence":"0"},"limit":100}}).to_string();
    let reply = request(
        worker.address,
        "POST",
        "/api/journal",
        &fixture.headers(),
        body.as_bytes(),
    )?;
    assert_eq!(reply.status, 200);
    reply.json()
}
pub(super) fn assert_recovered(worker: &Worker, fixture: &Fixture) -> TestResult {
    for (id, path, rev, bytes) in [
        (1, "Renamed.md", "2", AFTER),
        (2, "Moved.md", "2", b"keep-b".as_slice()),
        (4, "Nested/C.bin", "1", b"\0\xff\r\n".as_slice()),
    ] {
        let endpoint = format!("/api/vaults/{VAULT}/files/{}", file(id));
        let metadata = request(worker.address, "GET", &endpoint, &fixture.headers(), b"")?;
        assert_eq!(metadata.status, 200);
        let metadata = metadata.json()?;
        assert_eq!(metadata["fileId"], file(id));
        assert_eq!(metadata["path"], path);
        assert_eq!(metadata["revision"], rev);
        assert_eq!(metadata["sha256"], aether_core::files::revision(bytes));
        let content = request(
            worker.address,
            "GET",
            &format!("{endpoint}/content"),
            &fixture.headers(),
            b"",
        )?;
        assert_eq!(content.status, 200);
        assert_eq!(content.body, bytes);
    }
    for (id, rev, bytes) in [
        (1, 1, BEFORE),
        (2, 1, b"keep-b".as_slice()),
        (3, 1, b"deleted-content".as_slice()),
        (1, 2, AFTER),
        (2, 2, b"keep-b".as_slice()),
        (4, 1, b"\0\xff\r\n".as_slice()),
    ] {
        let reply = request(
            worker.address,
            "GET",
            &format!(
                "/api/vaults/{VAULT}/files/{}/revisions/{rev}/content",
                file(id)
            ),
            &fixture.headers(),
            b"",
        )?;
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, bytes);
    }
    assert_eq!(
        request(
            worker.address,
            "GET",
            &format!("/api/vaults/{VAULT}/files/{}/content", file(3)),
            &fixture.headers(),
            b""
        )?
        .status,
        404
    );
    let journal = journal(worker, fixture)?;
    let groups = journal["message"]["groups"]
        .as_array()
        .ok_or("groups missing")?;
    assert_eq!(groups.len(), 2);
    let live = |id, path: &str, rev: &str, bytes: &[u8]| {
        json!({"kind":"live","fileId":file(id),"path":path,"revision":rev,
            "sha256":aether_core::files::revision(bytes),"byteLength":bytes.len()})
    };
    let expected = json!({
        "groupId":"grp_00000000000000000000000000000002",
        "operationId":"op_00000000000000000000000000000002",
        "deviceId":fixture.device,
        "cursor":{"epoch":EPOCH,"sequence":"2"},
        "directories":[{"path":"Nested","revision":"1","deleted":false}],
        "files":[live(1,"Renamed.md","2",AFTER),live(2,"Moved.md","2",b"keep-b"),
            live(4,"Nested/C.bin","1",b"\0\xff\r\n"),
            {"kind":"deleted","fileId":file(3),"path":"D.md","revision":"2"}]
    });
    assert_eq!(groups[1], expected);
    assert_eq!(journal["message"]["vaultId"], VAULT);
    assert_eq!(
        journal["message"]["after"],
        json!({"epoch":EPOCH,"sequence":"0"})
    );
    assert_eq!(journal["message"]["through"], expected["cursor"]);
    assert_eq!(journal["message"]["next"], expected["cursor"]);
    assert_eq!(journal["message"]["hasMore"], false);
    let replay = worker.send(fixture, &fixture.change())?;
    assert_eq!(replay.status, 200);
    let replay = replay.json()?;
    assert_eq!(replay["message"]["vaultId"], VAULT);
    assert_eq!(replay["message"]["deviceId"], fixture.device);
    assert_eq!(replay["message"]["operationId"], expected["operationId"]);
    assert_eq!(
        replay["message"]["outcome"],
        json!({"status":"committed","group":expected})
    );
    assert_eq!(
        request(worker.address, "GET", "/ready", "", b"")?.status,
        200
    );
    Ok(())
}
