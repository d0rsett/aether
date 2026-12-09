use crate::{Error, Result};
use serde::Deserialize;
use std::{ffi::OsString, io::Read, net::SocketAddr, path::PathBuf};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileConfig {
    data_dir: Option<PathBuf>,
    bind: Option<SocketAddr>,
    scan_interval_seconds: Option<u64>,
    public_origin: Option<String>,
    content_quota_bytes: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub data_dir: PathBuf,
    pub bind: SocketAddr,
    pub scan_interval_seconds: u64,
    pub public_origin: Option<ApiOrigin>,
    pub content_quota_bytes: u64,
}

/// A canonical HTTPS browser origin. The listener remains a loopback backend;
/// TLS is terminated by the administrator's same-machine reverse proxy.
#[derive(Debug, Clone)]
pub struct ApiOrigin {
    pub(crate) serialized: String,
    pub(crate) authority: String,
}
impl ApiOrigin {
    pub fn parse(value: &str) -> Result<Self> {
        let invalid = || {
            Error::Configuration("publicOrigin must be an HTTPS origin without credentials, path, query, or fragment".into())
        };
        let uri: axum::http::Uri = value.parse().map_err(|_| invalid())?;
        let authority = uri.authority().ok_or_else(invalid)?;
        if uri.scheme_str() != Some("https")
            || value.contains(['@', '#'])
            || !matches!(
                uri.path_and_query().map(|p| p.as_str()),
                None | Some("" | "/")
            )
        {
            return Err(invalid());
        }
        let host = authority.host().to_ascii_lowercase();
        if host.is_empty()
            || host
                .bytes()
                .any(|c| !c.is_ascii_alphanumeric() && !b".-:[]".contains(&c))
        {
            return Err(invalid());
        }
        let port = authority.port_u16();
        // Reconstruct to reject malformed/overflowing ports and ambiguous host text.
        let original = match port {
            Some(p) => format!("{host}:{p}"),
            None => host.clone(),
        };
        if !authority.as_str().eq_ignore_ascii_case(&original) {
            return Err(invalid());
        }
        let host = if let Some(ip) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            format!(
                "[{}]",
                ip.parse::<std::net::Ipv6Addr>().map_err(|_| invalid())?
            )
        } else {
            host
        };
        let authority = match port {
            Some(p) if p != 443 => format!("{host}:{p}"),
            _ => host,
        };
        Ok(Self {
            serialized: format!("https://{authority}"),
            authority,
        })
    }
    pub fn as_str(&self) -> &str {
        &self.serialized
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Init,
    Serve,
    Check,
    Recover,
    ResetPassword,
    Backup,
    VerifyBackup,
    Restore,
    Export,
    Help,
}
pub struct Options {
    pub command: Command,
    pub config: Config,
    pub username: Option<String>,
    pub password_stdin: bool,
    pub destination: Option<PathBuf>,
    pub backup_dir: Option<PathBuf>,
    pub vault_id: Option<aether_protocol::VaultId>,
    pub preserve_device_access: bool,
}

pub const USAGE: &str = r#"aether-server COMMAND [--config FILE] [--data-dir DIR]
  init --username NAME [--password-stdin]
  serve [--bind IP:PORT] [--scan-interval-seconds N] [--public-origin HTTPS_ORIGIN]
  check | recover
  reset-password [--password-stdin]
  backup --destination NEW_DIR
  verify-backup --backup-dir DIR
  restore --backup-dir DIR [--preserve-device-access]
  export --vault-id ID --destination NEW_DIR

Every command except help/verify-backup requires a data directory.
Stop the service before offline administration; existing destinations are never replaced.
Restore revokes sessions/devices by default and rotates journal epochs.
Reset-password revokes every session/device. Passwords use hidden prompts or stdin, never argv.
Relative config dataDir resolves from the config file; CLI paths resolve from the working directory.
Default bind is 127.0.0.1:4521. Without publicOrigin, serve exposes health/readiness only.
The authenticated API requires a loopback backend and an HTTPS public origin."#;

