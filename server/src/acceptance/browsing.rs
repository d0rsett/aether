use super::support::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

fn post(worker: &Worker, fixture: &Fixture, route: &str, body: Value) -> TestResult<Reply> {
    request(
        worker.address,
        "POST",
        &format!("/api/vaults/{VAULT}/{route}"),
        &fixture.headers(),
        body.to_string().as_bytes(),
    )
}

#[test]
fn browser_navigation_uses_core_alias_anchor_and_render_rules_without_writing_buffers() -> TestResult
{
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    let snapshot = request(
        worker.address,
        "GET",
        &format!("/api/vaults/{VAULT}/files/{}/note", file(1)),
        &fixture.headers(),
        b"",
    )?;
    assert_eq!(snapshot.status, 200);
    assert_eq!(snapshot.json()?["state"]["revision"], "1");
    assert_eq!(snapshot.json()?["base64"], STANDARD.encode(BEFORE));
    assert_eq!(
        worker
            .send(
                &fixture,
                &fixture.op(
                    2,
                    vec![
                        create(
                            4,
                            "Folder/Target.md",
                            b"---\naliases: [Other name]\n---\n# Target\n"
                        ),
                        create(5, "Left/Duplicate.md", b"# Left"),
                        create(6, "Right/Duplicate.md", b"# Right"),
                        create(7, "Unsupported.md", b"\xff"),
                    ]
                )
            )?
            .status,
        200
    );
    let tree = post(&worker, &fixture, "tree", json!({}))?;
    assert_eq!(tree.status, 200);
    let tree = tree.json()?;
    assert_eq!(tree["files"].as_array().ok_or("files missing")?.len(), 7);
    assert_eq!(tree["cursor"], json!({"epoch":EPOCH,"sequence":"2"}));
    assert_eq!(tree["hasMore"], false);
    for (target, status, path) in [
        ("Other name#Target", "resolved", Some("Folder/Target.md")),
        ("Duplicate", "ambiguous", None),
        ("../escape", "missing", None),
    ] {
        let reply = post(
            &worker,
            &fixture,
            "resolve",
            json!({"fileId":file(1),"target":target}),
        )?;
        assert_eq!(reply.status, 200);
        let value = reply.json()?;
        assert_eq!(value["status"], status);
        assert_eq!(value["path"], json!(path));
        if target == "../escape" {
            assert_eq!(value["createPath"], Value::Null);
        }
        if status == "ambiguous" {
            assert_eq!(
                value["candidates"],
                json!(["Left/Duplicate.md", "Right/Duplicate.md"])
            );
        }
    }
    let unsaved = "# Unsaved\r\n\r\nText **bold** [[Other name]]\r\n";
    let rendered = post(
        &worker,
        &fixture,
        "render",
        json!({"fileId":file(1),"content":unsaved}),
    )?;
    assert_eq!(rendered.status, 200);
    assert_eq!(rendered.json()?["nodes"][0]["kind"], "heading");
    let anchor = post(
        &worker,
        &fixture,
        "anchor",
        json!({"fileId":file(1),"content":unsaved,"anchor":"Unsaved"}),
    )?;
    assert_eq!(anchor.status, 200);
    assert_eq!(anchor.json()?["from"], 0);
    assert_eq!(
        post(
            &worker,
            &fixture,
            "anchor",
            json!({"fileId":file(1),"content":unsaved,"anchor":"Missing heading"})
        )?
        .status,
        404
    );
    assert_eq!(
        std::fs::read(fixture.root.join("files").join(VAULT).join("A.md"))?,
        BEFORE
    );
    assert_eq!(
        journal(&worker, &fixture)?["message"]["groups"]
            .as_array()
            .ok_or("groups missing")?
            .len(),
        2
    );
    worker.stop()?;
    Ok(())
}

#[test]
fn catalog_pages_reject_changed_snapshots_instead_of_silently_omitting_notes() -> TestResult {
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    let additions = (4..=130)
        .map(|id| create(id, &format!("Notes/{id}.md"), b"note"))
        .collect();
    assert_eq!(
        worker.send(&fixture, &fixture.op(2, additions))?.status,
        200
    );
    let first = post(&worker, &fixture, "tree", json!({}))?.json()?;
    assert_eq!(first["files"].as_array().ok_or("files missing")?.len(), 128);
    assert_eq!(first["hasMore"], true);
    let next = json!({"after":first["nextAfter"],"through":first["cursor"]});
    let second = post(&worker, &fixture, "tree", next.clone())?;
    assert_eq!(second.status, 200);
    let second = second.json()?;
    assert_eq!(second["hasMore"], false);
    assert_eq!(second["files"].as_array().ok_or("files missing")?.len(), 2);
    assert_eq!(second["files"][0]["fileId"], file(129));
    assert_eq!(
        worker
            .send(
                &fixture,
                &fixture.op(3, vec![update(1, 1, b"new snapshot")])
            )?
            .status,
        200
    );
    let changed = post(&worker, &fixture, "tree", next)?;
    assert_eq!(changed.status, 409);
    assert_eq!(changed.json()?["error"]["code"], "catalog_changed");
    assert_eq!(
        post(&worker, &fixture, "tree", json!({"after":file(128)}))?.status,
        400
    );
    assert_eq!(post(&worker,&fixture,"tree",json!({"after":file(128),"through":{"epoch":"epc_ffffffffffffffffffffffffffffffff","sequence":"2"}}))?.status,409);
    worker.stop()?;
    Ok(())
}

