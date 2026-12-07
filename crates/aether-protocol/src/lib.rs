//! Minimal wire contracts. No authentication, disk access, queue, or server is implemented here.

mod scalars;
mod snapshot;
use base64::{engine::general_purpose::STANDARD, Engine};
pub use scalars::*;
use serde::{Deserialize, Serialize};
pub use snapshot::*;
use std::collections::BTreeSet;

pub const PROTOCOL_VERSION: u32 = 2;
pub const MAX_JSON_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_INLINE_BYTES: u32 = 1024 * 1024;
pub const MAX_FILE_BYTES: u32 = 64 * 1024 * 1024;
pub const MAX_GROUP_CHANGES: usize = 128;
pub const MAX_PAGE_SIZE: usize = 512;
pub const MIN_OPERATION_RETENTION_SECONDS: u32 = 90 * 24 * 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    pub protocol_version: u32,
    pub message: Message,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Message {
    Hello(Hello),
    Operation(Operation),
    OperationResult(OperationResult),
    JournalRequest(JournalRequest),
    JournalPage(JournalPage),
    Error { error: ProtocolError },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cursor {
    pub epoch: Epoch,
    pub sequence: Sequence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub max_file_bytes: u32,
    pub max_inline_bytes: u32,
    pub max_group_changes: u32,
    pub max_page_size: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hello {
    pub owner_id: OwnerId,
    pub device_id: DeviceId,
    pub vault_id: VaultId,
    pub cursor: Cursor,
    pub limits: Limits,
    pub operation_result_retention_seconds: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Content {
    Inline {
        base64: String,
        sha256: Sha256,
        byte_length: u32,
    },
    Upload {
        upload_id: UploadId,
        sha256: Sha256,
        byte_length: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Change {
    Create {
        file_id: FileId,
        path: RelativePath,
        content: Content,
    },
    Update {
        file_id: FileId,
        expected_revision: Revision,
        content: Content,
    },
    Delete {
        file_id: FileId,
        expected_revision: Revision,
    },
    Rename {
        file_id: FileId,
        expected_revision: Revision,
        path: RelativePath,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        content: Option<Content>,
    },
}

impl Change {
    pub fn file_id(&self) -> &FileId {
        match self {
            Self::Create { file_id, .. }
            | Self::Update { file_id, .. }
            | Self::Delete { file_id, .. }
            | Self::Rename { file_id, .. } => file_id,
        }
    }
}

/// Directories have path identity. Rename deletes old paths and creates new
/// paths in one group; file identities remain stable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectoryChange {
    pub path: RelativePath,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub expected_revision: Option<Revision>,
    pub deleted: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectoryState {
    pub path: RelativePath,
    pub revision: Revision,
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Operation {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directories: Vec<DirectoryChange>,
    pub vault_id: VaultId,
    pub device_id: DeviceId,
    pub operation_id: OperationId,
    pub group_id: GroupId,
    pub epoch: Epoch,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FileState {
    Live {
        file_id: FileId,
        path: RelativePath,
        revision: Revision,
        sha256: Sha256,
        byte_length: u32,
    },
    Deleted {
        file_id: FileId,
        path: RelativePath,
        revision: Revision,
    },
}

impl FileState {
    pub fn file_id(&self) -> &FileId {
        match self {
            Self::Live { file_id, .. } | Self::Deleted { file_id, .. } => file_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommittedGroup {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directories: Vec<DirectoryState>,
    pub group_id: GroupId,
    pub device_id: DeviceId,
    pub operation_id: OperationId,
    pub cursor: Cursor,
    pub files: Vec<FileState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum OperationOutcome {
    Committed { group: CommittedGroup },
    Rejected { error: ProtocolError },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationResult {
    pub vault_id: VaultId,
    pub device_id: DeviceId,
    pub operation_id: OperationId,
    pub outcome: OperationOutcome,
}

// Omitted optionals are allowed. Explicit null is rejected in both languages.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JournalRequest {
    pub vault_id: VaultId,
    pub after: Cursor,
    pub limit: u32,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub through: Option<Cursor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JournalPage {
    pub vault_id: VaultId,
    pub after: Cursor,
    pub through: Cursor,
    pub next: Cursor,
    pub has_more: bool,
    pub groups: Vec<CommittedGroup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitKind {
    FileBytes,
    InlineBytes,
    GroupChanges,
    PageSize,
    RequestBytes,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "code",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ProtocolError {
    InvalidRequest {},
    Unauthenticated {},
    Forbidden {},
    NotFound {},
    Conflict {
        file_id: FileId,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        current_revision: Option<Revision>,
    },
    UnsupportedProtocol {
        supported_versions: Vec<u32>,
    },
    CursorExpired {
        minimum_cursor: Cursor,
    },
    EpochMismatch {
        current_epoch: Epoch,
    },
    OperationIdReused {},
    OperationResultExpired {},
    QuotaExceeded {},
    UploadNotReady {
        upload_id: UploadId,
    },
    LimitExceeded {
        limit: LimitKind,
    },
    RateLimited {
        retry_after_ms: u32,
    },
    TemporarilyUnavailable {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "present"
        )]
        retry_after_ms: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    InvalidMessage(String),
    UnsupportedProtocol(u32),
}
impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for DecodeError {}
type Check = Result<(), DecodeError>;
fn require(condition: bool, reason: &str) -> Check {
    if condition {
        Ok(())
    } else {
        Err(DecodeError::InvalidMessage(reason.into()))
    }
}

fn validate_error(error: &ProtocolError) -> Check {
    match error {
        ProtocolError::UnsupportedProtocol { supported_versions } => require(
            !supported_versions.is_empty()
                && supported_versions.len() <= 8
                && supported_versions.iter().all(|v| *v > 0)
                && supported_versions.iter().collect::<BTreeSet<_>>().len()
                    == supported_versions.len(),
            "Invalid supported versions",
        ),
        ProtocolError::RateLimited { retry_after_ms }
        | ProtocolError::TemporarilyUnavailable {
            retry_after_ms: Some(retry_after_ms),
        } => require(
            (1..=86_400_000).contains(retry_after_ms),
            "Invalid retry delay",
        ),
        _ => Ok(()),
    }
}
fn validate_content(content: &Content) -> Check {
    match content {
        Content::Inline {
            base64,
            byte_length,
            ..
        } => {
            require(
                *byte_length <= MAX_INLINE_BYTES
                    && base64.len() <= (MAX_INLINE_BYTES as usize).div_ceil(3) * 4,
                "Inline content too large",
            )?;
            let bytes = STANDARD
                .decode(base64)
                .map_err(|_| DecodeError::InvalidMessage("Invalid base64".into()))?;
            require(
                bytes.len() == *byte_length as usize && STANDARD.encode(&bytes) == *base64,
                "Invalid inline byte length or encoding",
            )
        }
        Content::Upload { byte_length, .. } => {
            require(*byte_length <= MAX_FILE_BYTES, "File too large")
        }
    }
}
fn validate_directories(directories: &[DirectoryState]) -> Check {
    let mut paths = BTreeSet::new();
    require(directories.len() <= 16384, "Too many directories")?;
    for directory in directories {
        require(paths.insert(&directory.path), "Duplicate directory path")?;
    }
    Ok(())
}
fn validate_group(group: &CommittedGroup) -> Check {
    require(
        group.cursor.sequence.number() > 0,
        "Committed sequence must be positive",
    )?;
    require(
        !(group.files.is_empty() && group.directories.is_empty())
            && group.files.len() + group.directories.len() <= MAX_GROUP_CHANGES,
        "Invalid group size",
    )?;
    validate_directories(&group.directories)?;
    let mut seen = BTreeSet::new();
    let mut paths = BTreeSet::new();
    for file in &group.files {
        require(seen.insert(file.file_id()), "Duplicate file ID")?;
        if let FileState::Live {
            path, byte_length, ..
        } = file
        {
            require(
                *byte_length <= MAX_FILE_BYTES && paths.insert(path),
                "Invalid live file",
            )?;
        }
    }
    Ok(())
}

impl Envelope {
    pub fn validate(&self) -> Check {
        require(self.protocol_version > 0, "Invalid protocol version")?;
        if self.protocol_version != PROTOCOL_VERSION {
            return Err(DecodeError::UnsupportedProtocol(self.protocol_version));
        }
        match &self.message {
            Message::Hello(hello) => {
                let limits = &hello.limits;
                require(
                    (1..=MAX_FILE_BYTES).contains(&limits.max_file_bytes)
                        && limits.max_inline_bytes > 0
                        && limits.max_inline_bytes <= MAX_INLINE_BYTES
                        && limits.max_inline_bytes <= limits.max_file_bytes
                        && (1..=MAX_GROUP_CHANGES as u32).contains(&limits.max_group_changes)
                        && (1..=MAX_PAGE_SIZE as u32).contains(&limits.max_page_size)
                        && hello.operation_result_retention_seconds
                            >= MIN_OPERATION_RETENTION_SECONDS,
                    "Invalid server limits",
                )
            }
            Message::Operation(operation) => {
                require(
                    !(operation.changes.is_empty() && operation.directories.is_empty())
                        && operation.changes.len() + operation.directories.len()
                            <= MAX_GROUP_CHANGES,
                    "Invalid change count",
                )?;
                let mut directory_paths = BTreeSet::new();
                for directory in &operation.directories {
                    require(
                        directory_paths.insert(&directory.path),
                        "Duplicate directory path",
                    )?;
                    require(
                        !directory.deleted || directory.expected_revision.is_some(),
                        "Deletion requires a directory revision",
                    )?;
                }
                let mut files = BTreeSet::new();
                let mut paths = BTreeSet::new();
                for change in &operation.changes {
                    require(files.insert(change.file_id()), "Duplicate file ID")?;
                    match change {
                        Change::Create { path, content, .. } => {
                            require(paths.insert(path), "Duplicate target path")?;
                            validate_content(content)?;
                        }
                        Change::Update { content, .. } => validate_content(content)?,
                        Change::Rename { path, content, .. } => {
                            require(paths.insert(path), "Duplicate target path")?;
                            if let Some(content) = content {
                                validate_content(content)?;
                            }
                        }
                        Change::Delete { .. } => {}
                    }
                }
                Ok(())
            }
            Message::OperationResult(result) => match &result.outcome {
                OperationOutcome::Committed { group } => {
                    validate_group(group)?;
                    require(
                        group.device_id == result.device_id
                            && group.operation_id == result.operation_id,
                        "Mismatched operation result",
                    )
                }
                OperationOutcome::Rejected { error } => validate_error(error),
            },
            Message::JournalRequest(request) => {
                require(
                    (1..=MAX_PAGE_SIZE as u32).contains(&request.limit),
                    "Invalid page limit",
                )?;
                if let Some(through) = &request.through {
                    require(
                        through.epoch == request.after.epoch
                            && through.sequence.number() >= request.after.sequence.number(),
                        "Invalid journal fence",
                    )?;
                }
                Ok(())
            }
            Message::JournalPage(page) => {
                require(
                    page.after.epoch == page.through.epoch
                        && page.after.epoch == page.next.epoch
                        && page.after.sequence.number() <= page.through.sequence.number()
                        && page.groups.len() <= MAX_PAGE_SIZE,
                    "Invalid page cursors",
                )?;
                let mut sequence = page.after.sequence.number();
                let mut ids = BTreeSet::new();
                for group in &page.groups {
                    validate_group(group)?;
                    require(
                        group.cursor.epoch == page.after.epoch
                            && group.cursor.sequence.number() == sequence + 1
                            && ids.insert(&group.group_id),
                        "Invalid journal order",
                    )?;
                    sequence += 1;
                }
                require(
                    page.next.sequence.number() == sequence
                        && sequence <= page.through.sequence.number()
                        && page.has_more == (sequence < page.through.sequence.number())
                        && (!page.has_more || !page.groups.is_empty()),
                    "Invalid page continuation",
                )
            }
            Message::Error { error } => validate_error(error),
        }
    }
}

// JSON.parse treats integral forms such as 1.0/1e0 as integers. Normalize safe
// integral JSON numbers before serde to keep the TS and Rust boundaries aligned.
fn normalize_numbers(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Number(number) if number.is_f64() => {
            if let Some(n) = number.as_f64().filter(|n| {
                n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= 9_007_199_254_740_991.0
            }) {
                *number = serde_json::Number::from(n as u64);
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(normalize_numbers),
        serde_json::Value::Object(fields) => fields.values_mut().for_each(normalize_numbers),
        _ => {}
    }
}

pub fn decode_json(input: &str) -> Result<Envelope, DecodeError> {
    require(input.len() <= MAX_JSON_BYTES, "Message too large")?;
    let mut value: serde_json::Value =
        serde_json::from_str(input).map_err(|e| DecodeError::InvalidMessage(e.to_string()))?;
    normalize_numbers(&mut value);
    if let Some(version) = value
        .get("protocolVersion")
        .and_then(serde_json::Value::as_u64)
    {
        if version > 0 && version <= u32::MAX as u64 && version != u64::from(PROTOCOL_VERSION) {
            return Err(DecodeError::UnsupportedProtocol(version as u32));
        }
    }
    let envelope: Envelope =
        serde_json::from_value(value).map_err(|e| DecodeError::InvalidMessage(e.to_string()))?;
    require(envelope.protocol_version > 0, "Invalid protocol version")?;
    envelope.validate()?;
    Ok(envelope)
}

pub fn encode_json(envelope: &Envelope) -> Result<String, DecodeError> {
    envelope.validate()?;
    let json =
        serde_json::to_string(envelope).map_err(|e| DecodeError::InvalidMessage(e.to_string()))?;
    require(json.len() <= MAX_JSON_BYTES, "Message too large")?;
    Ok(json)
}