impl Options {
    pub fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Self> {
        let mut args = args.into_iter();
        let first = args.next().unwrap_or_else(|| OsString::from("help"));
        let command = match first.to_str() {
            Some("init") => Command::Init,
            Some("serve") => Command::Serve,
            Some("check") => Command::Check,
            Some("recover") => Command::Recover,
            Some("reset-password") => Command::ResetPassword,
            Some("backup") => Command::Backup,
            Some("verify-backup") => Command::VerifyBackup,
            Some("restore") => Command::Restore,
            Some("export") => Command::Export,
            Some("help" | "--help" | "-h") => Command::Help,
            _ => return Err(Error::Configuration("Unknown command; use --help".into())),
        };
        let mut config_path = None;
        let mut overrides = FileConfig::default();
        let mut username = None;
        let mut password_stdin = false;
        let mut destination = None;
        let mut backup_dir = None;
        let mut vault_id = None;
        let mut preserve_device_access = false;
        let mut seen = std::collections::HashSet::new();
        while let Some(flag) = args.next() {
            let flag = flag
                .to_str()
                .ok_or_else(|| Error::Configuration("Invalid option".into()))?;
            if !seen.insert(flag.to_owned()) {
                return Err(Error::Configuration("Duplicate option".into()));
            }
            if flag == "--password-stdin" {
                password_stdin = true;
                continue;
            }
            if flag == "--preserve-device-access" {
                preserve_device_access = true;
                continue;
            }
            if !matches!(
                flag,
                "--config"
                    | "--data-dir"
                    | "--bind"
                    | "--scan-interval-seconds"
                    | "--username"
                    | "--public-origin"
                    | "--destination"
                    | "--backup-dir"
                    | "--vault-id"
            ) {
                return Err(Error::Configuration("Unknown option; use --help".into()));
            }
            let value = args
                .next()
                .ok_or_else(|| Error::Configuration("Missing option value".into()))?;
            match flag {
                "--config" => config_path = Some(PathBuf::from(value)),
                "--destination" => destination = Some(PathBuf::from(value)),
                "--backup-dir" => backup_dir = Some(PathBuf::from(value)),
                "--vault-id" => {
                    vault_id = Some(
                        value
                            .into_string()
                            .ok()
                            .and_then(|value| aether_protocol::VaultId::try_from(value).ok())
                            .ok_or_else(|| Error::Configuration("Invalid vault ID".into()))?,
                    )
                }
                "--data-dir" => overrides.data_dir = Some(PathBuf::from(value)),
                "--public-origin" => {
                    overrides.public_origin = Some(
                        value
                            .into_string()
                            .map_err(|_| Error::Configuration("Origin must be UTF-8".into()))?,
                    )
                }
                "--bind" => {
                    overrides.bind =
                        Some(value.to_str().and_then(|s| s.parse().ok()).ok_or_else(|| {
                            Error::Configuration("Bind must be an IP address and port".into())
                        })?)
                }
                "--scan-interval-seconds" => {
                    overrides.scan_interval_seconds = Some(
                        value
                            .to_str()
                            .and_then(|s| s.parse().ok())
                            .ok_or_else(|| Error::Configuration("Invalid scan interval".into()))?,
                    )
                }
                "--username" => {
                    username = Some(
                        value
                            .into_string()
                            .map_err(|_| Error::Configuration("Username must be UTF-8".into()))?,
                    )
                }
                _ => return Err(Error::Configuration("Invalid option".into())),
            }
        }
        let cwd = std::env::current_dir()?;
        let mut file = FileConfig::default();
        if let Some(path) = config_path {
            let path = if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            };
            let mut json = String::new();
            std::fs::File::open(&path)?
                .take(65537)
                .read_to_string(&mut json)?;
            if json.len() > 65536 {
                return Err(Error::Configuration("Config exceeds 64 KiB".into()));
            }
            file = serde_json::from_str(&json)?;
            if let Some(data) = &file.data_dir {
                if !data.is_absolute() {
                    let parent = path
                        .parent()
                        .ok_or_else(|| Error::Configuration("Invalid config path".into()))?;
                    file.data_dir = Some(parent.join(data));
                }
            }
        }
        let data_dir = overrides.data_dir.or(file.data_dir);
        let data_dir =
            match data_dir {
                Some(path) if !path.as_os_str().is_empty() => {
                    if path.is_absolute() {
                        path
                    } else {
                        cwd.join(path)
                    }
                }
                _ if matches!(command, Command::Help | Command::VerifyBackup) => cwd.clone(),
                _ => return Err(Error::Configuration(
                    "Set --data-dir or dataDir in the config; no vault is adopted automatically"
                        .into(),
                )),
            };
        if command == Command::Init && username.is_none() {
            return Err(Error::Configuration("init requires --username".into()));
        }
        if matches!(command, Command::Backup | Command::Export) != destination.is_some()
            || matches!(command, Command::Restore | Command::VerifyBackup) != backup_dir.is_some()
            || (command == Command::Export) != vault_id.is_some()
            || (preserve_device_access && command != Command::Restore)
        {
            return Err(Error::Configuration("backup/export require --destination; restore/verify-backup require --backup-dir; export requires --vault-id; --preserve-device-access is restore-only".into()));
        }
        if (command != Command::Init && username.is_some())
            || (!matches!(command, Command::Init | Command::ResetPassword) && password_stdin)
        {
            return Err(Error::Configuration(
                "Username is only valid with init; passwords with init or reset-password".into(),
            ));
        }
        let interval = overrides
            .scan_interval_seconds
            .or(file.scan_interval_seconds)
            .unwrap_or(5);
        if !(1..=3600).contains(&interval) {
            return Err(Error::Configuration(
                "Scan interval must be 1..3600 seconds".into(),
            ));
        }
        let bind = overrides
            .bind
            .or(file.bind)
            .unwrap_or(SocketAddr::from(([127, 0, 0, 1], 4521)));
        let public_origin = overrides
            .public_origin
            .or(file.public_origin)
            .map(|origin| ApiOrigin::parse(&origin))
            .transpose()?;
        let content_quota_bytes = file
            .content_quota_bytes
            .unwrap_or(crate::operations::DEFAULT_CONTENT_QUOTA_BYTES);
        if !(1..=1024 * 1024 * 1024 * 1024).contains(&content_quota_bytes) {
            return Err(Error::Configuration(
                "contentQuotaBytes must be 1 byte..1 TiB".into(),
            ));
        }
        if public_origin.is_some() && !bind.ip().is_loopback() {
            return Err(Error::Configuration(
                "The HTTP API backend must bind loopback behind an HTTPS reverse proxy".into(),
            ));
        }
        Ok(Self {
            command,
            config: Config {
                data_dir,
                bind,
                public_origin,
                content_quota_bytes,
                scan_interval_seconds: interval,
            },
            username,
            password_stdin,
            destination: destination.map(|path| {
                if path.is_absolute() {
                    path
                } else {
                    cwd.join(path)
                }
            }),
            backup_dir: backup_dir.map(|path| {
                if path.is_absolute() {
                    path
                } else {
                    cwd.join(path)
                }
            }),
            vault_id,
            preserve_device_access,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn content_quota_configuration_rejects_zero_and_excessive_sizes() {
        for value in [0u64, 1024 * 1024 * 1024 * 1024 + 1] {
            let temp = tempfile::tempdir().expect("temporary config");
            let path = temp.path().join("server.json");
            std::fs::write(
                &path,
                format!(r#"{{"dataDir":"data","contentQuotaBytes":{value}}}"#),
            )
            .expect("write config");
            assert!(Options::parse([
                OsString::from("serve"),
                OsString::from("--config"),
                path.into_os_string()
            ])
            .is_err());
        }
    }
    #[test]
    fn api_origins_are_https_canonical_and_have_no_credentials_or_paths() {
        assert_eq!(
            ApiOrigin::parse("https://EXAMPLE.test:443/")
                .expect("origin")
                .as_str(),
            "https://example.test"
        );
        assert_eq!(
            ApiOrigin::parse("https://[0:0:0:0:0:0:0:1]:8443")
                .expect("origin")
                .as_str(),
            "https://[::1]:8443"
        );
        for origin in [
            "http://example.test",
            "https://user:password@example.test",
            "https://example.test/path",
            "https://example.test?token=secret",
            "https://example.test/#fragment",
            "https://example.test:99999",
            "https://example.test:bad",
            "https://[not-ipv6]",
        ] {
            assert!(ApiOrigin::parse(origin).is_err(), "{origin}");
        }
    }
    #[test]
    fn api_configuration_requires_a_loopback_backend_and_accepts_a_selected_domain() {
        let opts = Options::parse(
            [
                "serve",
                "--data-dir",
                "isolated-data",
                "--public-origin",
                "https://selected.example.test",
                "--bind",
                "[::1]:4521",
            ]
            .map(Into::into),
        )
        .expect("loopback config");
        assert_eq!(
            opts.config.public_origin.expect("origin").as_str(),
            "https://selected.example.test"
        );
        assert!(Options::parse(
            [
                "serve",
                "--data-dir",
                "isolated-data",
                "--public-origin",
                "https://selected.example.test",
                "--bind",
                "0.0.0.0:4521"
            ]
            .map(Into::into)
        )
        .is_err());
    }
}
