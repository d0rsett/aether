CREATE TABLE reconciliation_progress (
    run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
    file_id TEXT NOT NULL,
    path TEXT NOT NULL,
    base_json TEXT NOT NULL,
    note_id TEXT REFERENCES note_incoming(id),
    issue TEXT,
    done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),
    PRIMARY KEY(run_id,file_id)
);
CREATE TABLE reconciliation_adoptions (
    run_id TEXT PRIMARY KEY REFERENCES reconciliation_runs(id),
    binding_json TEXT NOT NULL
);
CREATE TABLE epoch_held_operations (
    binding_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
    PRIMARY KEY(binding_id,operation_id),
    FOREIGN KEY(binding_id,operation_id) REFERENCES queue(binding_id,operation_id)
);
CREATE TABLE epoch_held_saves (
    save_id TEXT PRIMARY KEY REFERENCES local_saves(id),
    run_id TEXT NOT NULL REFERENCES reconciliation_runs(id)
);
CREATE INDEX bases_path ON bases(binding_id,json_extract(json,'$.file.path'));
CREATE TABLE reconciliation_archived_notes (
    run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
    note_id TEXT NOT NULL REFERENCES note_incoming(id),
    PRIMARY KEY(run_id,note_id)
);
