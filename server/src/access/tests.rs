use super::*;
type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;
fn store(path: &std::path::Path) -> Result<Store> {
    let store = Store::open(path)?;
    store.initialize_owner("fixture", "synthetic-owner-password")?;
    Ok(store)
}

#[test]
fn local_password_recovery_keeps_owner_and_revokes_all_existing_access() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = store(temp.path())?;
    let session = store.login("fixture", "synthetic-owner-password")?;
    let (actor, _) = store.session_actor(&session.token, None, false)?;
    let device = store.issue_device(&actor, "Fixture desktop")?;
    assert!(matches!(
        store.reset_owner_password("short"),
        Err(Error::PasswordPolicy)
    ));
    assert!(store.device_actor(&device.token).is_ok());
    store.reset_owner_password("replacement-owner-password")?;
    assert!(store.device_actor(&device.token).is_err());
    assert!(store.session_actor(&session.token, None, false).is_err());
    assert!(store.login("fixture", "synthetic-owner-password").is_err());
    let replacement = store.login("fixture", "replacement-owner-password")?;
    assert_eq!(replacement.identity.owner_id, session.identity.owner_id);
    assert!(store.check_integrity(false)?.consistent);
    Ok(())
}
#[test]
fn credentials_are_hashes_sessions_require_csrf_and_logout_revokes_their_actor() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = store(temp.path())?;
    assert!(matches!(
        store.login("unknown", "synthetic-owner-password"),
        Err(Error::Protocol(ProtocolError::Unauthenticated {}))
    ));
    assert!(matches!(
        store.login("fixture", "wrong-password"),
        Err(Error::Protocol(ProtocolError::Unauthenticated {}))
    ));
    let grant = store.login("fixture", "synthetic-owner-password")?;
    assert!(valid_token(&grant.token));
    assert!(valid_token(&grant.csrf));
    assert_ne!(*grant.token, *grant.csrf);
    let (actor, identity) = store.session_actor(&grant.token, Some(&grant.csrf), true)?;
    assert_eq!(identity.owner_id, grant.identity.owner_id);
    assert!(store.session_actor(&grant.token, None, true).is_err());
    assert!(store
        .session_actor(&grant.token, Some(&"f".repeat(64)), true)
        .is_err());
    let issued = store.issue_device(&actor, "Laptop")?;
    let device = store.device_actor(&issued.token)?;
    assert_eq!(device.device, issued.device.id);
    assert!(matches!(
        store.issue_device(&device, "Escalated"),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    assert!(matches!(
        store.revoke_device(
            &device,
            &aether_protocol::DeviceId::try_from(grant.identity.device_id.clone())?
        ),
        Err(Error::Protocol(ProtocolError::Forbidden {}))
    ));
    let hashes: (String, String) = store.connection()?.query_row(
        "SELECT token_hash,csrf_hash FROM browser_sessions",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(
        hashes,
        (
            revision(grant.token.as_bytes()),
            revision(grant.csrf.as_bytes())
        )
    );
    let saved: String = store.connection()?.query_row(
        "SELECT credential_hash FROM devices WHERE id=?1",
        [&issued.device.id],
        |r| r.get(0),
    )?;
    assert_eq!(saved, revision(issued.token.as_bytes()));
    assert!(store.logout(&grant.token, &"0".repeat(64)).is_err());
    store.logout(&grant.token, &grant.csrf)?;
    assert!(store.session_actor(&grant.token, None, false).is_err());
    assert!(store.issue_device(&actor, "Stale session").is_err());
    // Logout revokes this browser identity without revoking another device.
    assert!(store.device_actor(&issued.token).is_ok());
    let fresh = store.login("fixture", "synthetic-owner-password")?;
    let (fresh_actor, _) = store.session_actor(&fresh.token, Some(&fresh.csrf), true)?;
    store.revoke_device(
        &fresh_actor,
        &aether_protocol::DeviceId::try_from(issued.device.id)?,
    )?;
    assert!(store.device_actor(&issued.token).is_err());
    assert!(store.devices(&device).is_err());
    Ok(())
}

#[test]
fn sessions_expire_absolutely_and_on_idle_without_sleeping() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = store(temp.path())?;
    let grant = store.login("fixture", "synthetic-owner-password")?;
    let (actor, _) = store.session_actor(&grant.token, None, false)?;
    store.connection()?.execute(
        "UPDATE browser_sessions SET last_seen_at=?1",
        [now()? - SESSION_IDLE_SECONDS],
    )?;
    assert!(store
        .session_actor(&grant.token, Some(&grant.csrf), true)
        .is_err());
    assert!(store.issue_device(&actor, "After idle").is_err());
    let grant = store.login("fixture", "synthetic-owner-password")?;
    let time = now()?;
    store.connection()?.execute("UPDATE browser_sessions SET created_at=?1,expires_at=?2,last_seen_at=?2 WHERE token_hash=?3",params![time-SESSION_LIFETIME_SECONDS,time,revision(grant.token.as_bytes())])?;
    assert!(store.session_actor(&grant.token, None, false).is_err());
    let future = store.login("fixture", "synthetic-owner-password")?;
    store.connection()?.execute(
        "UPDATE browser_sessions SET last_seen_at=?1 WHERE token_hash=?2",
        params![now()? + 60, revision(future.token.as_bytes())],
    )?;
    assert!(store.session_actor(&future.token, None, false).is_err());
    Ok(())
}

#[test]
fn login_budget_survives_restart_and_unknown_users_cannot_reset_it() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = store(temp.path())?;
    for _ in 0..LOGIN_ATTEMPTS {
        assert!(matches!(
            store.login("unknown", "wrong-password"),
            Err(Error::Protocol(ProtocolError::Unauthenticated {}))
        ));
    }
    drop(store);
    let store = Store::open(temp.path())?;
    assert!(matches!(
        store.login("fixture", "synthetic-owner-password"),
        Err(Error::Protocol(ProtocolError::RateLimited { .. }))
    ));
    store.connection()?.execute(
        "UPDATE login_attempts SET window_start=?1",
        [now()? - LOGIN_WINDOW_SECONDS],
    )?;
    assert!(store.login("fixture", "synthetic-owner-password").is_ok());
    Ok(())
}

#[test]
fn active_device_limits_and_foreign_ids_do_not_expose_metadata() -> TestResult {
    let temp = tempfile::tempdir()?;
    let store = store(temp.path())?;
    let grant = store.login("fixture", "synthetic-owner-password")?;
    let (actor, _) = store.session_actor(&grant.token, None, false)?;
    for n in 1..MAX_ACTIVE_DEVICES {
        store.issue_device(&actor, &format!("Device {n}"))?;
    }
    assert!(matches!(
        store.issue_device(&actor, "Overflow"),
        Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
    ));
    let missing =
        aether_protocol::DeviceId::try_from("dev_ffffffffffffffffffffffffffffffff".to_owned())?;
    assert!(matches!(
        store.revoke_device(&actor, &missing),
        Err(Error::Protocol(ProtocolError::NotFound {}))
    ));
    assert_eq!(store.devices(&actor)?.len(), MAX_ACTIVE_DEVICES as usize);
    assert!(store.issue_device(&actor, "\n").is_err());
    let target = store
        .devices(&actor)?
        .into_iter()
        .find(|d| !d.browser)
        .ok_or("fixture")?;
    store.revoke_device(&actor, &aether_protocol::DeviceId::try_from(target.id)?)?;
    assert!(store.issue_device(&actor, "Replacement").is_ok());
    Ok(())
}
