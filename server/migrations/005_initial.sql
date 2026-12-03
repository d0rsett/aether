CREATE TABLE initial_vaults (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id), owner_id TEXT NOT NULL REFERENCES owners(id),
    name TEXT NOT NULL, ready INTEGER NOT NULL CHECK(ready IN (0,1))
);
CREATE TABLE initial_blobs (
    id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id),
    device_id TEXT NOT NULL REFERENCES devices(id), sha256 TEXT NOT NULL,
    byte_length INTEGER NOT NULL CHECK(byte_length>=0), bytes BLOB NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE initial_snapshots (
    id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id),
    device_id TEXT NOT NULL REFERENCES devices(id), epoch TEXT NOT NULL, sequence INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, file_count INTEGER NOT NULL, byte_length INTEGER NOT NULL
);
CREATE TABLE initial_snapshot_files (
    snapshot_id TEXT NOT NULL REFERENCES initial_snapshots(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, file_id TEXT NOT NULL, state_json TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(snapshot_id,position), UNIQUE(snapshot_id,file_id)
);
