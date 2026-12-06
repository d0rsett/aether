use crate::{vault::Vault, Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::Read;

pub fn matches(v: &Vault, target: &str) -> Result<Vec<String>> {
    v.resolve(target, false)?;
    let mut found = Vec::new();
    for entry in walkdir::WalkDir::new(v.root())
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || (!entry.file_name().to_string_lossy().starts_with('.')
                    && !std::fs::symlink_metadata(entry.path())
                        .is_ok_and(|metadata| crate::vault::is_link(entry.path(), &metadata)))
        })
    {
        let entry = entry.map_err(|error| Error::Io(error.to_string()))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry
            .path()
            .strip_prefix(v.root())
            .map_err(|error| Error::InvalidPath(error.to_string()))?
            .to_string_lossy()
            .replace('\\', "/");
        if path.eq_ignore_ascii_case(target)
            || path
                .to_lowercase()
                .ends_with(&format!("/{}", target.to_lowercase()))
        {
            found.push(path);
        }
    }
    found.sort();
    Ok(found)
}

fn direct_targets(source: &str, target: &str) -> Result<(Vec<String>, Option<String>)> {
    let raw = target.split('#').next().unwrap_or(target);
    let root = crate::navigation::decode(raw);
    if let Some(path) = root.strip_prefix('/') {
        if path.starts_with('/') {
            return Err(Error::InvalidPath("Недопустимый путь вложения.".into()));
        }
        return Ok((vec![path.to_owned()], None));
    }
    let local = relative_target(source, raw)?;
    if root.starts_with("../") || root.starts_with("./") {
        return Ok((vec![local], None));
    }
    Ok((vec![local, root.clone()], Some(root)))
}
fn missing_attachment() -> Error {
    Error::Io("Вложение не найдено.".into())
}
fn ambiguous_attachment() -> Error {
    Error::InvalidPath("Несколько вложений с таким именем. Укажите путь к файлу.".into())
}

/// Resolve against authoritative catalog paths, including files not downloaded yet.
pub fn resolve_known(source: &str, target: &str, paths: &[&str]) -> Result<String> {
    let (direct, fallback) = direct_targets(source, target)?;
    for candidate in direct {
        let found: Vec<_> = paths
            .iter()
            .filter(|path| path.to_lowercase() == candidate.to_lowercase())
            .collect();
        match found.as_slice() {
            [path] => return Ok((***path).to_owned()),
            [] => {}
            _ => return Err(ambiguous_attachment()),
        }
    }
    if let Some(root) = fallback {
        let suffix = format!("/{}", root.to_lowercase());
        let found: Vec<_> = paths
            .iter()
            .filter(|path| path.to_lowercase().ends_with(&suffix))
            .collect();
        match found.as_slice() {
            [path] => return Ok((***path).to_owned()),
            [] => {}
            _ => return Err(ambiguous_attachment()),
        }
    }
    Err(missing_attachment())
}
pub fn resolve(v: &Vault, source: &str, target: &str, _wiki: bool) -> Result<String> {
    v.note_path(source)?;
    let (direct, fallback) = direct_targets(source, target)?;
    for path in direct {
        if v.resolve(&path, false)?.is_file() {
            return Ok(path);
        }
    }
    if let Some(root) = fallback {
        let found = matches(v, &root)?;
        match found.as_slice() {
            [path] => return Ok(path.clone()),
            [] => {}
            _ => return Err(ambiguous_attachment()),
        }
    }
    Err(missing_attachment())
}

pub fn image_mime(bytes: &[u8]) -> Result<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok("image/png");
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Ok("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok("image/gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Ok("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Ok("image/bmp");
    }
    // SVG is loaded only as an image, never as HTML. Restrict it to self-contained,
    // passive markup; scriptable SVG and references remain unsupported.
    if let Ok(text) = std::str::from_utf8(bytes) {
        let lower = text.to_ascii_lowercase();
        if lower.contains("<svg")
            && ![
                "<!doctype",
                "<!entity",
                "<script",
                "<foreignobject",
                "href",
                "url(",
                "@import",
                "<?xml-stylesheet",
                " on",
                "\ton",
                "\non",
                "\ron",
            ]
            .iter()
            .any(|pattern| lower.contains(pattern))
        {
            return Ok("image/svg+xml");
        }
    }
    Err(Error::Io(
        "Поддерживаются PNG, JPEG, GIF, WebP, BMP и SVG без активного содержимого.".into(),
    ))
}

