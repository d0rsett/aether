CREATE TABLE merge_drafts (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version > 0),
    source_id TEXT NOT NULL REFERENCES note_incoming(id),
    content TEXT NOT NULL,
    PRIMARY KEY(binding_id, file_id, version)
);
CREATE TABLE retained_note_sources (
    note_id TEXT PRIMARY KEY REFERENCES note_incoming(id),
    source_id TEXT NOT NULL REFERENCES note_incoming(id)
);
