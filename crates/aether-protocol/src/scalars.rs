use serde::{Deserialize, Serialize};

pub const MAX_COUNTER: u64 = i64::MAX as u64;

macro_rules! scalar {
    ($name:ident, $check:expr) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }
        impl TryFrom<String> for $name {
            type Error = String;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                if ($check)(&value) {
                    Ok(Self(value))
                } else {
                    Err(concat!("Invalid ", stringify!($name)).into())
                }
            }
        }
        impl From<$name> for String {
            fn from(value: $name) -> Self {
                value.0
            }
        }
    };
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn identifier(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(|suffix| hex(suffix, 32))
}
fn counter(value: &str, positive: bool) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && value.bytes().all(|c| c.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'))
        && value
            .parse::<u64>()
            .is_ok_and(|n| n <= MAX_COUNTER && (!positive || n > 0))
}

scalar!(OwnerId, |v: &str| identifier(v, "own_"));
scalar!(VaultId, |v: &str| identifier(v, "vlt_"));
scalar!(DeviceId, |v: &str| identifier(v, "dev_"));
scalar!(FileId, |v: &str| identifier(v, "fil_"));
scalar!(OperationId, |v: &str| identifier(v, "op_"));
scalar!(GroupId, |v: &str| identifier(v, "grp_"));
scalar!(Epoch, |v: &str| identifier(v, "epc_"));
scalar!(UploadId, |v: &str| identifier(v, "upl_"));
scalar!(SnapshotId, |v: &str| identifier(v, "snp_"));
scalar!(Revision, |v: &str| counter(v, true));
scalar!(Sequence, |v: &str| counter(v, false));
scalar!(Sha256, |v: &str| hex(v, 64));
scalar!(RelativePath, portable_path);

impl Sequence {
    pub fn number(&self) -> u64 {
        // Construction/deserialization is validated; avoid unchecked parsing nevertheless.
        self.0.bytes().fold(0, |n, c| n * 10 + u64::from(c - b'0'))
    }
}

pub fn portable_path(value: &str) -> bool {
    if value.is_empty() || value.len() > 1024 || value.contains('\\') {
        return false;
    }
    value.split('/').all(|part| {
        let upper = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        !part.is_empty()
            && part.len() <= 255
            && !matches!(part, "." | "..")
            && !part.ends_with(['.', ' '])
            && !part
                .chars()
                .any(|c| c.is_control() || "<>:\"|?*".contains(c))
            && ![".aether", ".obsidian", ".git"]
                .iter()
                .any(|name| part.eq_ignore_ascii_case(name))
            && !matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            && !upper
                .strip_prefix("COM")
                .or_else(|| upper.strip_prefix("LPT"))
                .is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
    })
}