pub fn relative_target(source: &str, target: &str) -> Result<String> {
    let target = crate::navigation::decode(target);
    if target.contains(['\\', ':']) || target.starts_with('/') {
        return Err(Error::InvalidPath(
            "Ожидается путь к файлу внутри хранилища.".into(),
        ));
    }
    let mut parts: Vec<&str> = source
        .rsplit_once('/')
        .map_or("", |(parent, _)| parent)
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop().ok_or_else(|| {
                    Error::InvalidPath("Путь выходит за пределы хранилища.".into())
                })?;
            }
            value => parts.push(value),
        }
    }
    Ok(parts.join("/"))
}
pub fn image(v: &Vault, source: &str, target: &str, wiki: bool) -> Result<String> {
    let path = v.resolve(&resolve(v, source, target, wiki)?, false)?;
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > 8 * 1024 * 1024 {
        return Err(Error::Io("Изображение превышает 8 МБ.".into()));
    }
    let mut bytes = Vec::new();
    file.take(8 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(Error::Io("Изображение превышает 8 МБ.".into()));
    }
    let mime = image_mime(&bytes)?;
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[derive(serde::Serialize)]
pub struct Media {
    pub mime: String,
    pub data: String,
}

/// Local passive media only. Extension and signature must agree; bounded reads
/// keep IPC payloads finite even when a file grows after metadata inspection.
pub fn media(v: &Vault, source: &str, target: &str, wiki: bool) -> Result<Media> {
    const LIMIT: u64 = 64 * 1024 * 1024;
    let name = resolve(v, source, target, wiki)?;
    let path = v.resolve(&name, false)?;
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > LIMIT {
        return Err(Error::Io(
            "Для встроенного просмотра доступны файлы до 64 МБ.".into(),
        ));
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(Error::Io(
            "Для встроенного просмотра доступны файлы до 64 МБ.".into(),
        ));
    }
    let mime = media_mime(&name, &bytes)?;
    Ok(Media {
        mime: mime.into(),
        data: STANDARD.encode(bytes),
    })
}
/// Validate extension and passive media signatures without reading files.
pub fn media_mime(name: &str, bytes: &[u8]) -> Result<&'static str> {
    let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let iso = bytes.get(4..8) == Some(b"ftyp");
    let ogg = bytes.starts_with(b"OggS");
    let ebml = bytes.starts_with(b"\x1a\x45\xdf\xa3");
    Ok(match extension.as_str() {
        "pdf" if bytes.starts_with(b"%PDF-") => "application/pdf",
        "mp3"
            if bytes.starts_with(b"ID3")
                || (bytes.len() > 1 && bytes[0] == 0xff && bytes[1] & 0xe0 == 0xe0) =>
        {
            "audio/mpeg"
        }
        "wav" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") => "audio/wav",
        "ogg" if ogg => "audio/ogg",
        "flac" if bytes.starts_with(b"fLaC") => "audio/flac",
        "m4a" if iso => "audio/mp4",
        "mp4" | "3gp" if iso => "video/mp4",
        "mov" if iso => "video/quicktime",
        "webm" if ebml => "video/webm",
        "mkv" if ebml => "video/x-matroska",
        "ogv" if ogg => "video/ogg",
        _ => {
            return Err(Error::Io(
                "Формат файла не подходит для встроенного просмотра.".into(),
            ))
        }
    })
}

