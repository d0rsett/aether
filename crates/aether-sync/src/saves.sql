CREATE TABLE local_saves (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    path TEXT NOT NULL,
    before_hash TEXT NOT NULL,
    after_hash TEXT NOT NULL,
    bytes BLOB NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('prepared','saved','uncertain','confirmed','conflicted')),
    operation_id TEXT
);
CREATE INDEX local_saves_pending ON local_saves(binding_id,state);
