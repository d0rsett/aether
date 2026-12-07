CREATE TABLE directory_bases (
 binding_id TEXT NOT NULL REFERENCES bindings(id), path TEXT NOT NULL,
 json TEXT NOT NULL, PRIMARY KEY(binding_id,path)
);
CREATE TABLE initial_directories (
 transfer_id TEXT NOT NULL REFERENCES initial_transfers(id), path TEXT NOT NULL,
 json TEXT NOT NULL, PRIMARY KEY(transfer_id,path)
);
CREATE TABLE namespace_jobs (
 id TEXT PRIMARY KEY, binding_id TEXT NOT NULL REFERENCES bindings(id),
 epoch TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('local','incoming')),
 group_json TEXT NOT NULL, operation_json TEXT, remote_json TEXT,
 phase TEXT NOT NULL CHECK(phase IN ('prepared','ready','conflict','applying','rolling_back','applied','cancelled')),
 issue TEXT, baseline_json TEXT NOT NULL, directory_baseline_json TEXT NOT NULL,
 snapshot_run TEXT REFERENCES reconciliation_runs(id)
);
CREATE TABLE namespace_objects (
 job_id TEXT NOT NULL REFERENCES namespace_jobs(id), sha256 TEXT NOT NULL,
 bytes BLOB NOT NULL, PRIMARY KEY(job_id,sha256)
);
CREATE TABLE namespace_cursors (
 binding_id TEXT PRIMARY KEY REFERENCES bindings(id), epoch TEXT NOT NULL, sequence TEXT NOT NULL
);
-- Envelope-only upgrade preserves Operation JSON, IDs and the server request
-- digest. An already committed v1 operation remains an exact semantic replay.
UPDATE queue SET body=json_set(body,'$.protocolVersion',2)
 WHERE json_extract(body,'$.protocolVersion')=1;
UPDATE queue SET receipt=json_set(receipt,'$.protocolVersion',2)
 WHERE receipt IS NOT NULL AND json_extract(receipt,'$.protocolVersion')=1;
CREATE TABLE reconciliation_directories (
 run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),path TEXT NOT NULL,
 json TEXT NOT NULL, PRIMARY KEY(run_id,path)
);
ALTER TABLE initial_transfers ADD COLUMN namespace_version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE namespace_snapshot_runs (
 run_id TEXT PRIMARY KEY REFERENCES reconciliation_runs(id),binding_id TEXT NOT NULL REFERENCES bindings(id),
 epoch TEXT NOT NULL,baseline_json TEXT NOT NULL,directory_json TEXT NOT NULL
);
-- Tombstones can share a path with a later, distinct file identity.
ALTER TABLE reconciliation_files RENAME TO reconciliation_files_v12;
CREATE TABLE reconciliation_files (
 run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),position INTEGER NOT NULL CHECK(position>=0),
 file_id TEXT NOT NULL,path_key TEXT NOT NULL,state_json TEXT NOT NULL,bytes BLOB NOT NULL,
 PRIMARY KEY(run_id,file_id),UNIQUE(run_id,position)
);
INSERT INTO reconciliation_files SELECT * FROM reconciliation_files_v12;
DROP TABLE reconciliation_files_v12;
