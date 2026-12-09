//! Access use cases independent of HTTP. Secrets are returned once and never logged.
use crate::{
    auth,
    storage::{now, Store},
    writes::Actor,
    Error, Result,
};
use aether_core::files::revision;
use aether_protocol::ProtocolError;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use zeroize::Zeroizing;
#[cfg(test)]
mod tests;

pub const SESSION_LIFETIME_SECONDS: i64 = 8 * 60 * 60;
pub const SESSION_IDLE_SECONDS: i64 = 30 * 60;
pub const MAX_ACTIVE_DEVICES: i64 = 64;
const MAX_ACTIVE_SESSIONS: i64 = 16;
const LOGIN_WINDOW_SECONDS: i64 = 60;
const LOGIN_ATTEMPTS: i64 = 5;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub owner_id: String,
    pub device_id: String,
    pub expires_at: i64,
}
pub struct SessionGrant {
    pub token: Zeroizing<String>,
    pub csrf: Zeroizing<String>,
    pub identity: Identity,
}
pub struct DeviceGrant {
    pub token: Zeroizing<String>,
    pub device: DeviceInfo,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub label: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
    pub browser: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub id: String,
    pub name: String,
    pub epoch: String,
}

pub(crate) fn valid_token(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn token() -> Result<Zeroizing<String>> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|_| Error::Random)?;
    Ok(Zeroizing::new(
        bytes.iter().map(|b| format!("{b:02x}")).collect(),
    ))
}
fn denied<T>() -> Result<T> {
    Err(Error::Protocol(ProtocolError::Unauthenticated {}))
}
fn forbidden<T>() -> Result<T> {
    Err(Error::Protocol(ProtocolError::Forbidden {}))
}
fn capacity<T>() -> Result<T> {
    Err(Error::Protocol(ProtocolError::QuotaExceeded {}))
}
pub(crate) fn active_actor(db: &Connection, actor: &Actor) -> Result<()> {
    let time = now()?;
    let active:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM devices d WHERE d.id=?1 AND d.owner_id=?2 AND d.revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM browser_sessions s WHERE s.device_id=d.id AND (s.revoked_at IS NOT NULL OR s.expires_at<=?3 OR s.last_seen_at<=?4 OR s.last_seen_at>?3)))",params![actor.device,actor.owner,time,time-SESSION_IDLE_SECONDS],|r|r.get(0))?;
    if !active {
        return forbidden();
    }
    Ok(())
}
fn check_capacity(db: &Connection, owner: &str) -> Result<()> {
    let active: i64 = db.query_row(
        "SELECT count(*) FROM devices WHERE owner_id=?1 AND revoked_at IS NULL",
        [owner],
        |r| r.get(0),
    )?;
    if active >= MAX_ACTIVE_DEVICES {
        return capacity();
    }
    Ok(())
}
pub(crate) fn owner_actor(db: &Connection, actor: &Actor) -> Result<()> {
    active_actor(db, actor)?;
    let browser:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM browser_sessions WHERE device_id=?1 AND owner_id=?2 AND revoked_at IS NULL)",params![actor.device,actor.owner],|r|r.get(0))?;
    if !browser {
        return forbidden();
    }
    Ok(())
}

