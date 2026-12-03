//! Abrupt termination at durable boundaries, compiled only into isolated test builds.
use crate::Result;
use std::{fs, io::Write, path::PathBuf};

pub(crate) fn reach(stage: &str) -> Result<()> {
    let Some(directory) = std::env::var_os("AETHER_SYNC_CHECKPOINT_DIR") else {
        return Ok(());
    };
    let directory = PathBuf::from(directory);
    let arm = directory.join("arm");
    let selected = match fs::read_to_string(&arm) {
        Ok(selected) => selected,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if selected.trim() != stage {
        return Ok(());
    }
    fs::remove_file(arm)?;
    let mut marker = fs::File::create(directory.join("reached"))?;
    marker.write_all(stage.as_bytes())?;
    marker.sync_all()?;
    // Skip application shutdown callbacks and Rust destructors, without a Windows
    // crash-report dialog. The test owns this process and checks the exit code.
    std::process::exit(86);
}
