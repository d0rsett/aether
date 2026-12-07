use crate::*;

/// Initial-transfer HTTP contracts. Snapshot bytes stay pinned until expires_at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    #[serde(default = "legacy_version")]
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub directory_count: u32,
    pub id: SnapshotId,
    pub vault_id: VaultId,
    pub cursor: Cursor,
    pub expires_at: i64,
    pub file_count: u32,
    pub byte_length: u64,
}
fn legacy_version() -> u32 {
    1
}
fn is_zero(v: &u32) -> bool {
    *v == 0
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotPage {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directories: Vec<DirectoryState>,
    pub snapshot: Snapshot,
    pub offset: u32,
    pub files: Vec<FileState>,
    pub has_more: bool,
}
impl SnapshotPage {
    pub fn validate(&self) -> Result<(), DecodeError> {
        require(
            self.files.len() + self.directories.len() <= 128
                && self.snapshot.directory_count <= 16384
                && self.snapshot.file_count <= 16384
                && self.snapshot.byte_length <= 512 * 1024 * 1024
                && self.snapshot.expires_at > 0,
            "Invalid snapshot bounds",
        )?;
        validate_directories(&self.directories)?;
        let next = u64::from(self.offset) + self.files.len() as u64 + self.directories.len() as u64;
        let count = u64::from(self.snapshot.file_count) + u64::from(self.snapshot.directory_count);
        require(
            next <= count
                && self.has_more == (next < count)
                && !(self.has_more && self.files.is_empty() && self.directories.is_empty()),
            "Invalid snapshot continuation",
        )?;
        let mut ids = std::collections::BTreeSet::new();
        let mut paths = std::collections::BTreeSet::new();
        for file in &self.files {
            if let FileState::Deleted { file_id, .. } = file {
                require(ids.insert(file_id), "Duplicate file ID")?;
                continue;
            }
            let FileState::Live {
                file_id,
                path,
                byte_length,
                ..
            } = file
            else {
                return require(false, "Snapshot contains a tombstone");
            };
            require(
                *byte_length <= MAX_FILE_BYTES && ids.insert(file_id) && paths.insert(path),
                "Invalid snapshot entry",
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_pages_validate_continuation_entries_and_resource_bounds() {
        let mut page: SnapshotPage = serde_json::from_value(serde_json::json!({
            "snapshot":{"id":format!("snp_{}","1".repeat(32)),"vaultId":format!("vlt_{}","2".repeat(32)),"cursor":{"epoch":format!("epc_{}","3".repeat(32)),"sequence":"0"},"expiresAt":1,"fileCount":1,"byteLength":0},
            "offset":0,"files":[{"kind":"live","fileId":format!("fil_{}","4".repeat(32)),"path":"A.md","revision":"1","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","byteLength":0}],"hasMore":false
        })).unwrap();
        page.validate().unwrap();
        page.has_more = true;
        assert!(page.validate().is_err());
        page.snapshot.file_count = 2;
        page.validate().unwrap();
        page.files.push(page.files[0].clone());
        page.has_more = false;
        assert!(page.validate().is_err());
        page.files.pop();
        page.has_more = true;
        page.snapshot.byte_length = 512 * 1024 * 1024 + 1;
        assert!(page.validate().is_err());
        page.snapshot.byte_length = 0;
        page.files.clear();
        assert!(page.validate().is_err());
    }
}
