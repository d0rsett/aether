CREATE TABLE queue_control (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id),
    paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1))
);
CREATE TABLE queue_attempts (
    binding_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 4294967295),
    next_at_ms INTEGER NOT NULL CHECK(next_at_ms>=0),
    failure_json TEXT NOT NULL,
    PRIMARY KEY(binding_id,operation_id),
    FOREIGN KEY(binding_id,operation_id) REFERENCES queue(binding_id,operation_id)
);
