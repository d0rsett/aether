use super::support::*;
use serde_json::json;
#[cfg(windows)]
use std::fs;
use std::net::Shutdown;

#[test]
fn authenticated_http_recovers_each_killed_commit_boundary_once() -> TestResult {
    for boundary in [
        "Prepared",
        "Staged",
        "History",
        "Removed(0)",
        "Removed(1)",
        "Removed(2)",
        "Published(0)",
        "Published(1)",
        "Published(2)",
        "Applied",
        "Committed",
        "Cleaned",
    ] {
        let fixture = Fixture::new()?;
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
        worker.stop()?;
        assert!(
            pending
                .join()
                .map_err(|_| "request thread panicked")?
                .is_err(),
            "{boundary}: incomplete operation was acknowledged"
        );
        drop(worker);
        let mut restarted = Worker::start(&fixture, None)?;
        assert_recovered(&restarted, &fixture)?;
        let first = restarted.send(&fixture, &fixture.change())?;
        let second = restarted.send(&fixture, &fixture.change())?;
        assert_eq!(first.status, 200, "{boundary}");
        assert_eq!(first.body, second.body, "{boundary}");
        assert_eq!(
            first.json()?["message"]["outcome"]["group"]["cursor"]["sequence"],
            "2"
        );
        assert_eq!(
            journal(&restarted, &fixture)?["message"]["groups"]
                .as_array()
                .ok_or("groups missing")?
                .len(),
            2
        );
        restarted.stop()?;
        let store = crate::storage::Store::open(&fixture.root)?;
        let tombstone: (String, String, i64, String) = store.connection()?.query_row(
            "SELECT vault_id,file_id,revision,path FROM tombstones",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        assert_eq!(tombstone, (VAULT.to_owned(), file(3), 2, "D.md".to_owned()));
        assert_eq!(
            store
                .connection()?
                .query_row("SELECT count(*) FROM file_revisions", [], |r| r
                    .get::<_, i64>(0))?,
            7
        );
        assert_eq!(
            store
                .connection()?
                .query_row("SELECT count(*) FROM write_intent", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        assert!(!store.check_integrity(false)?.blocked);
    }
    Ok(())
}

#[test]
fn a_lost_http_response_after_commit_replays_without_another_event() -> TestResult {
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, Some("Committed"))?;
    seed(&worker, &fixture)?;
    worker.arm()?;
    let socket = open_request(
        worker.address,
        "POST",
        "/api/operations",
        &fixture.headers(),
        fixture.change().as_bytes(),
    )?;
    worker.wait("paused")?;
    socket.shutdown(Shutdown::Both)?;
    drop(socket);
    worker.resume()?;
    let replay = worker.send(&fixture, &fixture.change())?;
    assert_eq!(replay.status, 200);
    assert_recovered(&worker, &fixture)?;
    assert_eq!(worker.send(&fixture, &fixture.change())?.body, replay.body);
    worker.stop()?;
    Ok(())
}

#[test]
fn a_stale_http_revision_retains_its_rejection_after_later_writes() -> TestResult {
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    assert_eq!(worker.send(&fixture, &fixture.change())?.status, 200);
    let stale = fixture.op(3, vec![update(1, 1, b"must-not-overwrite")]);
    let rejected = worker.send(&fixture, &stale)?;
    assert_eq!(rejected.status, 200);
    assert_eq!(
        rejected.json()?["message"]["outcome"],
        json!({"status":"rejected","error":{"code":"conflict","fileId":file(1),"currentRevision":"2"}})
    );
    assert_eq!(
        worker
            .send(&fixture, &fixture.op(4, vec![update(1, 2, b"latest\r\n")]))?
            .status,
        200
    );
    assert_eq!(worker.send(&fixture, &stale)?.body, rejected.body);
    let current = request(
        worker.address,
        "GET",
        &format!("/api/vaults/{VAULT}/files/{}/content", file(1)),
        &fixture.headers(),
        b"",
    )?;
    assert_eq!(current.body, b"latest\r\n");
    assert_eq!(
        journal(&worker, &fixture)?["message"]["groups"]
            .as_array()
            .ok_or("groups missing")?
            .len(),
        3
    );
    worker.stop()?;
    Ok(())
}

#[cfg(windows)]
#[test]
fn an_actual_windows_sharing_denial_via_http_retains_the_intent_for_restart() -> TestResult {
    use std::os::windows::fs::OpenOptionsExt;
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, Some("Prepared"))?;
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
    let blocked = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(fixture.root.join("files").join(VAULT).join("A.md"))?;
    worker.resume()?;
    let reply = pending.join().map_err(|_| "request thread panicked")??;
    assert_eq!(reply.status, 503);
    drop(blocked);
    assert_eq!(
        fs::read(fixture.root.join("files").join(VAULT).join("A.md"))?,
        BEFORE
    );
    worker.stop()?;
    {
        let db = rusqlite::Connection::open(fixture.root.join("metadata/server.sqlite"))?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM journal_events", [], |r| r
                .get::<_, i64>(0))?,
            1
        );
        assert_eq!(db.query_row("SELECT state FROM operation_receipts WHERE operation_id='op_00000000000000000000000000000002'",[],|r|r.get::<_,String>(0))?,"prepared");
    }
    let mut restarted = Worker::start(&fixture, None)?;
    assert_recovered(&restarted, &fixture)?;
    assert_eq!(restarted.send(&fixture, &fixture.change())?.status, 200);
    restarted.stop()?;
    Ok(())
}
