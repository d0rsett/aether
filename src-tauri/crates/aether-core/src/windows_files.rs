use std::fs::OpenOptions;
use std::io;
use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;

#[link(name = "kernel32")]
extern "system" {
    fn MoveFileExW(source: *const u16, target: *const u16, flags: u32) -> i32;
    fn GetFileInformationByHandleEx(
        handle: *mut std::ffi::c_void,
        class: i32,
        info: *mut std::ffi::c_void,
        size: u32,
    ) -> i32;
}

fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Null in file path",
        ));
    }
    wide.push(0);
    Ok(wide)
}

pub(crate) fn directory_identity(path: &Path) -> io::Result<String> {
    #[repr(C)]
    struct FileIdInfo {
        volume: u64,
        id: [u8; 16],
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(0x02000000 | 0x00200000)
        .open(path)?;
    let mut info = FileIdInfo {
        volume: 0,
        id: [0; 16],
    };
    // FileIdInfo (18) includes the volume and stable 128-bit file identity.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            18,
            (&mut info as *mut FileIdInfo).cast(),
            std::mem::size_of::<FileIdInfo>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(format!(
        "{:016x}-{}",
        info.volume,
        info.id
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ))
}

pub(crate) fn move_file(source: &Path, target: &Path, replace: bool) -> io::Result<()> {
    let source = wide_path(source)?;
    let target = wide_path(target)?;
    // Never allow cross-volume copy/delete. Creation retains exclusive collision checks.
    // SAFETY: The UTF-16 buffers remain valid and null-terminated throughout the call.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), u32::from(replace)) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn is_cloud_tag(tag: u32) -> bool {
    // Only the documented CLOUD .. CLOUD_F family; never name-surrogate tags.
    tag & !0x0000_f000 == 0x9000_001a
}

pub(crate) fn is_cloud_placeholder(path: &Path) -> io::Result<bool> {
    #[repr(C)]
    struct AttributeTag {
        attributes: u32,
        tag: u32,
    }
    // Read attributes of the reparse entry itself, without following or hydrating it.
    let file = OpenOptions::new()
        .access_mode(0x80) // FILE_READ_ATTRIBUTES
        .share_mode(7)
        .custom_flags(0x0020_0000 | 0x0200_0000) // OPEN_REPARSE_POINT | BACKUP_SEMANTICS
        .open(path)?;
    let mut info = AttributeTag {
        attributes: 0,
        tag: 0,
    };
    // SAFETY: The handle is live and the writable buffer matches FILE_ATTRIBUTE_TAG_INFO.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            9, // FileAttributeTagInfo
            (&mut info as *mut AttributeTag).cast(),
            std::mem::size_of::<AttributeTag>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(is_cloud_tag(info.tag))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_tags_never_admit_junctions_symlinks_or_unknown_reparse_tags() {
        for version in 0..16 {
            assert!(is_cloud_tag(0x9000_001a | version << 12));
        }
        for tag in [0xa000_0003, 0xa000_000c, 0x8000_0015, 0x9000_001b, 0] {
            assert!(!is_cloud_tag(tag));
        }
    }
}
