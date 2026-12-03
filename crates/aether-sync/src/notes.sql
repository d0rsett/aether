CREATE TABLE note_positions (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    cursor_json TEXT NOT NULL,
    PRIMARY KEY(binding_id,file_id)
);
CREATE TABLE note_incoming (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    path TEXT NOT NULL,
    state_json TEXT NOT NULL,
    base_json TEXT NOT NULL,
    bytes BLOB,
    expected_hash TEXT,
    local_bytes BLOB,
    draft_bytes BLOB,
    observed_bytes BLOB,
    cursor_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared','applied','conflict')),
    resolved INTEGER NOT NULL DEFAULT 0
    ,resolution_of TEXT
    ,save_barrier INTEGER
);
CREATE INDEX note_incoming_pending ON note_incoming(binding_id,file_id,state);
CREATE TABLE resolved_operations (
    binding_id TEXT NOT NULL REFERENCES bindings(id), operation_id TEXT NOT NULL,
    PRIMARY KEY(binding_id,operation_id)
);
CREATE TABLE local_resolutions (
    job_id TEXT PRIMARY KEY REFERENCES local_saves(id),
    source_id TEXT NOT NULL REFERENCES note_incoming(id),
    server_json TEXT NOT NULL, save_barrier INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared','complete','cancelled'))
);
