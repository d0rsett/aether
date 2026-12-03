CREATE TABLE bindings (
    id TEXT PRIMARY KEY,
    local_path TEXT NOT NULL,
    folder_identity TEXT NOT NULL,
    connected INTEGER NOT NULL CHECK(connected IN (0,1)),
    json TEXT NOT NULL
);
CREATE UNIQUE INDEX active_folder ON bindings(local_path,folder_identity) WHERE connected=1;
CREATE TABLE queue (
    ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    operation_id TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','sending','unknown','confirmed','conflict','failed')),
    receipt TEXT,
    UNIQUE(binding_id, operation_id)
);
CREATE TABLE bases (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY(binding_id,file_id)
);
CREATE TABLE downloads (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY(binding_id,file_id)
);
CREATE TABLE conflicts (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY(binding_id,file_id)
);
CREATE TABLE incoming (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    group_id TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY(binding_id,group_id)
);
