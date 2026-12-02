ALTER TABLE browser_sessions ADD COLUMN device_id TEXT REFERENCES devices(id);
ALTER TABLE browser_sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
-- Earlier schema has no session issuer. Unbound legacy rows cannot authenticate.
UPDATE browser_sessions SET revoked_at=created_at WHERE device_id IS NULL;
CREATE UNIQUE INDEX session_devices ON browser_sessions(device_id) WHERE device_id IS NOT NULL;
CREATE INDEX live_sessions ON browser_sessions(owner_id,revoked_at,expires_at);
CREATE TABLE login_attempts (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  window_start INTEGER NOT NULL, attempts INTEGER NOT NULL CHECK(attempts>=0)
);
INSERT INTO login_attempts VALUES (1,0,0);
