CREATE TABLE reconciliation_runs (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    source_json TEXT NOT NULL,
    snapshot_json TEXT,
    cached INTEGER NOT NULL DEFAULT 0 CHECK(cached IN (0,1)),
    expired INTEGER NOT NULL DEFAULT 0 CHECK(expired IN (0,1)),
    applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
    release_pending INTEGER NOT NULL DEFAULT 0 CHECK(release_pending IN (0,1))
);
CREATE TABLE reconciliation_files (
    run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
    position INTEGER NOT NULL CHECK(position >= 0),
    file_id TEXT NOT NULL,
    path_key TEXT NOT NULL,
    state_json TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY(run_id,file_id),
    UNIQUE(run_id,position),
    UNIQUE(run_id,path_key)
);