#[test]
fn browsing_routes_require_authorization_and_bound_untrusted_inputs() -> TestResult {
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    assert_eq!(
        request(
            worker.address,
            "GET",
            &format!("/api/vaults/{VAULT}/files/{}/note", file(1)),
            "",
            b""
        )?
        .status,
        401
    );
    assert_eq!(
        request(
            worker.address,
            "GET",
            &format!(
                "/api/vaults/vlt_ffffffffffffffffffffffffffffffff/files/{}/note",
                file(1)
            ),
            &fixture.headers(),
            b""
        )?
        .status,
        404
    );
    for route in ["tree", "render", "resolve", "anchor"] {
        assert_eq!(
            request(
                worker.address,
                "POST",
                &format!("/api/vaults/{VAULT}/{route}"),
                "",
                b"{}"
            )?
            .status,
            401
        );
        let body = match route {
            "tree" => json!({}),
            "resolve" => json!({"fileId":file(1),"target":"A"}),
            _ => json!({"fileId":file(1),"content":"# X","anchor":"X"}),
        }
        .to_string();
        assert_eq!(
            request(
                worker.address,
                "POST",
                &format!("/api/vaults/vlt_ffffffffffffffffffffffffffffffff/{route}"),
                &fixture.headers(),
                body.as_bytes()
            )?
            .status,
            404
        );
    }
    assert_eq!(
        post(&worker, &fixture, "tree", json!({"after":"../bad"}))?.status,
        400
    );
    assert_eq!(
        post(
            &worker,
            &fixture,
            "render",
            json!({"fileId":file(1),"content":"a".repeat(256*1024+1)})
        )?
        .status,
        413
    );
    assert_eq!(
        post(
            &worker,
            &fixture,
            "anchor",
            json!({"fileId":file(1),"content":"# X"})
        )?
        .status,
        400
    );
    assert_eq!(
        post(
            &worker,
            &fixture,
            "resolve",
            json!({"fileId":file(1),"target":"x".repeat(4097)})
        )?
        .status,
        400
    );
    assert_eq!(
        journal(&worker, &fixture)?["message"]["groups"]
            .as_array()
            .ok_or("groups missing")?
            .len(),
        1
    );
    worker.stop()?;
    Ok(())
}

#[test]
fn browser_snapshot_reads_legacy_current_bytes_without_requiring_a_history_object() -> TestResult {
    let fixture = Fixture::new()?;
    let mut worker = Worker::start(&fixture, None)?;
    seed(&worker, &fixture)?;
    worker.stop()?;
    {
        // Early registered metadata permits a current revision without a history key.
        let store = crate::storage::Store::open(&fixture.root)?;
        store.connection()?.execute(
            "UPDATE file_revisions SET history_key=NULL WHERE file_id=?1",
            [file(1)],
        )?;
    }
    let mut restarted = Worker::start(&fixture, None)?;
    let snapshot = request(
        restarted.address,
        "GET",
        &format!("/api/vaults/{VAULT}/files/{}/note", file(1)),
        &fixture.headers(),
        b"",
    )?;
    assert_eq!(snapshot.status, 200);
    assert_eq!(snapshot.json()?["base64"], STANDARD.encode(BEFORE));
    assert_eq!(
        snapshot.json()?["state"]["sha256"],
        aether_core::files::revision(BEFORE)
    );
    assert_eq!(
        request(
            restarted.address,
            "GET",
            &format!("/api/vaults/{VAULT}/files/{}/revisions/1/content", file(1)),
            &fixture.headers(),
            b""
        )?
        .status,
        404
    );
    let escaped = vec![1u8; 1024 * 1024];
    assert_eq!(
        restarted
            .send(
                &fixture,
                &fixture.op(2, vec![create(4, "Escaped.md", &escaped)])
            )?
            .status,
        200
    );
    let large = request(
        restarted.address,
        "GET",
        &format!("/api/vaults/{VAULT}/files/{}/note", file(4)),
        &fixture.headers(),
        b"",
    )?;
    assert_eq!(large.status, 200);
    assert_eq!(large.json()?["base64"], STANDARD.encode(&escaped));
    restarted.stop()?;
    Ok(())
}
