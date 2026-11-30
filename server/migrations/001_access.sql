CREATE TABLE owners (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  id TEXT NOT NULL UNIQUE, username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE devices (
  id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES owners(id),
  label TEXT NOT NULL, credential_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE TABLE browser_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES owners(id),
  csrf_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at), revoked_at INTEGER
);
CREATE TABLE integrity_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  blocked INTEGER NOT NULL CHECK(blocked IN (0,1)), checked_at INTEGER NOT NULL
);
INSERT INTO integrity_state VALUES (1,0,0);