impl Store {
    pub fn vaults(&self, actor: &Actor) -> Result<Vec<VaultInfo>> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let db = self.connection()?;
        active_actor(&db, actor)?;
        let vaults = db
            .prepare("SELECT id,name,epoch FROM vaults WHERE owner_id=?1 AND NOT EXISTS(SELECT 1 FROM initial_vaults i WHERE i.vault_id=vaults.id AND i.ready=0) ORDER BY id LIMIT 256")?
            .query_map([&actor.owner], |r| {
                Ok(VaultInfo {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    epoch: r.get(2)?,
                })
            })?
            .collect::<std::result::Result<_, _>>()?;
        Ok(vaults)
    }
    /// Persistent global budget protects the singleton owner behind proxies and
    /// survives restarts; untrusted forwarding headers never reset its identity.
    fn admit_login(&self) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let time = now()?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (start, attempts): (i64, i64) = tx.query_row(
            "SELECT window_start,attempts FROM login_attempts WHERE singleton=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if time < start
            || (time < start.saturating_add(LOGIN_WINDOW_SECONDS) && attempts >= LOGIN_ATTEMPTS)
        {
            let remaining = start
                .saturating_add(LOGIN_WINDOW_SECONDS)
                .saturating_sub(time)
                .clamp(1, LOGIN_WINDOW_SECONDS);
            return Err(Error::Protocol(ProtocolError::RateLimited {
                retry_after_ms: (remaining as u32) * 1000,
            }));
        }
        let fresh = time >= start.saturating_add(LOGIN_WINDOW_SECONDS);
        tx.execute(
            "UPDATE login_attempts SET window_start=?1,attempts=?2 WHERE singleton=1",
            params![
                if fresh { time } else { start },
                if fresh { 1 } else { attempts + 1 }
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn login(&self, username: &str, password: &str) -> Result<SessionGrant> {
        if username.is_empty()
            || username.len() > 256
            || username.chars().any(char::is_control)
            || password.len() > 1024
        {
            return denied();
        }
        self.admit_login()?;
        let (owner, saved_name, phc): (String, String, String) = self.connection()?.query_row(
            "SELECT id,username,password_hash FROM owners WHERE singleton=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        // Verify the same singleton hash for an unknown username too. Do not hold
        // a DB/gate lock during bounded but expensive Argon2 verification.
        let valid = auth::verify_password(password, &phc)?;
        if !valid || saved_name != username {
            return denied();
        }
        let session = token()?;
        let csrf = token()?;
        let unused_device_secret = token()?;
        let device = auth::random_id("dev")?;
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let time = now()?;
        let expires = time
            .checked_add(SESSION_LIFETIME_SECONDS)
            .ok_or(Error::Schema)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        expire_sessions(&tx, time)?;
        let count: i64 = tx.query_row(
            "SELECT count(*) FROM browser_sessions WHERE owner_id=?1 AND revoked_at IS NULL",
            [&owner],
            |r| r.get(0),
        )?;
        if count >= MAX_ACTIVE_SESSIONS {
            return capacity();
        }
        check_capacity(&tx, &owner)?;
        tx.execute("INSERT INTO devices(id,owner_id,label,credential_hash,created_at) VALUES (?1,?2,'Browser session',?3,?4)",params![device,owner,revision(unused_device_secret.as_bytes()),time])?;
        tx.execute("INSERT INTO browser_sessions(token_hash,owner_id,csrf_hash,created_at,expires_at,device_id,last_seen_at) VALUES (?1,?2,?3,?4,?5,?6,?4)",params![revision(session.as_bytes()),owner,revision(csrf.as_bytes()),time,expires,device])?;
        tx.commit()?;
        Ok(SessionGrant {
            token: session,
            csrf,
            identity: Identity {
                owner_id: owner,
                device_id: device,
                expires_at: expires,
            },
        })
    }

    /// Called at admission. Mutating cookie requests must pass a synchronizer
    /// token; the transport separately enforces Origin, Host and cookie policy.
    pub fn session_actor(
        &self,
        session: &str,
        csrf: Option<&str>,
        mutating: bool,
    ) -> Result<(Actor, Identity)> {
        if !valid_token(session) {
            return denied();
        }
        if mutating && !csrf.is_some_and(valid_token) {
            return forbidden();
        }
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let time = now()?;
        let db = self.connection()?;
        let row:Option<(String,String,String,i64)>=db.query_row("SELECT s.owner_id,s.device_id,s.csrf_hash,s.expires_at FROM browser_sessions s JOIN devices d ON d.id=s.device_id AND d.owner_id=s.owner_id WHERE s.token_hash=?1 AND s.revoked_at IS NULL AND d.revoked_at IS NULL AND s.created_at<=?2 AND s.last_seen_at<=?2 AND s.last_seen_at>?3 AND s.expires_at>?2",params![revision(session.as_bytes()),time,time-SESSION_IDLE_SECONDS],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        let Some((owner, device, saved_csrf, expires)) = row else {
            return denied();
        };
        if mutating && csrf.map(|s| revision(s.as_bytes())).as_deref() != Some(&saved_csrf) {
            return forbidden();
        }
        db.execute(
            "UPDATE browser_sessions SET last_seen_at=?1 WHERE token_hash=?2",
            params![time, revision(session.as_bytes())],
        )?;
        Ok((
            Actor {
                owner: owner.clone(),
                device: device.clone(),
            },
            Identity {
                owner_id: owner,
                device_id: device,
                expires_at: expires,
            },
        ))
    }

    pub fn logout(&self, session: &str, csrf: &str) -> Result<()> {
        // Validation and revocation share the gate, so no writer admitted after
        // logout can keep using the browser's device identity.
        if !valid_token(session) || !valid_token(csrf) {
            return denied();
        }
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let device:Option<String>=tx.query_row("SELECT device_id FROM browser_sessions WHERE token_hash=?1 AND csrf_hash=?2 AND revoked_at IS NULL",params![revision(session.as_bytes()),revision(csrf.as_bytes())],|r|r.get(0)).optional()?;
        let Some(device) = device else {
            return denied();
        };
        revoke(&tx, &device, now()?)?;
        tx.commit()?;
        Ok(())
    }

    pub fn issue_device(&self, actor: &Actor, label: &str) -> Result<DeviceGrant> {
        if label.trim().is_empty()
            || label.chars().count() > 64
            || label.len() > 256
            || label.chars().any(char::is_control)
        {
            return Err(Error::Protocol(ProtocolError::InvalidRequest {}));
        }
        let secret = token()?;
        let id = auth::random_id("dev")?;
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let time = now()?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        expire_sessions(&tx, time)?;
        owner_actor(&tx, actor)?;
        check_capacity(&tx, &actor.owner)?;
        tx.execute("INSERT INTO devices(id,owner_id,label,credential_hash,created_at) VALUES (?1,?2,?3,?4,?5)",params![id,actor.owner,label,revision(secret.as_bytes()),time])?;
        tx.commit()?;
        Ok(DeviceGrant {
            token: secret,
            device: DeviceInfo {
                id,
                label: label.to_owned(),
                created_at: time,
                revoked_at: None,
                browser: false,
            },
        })
    }

    pub fn devices(&self, actor: &Actor) -> Result<Vec<DeviceInfo>> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let db = self.connection()?;
        owner_actor(&db, actor)?;
        let devices=db.prepare("SELECT d.id,d.label,d.created_at,d.revoked_at,EXISTS(SELECT 1 FROM browser_sessions s WHERE s.device_id=d.id) FROM devices d WHERE d.owner_id=?1 ORDER BY (d.revoked_at IS NOT NULL),d.created_at DESC,d.id LIMIT 256")?
            .query_map([&actor.owner],|r|Ok(DeviceInfo {id:r.get(0)?,label:r.get(1)?,created_at:r.get(2)?,revoked_at:r.get(3)?,browser:r.get(4)?}))?.collect::<std::result::Result<_,_>>()?;
        Ok(devices)
    }

    pub fn revoke_device(&self, actor: &Actor, device: &aether_protocol::DeviceId) -> Result<()> {
        let _gate = self.gate.lock().map_err(|_| Error::Task)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        owner_actor(&tx, actor)?;
        let own: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM devices WHERE id=?1 AND owner_id=?2)",
            params![device.as_str(), actor.owner],
            |r| r.get(0),
        )?;
        if !own {
            return Err(Error::Protocol(ProtocolError::NotFound {}));
        }
        revoke(&tx, device.as_str(), now()?)?;
        tx.commit()?;
        Ok(())
    }
}

fn revoke(db: &Connection, device: &str, time: i64) -> Result<()> {
    db.execute(
        "UPDATE devices SET revoked_at=coalesce(revoked_at,?1) WHERE id=?2",
        params![time, device],
    )?;
    db.execute(
        "UPDATE browser_sessions SET revoked_at=coalesce(revoked_at,?1) WHERE device_id=?2",
        params![time, device],
    )?;
    Ok(())
}
fn expire_sessions(db: &Connection, time: i64) -> Result<()> {
    db.execute("UPDATE devices SET revoked_at=?1 WHERE revoked_at IS NULL AND id IN (SELECT device_id FROM browser_sessions WHERE revoked_at IS NULL AND (expires_at<=?1 OR last_seen_at<=?2 OR last_seen_at>?1))",params![time,time-SESSION_IDLE_SECONDS])?;
    db.execute("UPDATE browser_sessions SET revoked_at=?1 WHERE revoked_at IS NULL AND (expires_at<=?1 OR last_seen_at<=?2 OR last_seen_at>?1)",params![time,time-SESSION_IDLE_SECONDS])?;
    Ok(())
}
