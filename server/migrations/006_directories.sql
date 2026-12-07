CREATE TABLE directory_versions (
  vault_id TEXT NOT NULL REFERENCES vaults(id), path TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
  PRIMARY KEY(vault_id,path)
);
ALTER TABLE initial_snapshots ADD COLUMN protocol_version INTEGER NOT NULL DEFAULT 1;
INSERT INTO directory_versions SELECT vault_id,path,1,0 FROM directories;
CREATE TABLE snapshot_directories (
  snapshot_id TEXT NOT NULL REFERENCES initial_snapshots(id),
  path TEXT NOT NULL, revision INTEGER NOT NULL, deleted INTEGER NOT NULL,
  PRIMARY KEY(snapshot_id,path)
);
