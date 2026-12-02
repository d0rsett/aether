use super::support::*;
use std::{
    fs,
    io::Write,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
};

fn bounded_volume() -> TestResult<(PathBuf, u64)> {
    let path = PathBuf::from(
        std::env::var_os("AETHER_ENOSPC_ROOT")
            .ok_or("run through the bounded tmpfs storage-fault script")?,
    );
    bounded_volume_at(&path)
}

fn bounded_volume_at(path: &Path) -> TestResult<(PathBuf, u64)> {
    let path = path.canonicalize()?;
    let parent = path.parent().ok_or("mount parent missing")?;
    let name = parent.file_name().and_then(|v| v.to_str()).unwrap_or("");
    let suffix = name.strip_prefix("aether-enospc.").unwrap_or("");
    if path.file_name().and_then(|v| v.to_str()) != Some("volume")
        || parent.parent() != Some(Path::new("/tmp"))
        || suffix.len() != 6
        || !suffix.bytes().all(|v| v.is_ascii_alphanumeric())
    {
        return Err("refusing a filesystem outside the private test runner".into());
    }
    let marker = parent.join("runner.marker");
    let marker_meta = fs::symlink_metadata(&marker)?;
    let uid: u32 = String::from_utf8(Command::new("id").arg("-u").output()?.stdout)?
        .trim()
        .parse()?;
    let metadata = fs::metadata(&path)?;
    if uid == 0
        || marker_meta.uid() != 0
        || !marker_meta.is_file()
        || fs::read(&marker)? != b"aether-enospc-lab-v1\n"
        || metadata.uid() != uid
        || metadata.mode() & 0o777 != 0o700
        || fs::read_dir(&path)?.next().is_some()
    {
        return Err(
            "test volume must be private, empty, and owned by the unprivileged test user".into(),
        );
    }
    let output = Command::new("stat")
        .args(["-f", "-c", "%T %S %b"])
        .arg(&path)
        .output()?;
    if !output.status.success() {
        return Err("cannot verify filesystem capacity".into());
    }
    let info = String::from_utf8(output.stdout)?;
    let mut fields = info.split_whitespace();
    if fields.next() != Some("tmpfs") {
        return Err("refusing to fill a non-tmpfs filesystem".into());
    }
    let block: u64 = fields.next().ok_or("block size missing")?.parse()?;
    let blocks: u64 = fields.next().ok_or("block count missing")?.parse()?;
    let bytes = block.checked_mul(blocks).ok_or("capacity overflow")?;
    if !(16 * 1024 * 1024..=64 * 1024 * 1024).contains(&bytes) {
        return Err("refusing an unbounded or unsuitable filesystem".into());
    }
    let mount = path.to_str().ok_or("mount path is not UTF-8")?;
    if mount.chars().any(|c| c.is_whitespace() || c == '\\') {
        return Err("unsafe mount path".into());
    }
    let mounted = fs::read_to_string("/proc/self/mountinfo")?
        .lines()
        .any(|line| {
            let fields: Vec<_> = line.split_whitespace().collect();
            fields.get(4) == Some(&mount) && fields.windows(2).any(|pair| pair == ["-", "tmpfs"])
        });
    if !mounted {
        return Err("path is not the verified tmpfs mount root".into());
    }
    Ok((path, bytes))
}

#[test]
fn shared_tmpfs_is_never_an_acceptance_volume() {
    assert!(bounded_volume_at(Path::new("/dev/shm")).is_err());
}
struct Filler(PathBuf);
impl Drop for Filler {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
fn fill(path: &Path, limit: u64) -> TestResult<Filler> {
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)?;
    let guard = Filler(path.to_owned());
    let block = [0x5au8; 65536];
    let mut written = 0u64;
    loop {
        match file.write_all(&block) {
            Ok(()) => {
                written += block.len() as u64;
                if written > limit {
                    return Err(
                        "verified filesystem did not return ENOSPC within its capacity".into(),
                    );
                }
            }
            Err(error) if error.raw_os_error() == Some(28) => break,
            Err(error) => return Err(error.into()),
        }
    }
    assert!(file.metadata()?.len() > 0);
    drop(file);
    Ok(guard)
}

#[test]
#[ignore = "requires a fresh 16–64 MiB Linux tmpfs; run scripts/test-server-enospc.sh"]
fn real_enospc_before_file_replacement_and_metadata_commit_is_recoverable() -> TestResult {
    let (volume, limit) = bounded_volume()?;
    for boundary in ["Prepared", "Applied"] {
        let fixture = Fixture::on_volume(&volume)?;
        let mut worker = Worker::start(&fixture, Some(boundary))?;
        seed(&worker, &fixture)?;
        worker.arm()?;
        let address = worker.address;
        let headers = fixture.headers();
        let body = fixture.change();
        let pending = std::thread::spawn(move || {
            request(
                address,
                "POST",
                "/api/operations",
                &headers,
                body.as_bytes(),
            )
        });
        worker.wait("paused")?;
        if boundary == "Applied" {
            // Force real WAL allocation at commit instead of reusing space that
            // had been allocated before this filesystem was filled.
            let db = rusqlite::Connection::open(fixture.root.join("metadata/server.sqlite"))?;
            let busy: i64 =
                db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
            assert_eq!(busy, 0);
        }
        let filler = fill(
            &fixture
                .root
                .parent()
                .ok_or("data parent missing")?
                .join("fill.bin"),
            limit,
        )?;
        worker.resume()?;
        let reply = pending.join().map_err(|_| "request thread panicked")??;
        assert_eq!(reply.status, 503, "{boundary}");
        drop(filler);
        worker.stop()?;
        {
            let db = rusqlite::Connection::open(fixture.root.join("metadata/server.sqlite"))?;
            assert_eq!(
                db.query_row("SELECT count(*) FROM journal_events", [], |r| r
                    .get::<_, i64>(0))?,
                1
            );
            assert_eq!(db.query_row("SELECT state FROM operation_receipts WHERE operation_id='op_00000000000000000000000000000002'",[],|r|r.get::<_,String>(0))?,"prepared");
            assert!(
                db.query_row("SELECT sum(length(bytes)) FROM write_objects", [], |r| r
                    .get::<_, i64>(0))?
                    > 0
            );
        }
        if boundary == "Prepared" {
            assert_eq!(
                fs::read(fixture.root.join("files").join(VAULT).join("A.md"))?,
                BEFORE
            );
        }
        let mut restarted = Worker::start(&fixture, None)?;
        assert_recovered(&restarted, &fixture)?;
        let replay = restarted.send(&fixture, &fixture.change())?;
        assert_eq!(replay.status, 200);
        assert_eq!(
            replay.body,
            restarted.send(&fixture, &fixture.change())?.body
        );
        assert_eq!(
            journal(&restarted, &fixture)?["message"]["groups"]
                .as_array()
                .ok_or("groups missing")?
                .len(),
            2
        );
        restarted.stop()?;
    }
    println!("AETHER_ENOSPC_VERIFIED=2");
    Ok(())
}
