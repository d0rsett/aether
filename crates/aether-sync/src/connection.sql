CREATE TABLE connection_state (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id),
    failure_json TEXT NOT NULL
);
