CREATE TABLE external_observations (
    binding_id TEXT NOT NULL REFERENCES bindings(id),
    file_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    first_seen_ms INTEGER NOT NULL CHECK(first_seen_ms >= 0),
    PRIMARY KEY(binding_id,file_id)
);
