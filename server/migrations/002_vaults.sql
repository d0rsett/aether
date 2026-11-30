CREATE TABLE vaults (
  id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES owners(id),
  name TEXT NOT NULL, epoch TEXT NOT NULL,
  journal_sequence INTEGER NOT NULL DEFAULT 0 CHECK(journal_sequence>=0)
);
CREATE TABLE directories (
  vault_id TEXT NOT NULL REFERENCES vaults(id), path TEXT NOT NULL,
  PRIMARY KEY(vault_id,path)
);
CREATE TABLE history_objects (
  object_key TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  byte_length INTEGER NOT NULL CHECK(byte_length>=0), created_at INTEGER NOT NULL
);
CREATE TABLE files (
  vault_id TEXT NOT NULL REFERENCES vaults(id), id TEXT NOT NULL, path TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK(current_revision>0),
  deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
  sha256 TEXT, byte_length INTEGER CHECK(byte_length>=0),
  PRIMARY KEY(vault_id,id),
  CHECK((deleted=1 AND sha256 IS NULL AND byte_length IS NULL) OR (deleted=0 AND sha256 IS NOT NULL AND length(sha256)=64 AND byte_length IS NOT NULL)),
  FOREIGN KEY(vault_id,id,current_revision) REFERENCES file_revisions(vault_id,file_id,revision) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX live_paths ON files(vault_id,path) WHERE deleted=0;
CREATE TABLE file_revisions (
  vault_id TEXT NOT NULL, file_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  path TEXT NOT NULL, sha256 TEXT, byte_length INTEGER CHECK(byte_length>=0),
  deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
  history_key TEXT REFERENCES history_objects(object_key), created_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,file_id,revision),
  FOREIGN KEY(vault_id,file_id) REFERENCES files(vault_id,id)
);
CREATE TABLE tombstones (
  vault_id TEXT NOT NULL, file_id TEXT NOT NULL, revision INTEGER NOT NULL,
  path TEXT NOT NULL, deleted_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,file_id),
  FOREIGN KEY(vault_id,file_id,revision) REFERENCES file_revisions(vault_id,file_id,revision)
);
CREATE TABLE uploads (
  id TEXT PRIMARY KEY NOT NULL, vault_id TEXT NOT NULL REFERENCES vaults(id),
  device_id TEXT NOT NULL REFERENCES devices(id), sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK(byte_length>=0),
  state TEXT NOT NULL CHECK(state IN ('receiving','ready')), expires_at INTEGER NOT NULL
);
CREATE TABLE operation_receipts (
  vault_id TEXT NOT NULL REFERENCES vaults(id), device_id TEXT NOT NULL REFERENCES devices(id),
  operation_id TEXT NOT NULL, request_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','committed','rejected')),
  result_json TEXT, created_at INTEGER NOT NULL, result_expires_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,device_id,operation_id)
);
CREATE TABLE operation_groups (
  vault_id TEXT NOT NULL, group_id TEXT NOT NULL, device_id TEXT NOT NULL,
  operation_id TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER CHECK(sequence>0),
  PRIMARY KEY(vault_id,group_id), UNIQUE(vault_id,device_id,operation_id), UNIQUE(vault_id,epoch,sequence),
  FOREIGN KEY(vault_id,device_id,operation_id) REFERENCES operation_receipts(vault_id,device_id,operation_id)
);
CREATE TABLE journal_events (
  vault_id TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0),
  group_id TEXT NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(vault_id,epoch,sequence), UNIQUE(vault_id,group_id),
  FOREIGN KEY(vault_id,group_id) REFERENCES operation_groups(vault_id,group_id)
);
