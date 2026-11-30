use crate::{Error, Result};
use serde::Deserialize;
use std::{ffi::OsString, io::Read, net::SocketAddr, path::PathBuf};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileConfig {
    data_dir: Option<PathBuf>,
    bind: Option<SocketAddr>,
    scan_interval_seconds: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub data_dir: PathBuf,
    pub bind: SocketAddr,
    pub scan_interval_seconds: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Init,
    Serve,
    Check,
    Recover,
    Help,
}
pub struct Options {
    pub command: Command,
    pub config: Config,
    pub username: Option<String>,
    pub password_stdin: bool,
}

pub const USAGE: &str = "aether-server <init|serve|check|recover> [--config FILE] --data-dir DIR\n  [--bind IP:PORT] [--scan-interval-seconds N]\n  init: --username NAME [--password-stdin]\n\nData directory may also be set in the JSON config. Relative config paths resolve\nfrom the config file; command-line paths resolve from the working directory.\nDefault bind: 127.0.0.1:4521. serve exposes health/readiness only at this stage.\nPasswords are read from a hidden terminal prompt or explicitly from stdin, never argv.";

impl Options {
    pub fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Self> {
        let mut args = args.into_iter();
        let first = args.next().unwrap_or_else(|| OsString::from("help"));
        let command = match first.to_str() {
            Some("init") => Command::Init,
            Some("serve") => Command::Serve,
            Some("check") => Command::Check,
            Some("recover") => Command::Recover,
            Some("help" | "--help" | "-h") => Command::Help,
            _ => return Err(Error::Configuration("Unknown command; use --help".into())),
        };
        let mut config_path = None;
        let mut overrides = FileConfig::default();
        let mut username = None;
        let mut password_stdin = false;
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
            if !matches!(
                flag,
                "--config" | "--data-dir" | "--bind" | "--scan-interval-seconds" | "--username"
            ) {
                return Err(Error::Configuration("Unknown option; use --help".into()));
            }
            let value = args
                .next()
                .ok_or_else(|| Error::Configuration("Missing option value".into()))?;
            match flag {
                "--config" => config_path = Some(PathBuf::from(value)),
                "--data-dir" => overrides.data_dir = Some(PathBuf::from(value)),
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
                _ if command == Command::Help => cwd,
                _ => return Err(Error::Configuration(
                    "Set --data-dir or dataDir in the config; no vault is adopted automatically"
                        .into(),
                )),
            };
        if command == Command::Init && username.is_none() {
            return Err(Error::Configuration("init requires --username".into()));
        }
        if command != Command::Init && (username.is_some() || password_stdin) {
            return Err(Error::Configuration(
                "Owner/password options are only valid with init".into(),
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
        Ok(Self {
            command,
            config: Config {
                data_dir,
                bind: overrides
                    .bind
                    .or(file.bind)
                    .unwrap_or(SocketAddr::from(([127, 0, 0, 1], 4521))),
                scan_interval_seconds: interval,
            },
            username,
            password_stdin,
        })
    }
}
