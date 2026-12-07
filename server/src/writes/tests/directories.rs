use super::*;

fn directory(path: &str, expected: Option<u32>, deleted: bool) -> DirectoryChange {
    DirectoryChange {
        path: scalar(path).unwrap(),
        expected_revision: expected.map(rev),
        deleted,
    }
}

#[test]
fn unicode_case_type_replacement_is_rejected_before_publication() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    committed(&store.apply(&actor, operation(1, vec![create(1, "Ä", b"original")]))?);
    let mut op = operation(
        2,
        vec![Change::Delete {
            file_id: file(1),
            expected_revision: rev(1),
        }],
    );
    op.directories = vec![directory("ä", None, false)];
    rejected(&store.apply(&actor, op)?);
    assert_eq!(
        store.read_file(&actor, &vault(), &file(1))?.bytes,
        b"original"
    );
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn directory_groups_keep_empty_folders_file_identity_history_and_receipts() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    let mut op = operation(1, vec![create(1, "Old/A.md", b"hello")]);
    op.directories = vec![
        directory("Old", None, false),
        directory("Old/Empty", None, false),
    ];
    let result = store.apply(&actor, op.clone())?;
    assert_eq!(committed(&result).directories.len(), 2);
    assert_eq!(store.apply(&actor, op)?, result);
    let snapshot = store.snapshot(&actor, &vault(), &scalar(format!("snp_{:032x}", 1))?)?;
    assert_eq!(snapshot.directory_count, 2);
    let mut rename = operation(
        2,
        vec![Change::Rename {
            file_id: file(1),
            expected_revision: rev(1),
            path: scalar("New/A.md")?,
            content: None,
        }],
    );
    rename.directories = vec![
        directory("Old/Empty", Some(1), true),
        directory("Old", Some(1), true),
        directory("New", None, false),
        directory("New/Empty", None, false),
    ];
    let result = store.apply(&actor, rename)?;
    assert_eq!(committed(&result).files[0].file_id(), &file(1));
    assert!(!store.vault(&vault())?.resolve("Old", false)?.exists());
    assert!(store.vault(&vault())?.resolve("New/Empty", false)?.is_dir());
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(1))?,
        b"hello"
    );
    assert_eq!(
        store.snapshot_page(&actor, &snapshot.id, 0)?.snapshot,
        snapshot
    );
    assert!(store.check_integrity(false)?.consistent);
    let mut delete = operation(
        3,
        vec![Change::Delete {
            file_id: file(1),
            expected_revision: rev(2),
        }],
    );
    delete.directories = vec![
        directory("New/Empty", Some(1), true),
        directory("New", Some(1), true),
    ];
    committed(&store.apply(&actor, delete)?);
    assert_eq!(
        store.read_revision(&actor, &vault(), &file(1), &rev(2))?,
        b"hello"
    );
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}

#[test]
fn stale_directory_or_file_rejects_the_whole_group_and_occupied_children_stay() -> TestResult {
    let temp = tempfile::tempdir()?;
    let (store, actor) = setup(temp.path())?;
    committed(&store.apply(
        &actor,
        operation(
            1,
            vec![create(1, "A/x.md", b"one"), create(2, "A/y.md", b"two")],
        ),
    )?);
    let mut bad = operation(
        2,
        vec![Change::Delete {
            file_id: file(1),
            expected_revision: rev(1),
        }],
    );
    bad.directories = vec![directory("A", Some(1), true)];
    rejected(&store.apply(&actor, bad)?);
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, b"one");
    let mut stale = operation(3, vec![update(1, 1, b"replacement")]);
    stale.directories = vec![directory("A", Some(9), true)];
    rejected(&store.apply(&actor, stale)?);
    assert_eq!(store.read_file(&actor, &vault(), &file(1))?.bytes, b"one");
    Ok(())
}

#[test]
fn case_only_folder_rename_and_recovery_publish_one_group() -> TestResult {
    for boundary in [
        Boundary::Prepared,
        Boundary::Removed(0),
        Boundary::Published(0),
        Boundary::Applied,
    ] {
        let temp = tempfile::tempdir()?;
        let (store, actor) = setup(temp.path())?;
        committed(&store.apply(
            &actor,
            operation(1, vec![create(1, "Folder/A.md", b"payload")]),
        )?);
        let mut op = operation(
            2,
            vec![Change::Rename {
                file_id: file(1),
                expected_revision: rev(1),
                path: scalar("folder/A.md")?,
                content: None,
            }],
        );
        op.directories = vec![
            directory("Folder", Some(1), true),
            directory("folder", None, false),
        ];
        assert!(store
            .apply_with_hook(&actor, op.clone(), &mut |p| if p == boundary {
                Err(Error::Task)
            } else {
                Ok(())
            })
            .is_err());
        drop(store);
        let store = Store::open(temp.path())?;
        committed(&store.apply(&actor, op)?);
        assert_eq!(
            store.read_file(&actor, &vault(), &file(1))?.bytes,
            b"payload"
        );
        assert!(store.vault(&vault())?.inventory()?.contains_key("folder"));
        assert!(store.check_integrity(false)?.consistent);
    }
    Ok(())
}
