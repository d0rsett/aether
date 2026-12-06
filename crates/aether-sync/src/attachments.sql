CREATE TABLE attachment_captures (
    save_id TEXT PRIMARY KEY REFERENCES local_saves(id)
);
CREATE TABLE saved_attachments (
    save_id TEXT NOT NULL REFERENCES attachment_captures(save_id),
    path TEXT NOT NULL,
    file_id TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes BLOB NOT NULL,
    base_json TEXT,
    PRIMARY KEY(save_id,path)
);
CREATE TABLE incoming_attachments (
    id TEXT PRIMARY KEY,
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    revision TEXT NOT NULL,
    state_json TEXT NOT NULL,
    bytes BLOB NOT NULL,
    local_bytes BLOB,
    expected_hash TEXT,
    base_json TEXT,
    applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
    UNIQUE(binding_id,file_id,epoch,revision)
);
CREATE TABLE observed_attachments (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    state_json TEXT NOT NULL,
    PRIMARY KEY(binding_id,file_id,epoch)
);
CREATE TABLE attachment_dependency_captures (
    note_id TEXT PRIMARY KEY REFERENCES note_incoming(id)
);
CREATE TABLE note_attachment_dependencies (
    note_id TEXT NOT NULL REFERENCES attachment_dependency_captures(note_id),
    file_id TEXT NOT NULL,
    state_json TEXT NOT NULL,
    PRIMARY KEY(note_id,file_id)
);
CREATE TABLE received_attachment_contents (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    epoch TEXT NOT NULL,
    file_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    state_json TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY(binding_id,epoch,file_id,revision)
);
