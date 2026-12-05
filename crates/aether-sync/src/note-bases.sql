CREATE TABLE note_bases (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    revision TEXT NOT NULL,
    state_json TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY(binding_id,file_id,epoch,revision)
);