/// Shared server/desktop preview policy; images retain their smaller read limit.
pub fn passive_mime(name: &str, bytes: &[u8]) -> Result<&'static str> {
    let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let expected = match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    };
    if let Some(expected) = expected {
        if bytes.len() > 8 * 1024 * 1024 || image_mime(bytes)? != expected {
            return Err(Error::Io(
                "Формат или размер изображения не подходит для просмотра.".into(),
            ));
        }
        return Ok(expected);
    }
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(Error::Io("Файл превышает ограничение просмотра.".into()));
    }
    media_mime(name, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_resolution_uses_the_same_scoped_relative_root_and_short_targets() {
        let paths = [
            "Assets/Картинка.png",
            "Other/duplicate.png",
            "Assets/duplicate.png",
        ];
        assert_eq!(
            resolve_known("Notes/A.md", "../Assets/Картинка.png#caption", &paths).unwrap(),
            "Assets/Картинка.png"
        );
        assert_eq!(
            resolve_known("Notes/A.md", "/Assets/Картинка.png", &paths).unwrap(),
            "Assets/Картинка.png"
        );
        assert_eq!(
            resolve_known("Notes/A.md", "КАРТИНКА.png", &paths).unwrap(),
            "Assets/Картинка.png"
        );
        assert!(resolve_known("Notes/A.md", "duplicate.png", &paths).is_err());
        assert!(resolve_known("A.md", "../outside.png", &paths).is_err());
        assert!(resolve_known("A.md", "https://outside.test/a.png", &paths).is_err());
    }
    #[test]
    fn passive_delivery_requires_matching_extensions_and_rejects_active_markup() {
        let png = b"\x89PNG\r\n\x1a\nbytes";
        assert_eq!(passive_mime("sample.PNG", png).expect("PNG"), "image/png");
        assert!(passive_mime("fake.jpg", png).is_err());
        assert!(passive_mime("page.html", b"<html>page</html>").is_err());
        assert!(passive_mime("active.svg", b"<svg onload='evil()'/>").is_err());
        assert!(passive_mime(
            "active.svg",
            b"<svg><image href='https://outside.test'/></svg>"
        )
        .is_err());
        assert_eq!(
            passive_mime("passive.svg", b"<svg><path d='M0 0'/></svg>").expect("passive SVG"),
            "image/svg+xml"
        );
        assert!(passive_mime("fake.pdf", b"<script>evil()</script>").is_err());
    }
    #[test]
    fn media_checks_signatures_scope_and_size_without_writing_sources() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let v = Vault::open(temp.path())?;
        v.create_directory("Notes")?;
        for (name, bytes, mime) in [
            ("sample.pdf", b"%PDF-1.4\n".as_slice(), "application/pdf"),
            ("sample.wav", b"RIFF0000WAVEdata".as_slice(), "audio/wav"),
            ("sample.mp4", b"0000ftypisom".as_slice(), "video/mp4"),
        ] {
            std::fs::write(temp.path().join(name), bytes)?;
            let result = media(&v, "Notes/Main.md", &format!("../{name}#page=2"), false)?;
            assert_eq!(result.mime, mime);
            assert_eq!(
                STANDARD
                    .decode(result.data)
                    .map_err(|e| Error::Io(e.to_string()))?,
                bytes
            );
            assert_eq!(std::fs::read(temp.path().join(name))?, bytes);
        }
        std::fs::write(temp.path().join("fake.pdf"), b"<script>evil()</script>")?;
        assert!(media(&v, "Notes/Main.md", "../fake.pdf", false).is_err());
        assert!(media(&v, "Notes/Main.md", "../../outside.pdf", false).is_err());
        assert!(media(&v, "Notes/Main.md", "https://example.com/sample.pdf", false).is_err());
        let large = std::fs::File::create(temp.path().join("large.pdf"))?;
        large.set_len(64 * 1024 * 1024 + 1)?;
        assert!(media(&v, "Notes/Main.md", "../large.pdf", false).is_err());
        Ok(())
    }
    #[test]
    fn scoped_attachments_reject_escapes_active_formats_and_urls() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let v = Vault::open(temp.path())?;
        v.create_directory("Notes")?;
        std::fs::write(temp.path().join("pic.png"), b"\x89PNG\r\n\x1a\nbytes")?;
        assert!(
            image(&v, "Notes/Note.md", "../pic.png", false)?.starts_with("data:image/png;base64,")
        );
        assert!(image(&v, "Notes/Note.md", "pic.png", true).is_ok());
        assert!(image(&v, "Notes/Note.md", "../pic.png", true).is_ok());
        for target in [
            "../../secret.png",
            "https://example.com/x.png",
            ".aether/key",
            "C:/secret.png",
        ] {
            assert!(image(&v, "Note.md", target, false).is_err());
        }
        std::fs::write(temp.path().join("active.svg"), b"<svg onload='alert(1)'/>")?;
        assert!(image(&v, "Note.md", "active.svg", false).is_err());
        Ok(())
    }
}
