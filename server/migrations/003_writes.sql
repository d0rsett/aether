-- One active intent per data directory; the store gate serializes all operations.
-- Payloads are durable recovery data, independent of the disposable search index.
CREATE TABLE operation_groups_v3 (
  vault_id TEXT NOT NULL, group_id TEXT NOT NULL, device_id TEXT NOT NULL,
  operation_id TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER CHECK(sequence>0),
  PRIMARY KEY(vault_id,epoch,group_id),
  UNIQUE(vault_id,epoch,device_id,operation_id), UNIQUE(vault_id,epoch,sequence),
  FOREIGN KEY(vault_id,device_id,operation_id) REFERENCES operation_receipts(vault_id,device_id,operation_id)
);
CREATE TABLE journal_events_v3 (
  vault_id TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0),
  group_id TEXT NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,epoch,sequence), UNIQUE(vault_id,epoch,group_id),
  FOREIGN KEY(vault_id,epoch,group_id) REFERENCES operation_groups_v3(vault_id,epoch,group_id)
);
INSERT INTO operation_groups_v3 SELECT * FROM operation_groups;
INSERT INTO journal_events_v3 SELECT * FROM journal_events;
DROP TABLE journal_events;
DROP TABLE operation_groups;
ALTER TABLE operation_groups_v3 RENAME TO operation_groups;
ALTER TABLE journal_events_v3 RENAME TO journal_events;

CREATE TABLE write_intent (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), plan_json TEXT NOT NULL
);
CREATE TABLE write_objects (
  sha256 TEXT PRIMARY KEY NOT NULL CHECK(length(sha256)=64), bytes BLOB NOT NULL
);
CREATE TABLE operation_bindings (
  vault_id TEXT NOT NULL, epoch TEXT NOT NULL, group_id TEXT NOT NULL,
  device_id TEXT NOT NULL, operation_id TEXT NOT NULL,
  PRIMARY KEY(vault_id,epoch,group_id),
  FOREIGN KEY(vault_id,device_id,operation_id) REFERENCES operation_receipts(vault_id,device_id,operation_id)
);
INSERT INTO operation_bindings SELECT vault_id,epoch,group_id,device_id,operation_id FROM operation_groups;
