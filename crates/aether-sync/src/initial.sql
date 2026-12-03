CREATE TABLE initial_transfers (
    id TEXT PRIMARY KEY, source_path TEXT NOT NULL, folder_identity TEXT NOT NULL,
    binding_id TEXT REFERENCES bindings(id), direction TEXT NOT NULL,
    snapshot_json TEXT, cursor_json TEXT, complete INTEGER NOT NULL DEFAULT 0,
    output_path TEXT, output_binding TEXT REFERENCES bindings(id), output_identity TEXT,
    server TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
    binding_json TEXT, cached INTEGER NOT NULL DEFAULT 0, release_pending INTEGER NOT NULL DEFAULT 0,
    expired INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE binding_cursors (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id), cursor_json TEXT NOT NULL
);
CREATE TABLE initial_files (
    transfer_id TEXT NOT NULL REFERENCES initial_transfers(id),
    position INTEGER NOT NULL, file_id TEXT NOT NULL, state_json TEXT NOT NULL, bytes BLOB,
    PRIMARY KEY(transfer_id,file_id), UNIQUE(transfer_id,position)
);
