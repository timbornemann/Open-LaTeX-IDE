use crate::error::{AppError, AppResult};
use percent_encoding::percent_decode_str;
use regex::Regex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::OnceLock,
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const MAX_HTML_FILES: usize = 1024;
const MAX_HTML_DIRECTORIES: usize = 1024;
const MAX_HTML_SCANNED_ENTRIES: usize = 4096;
const MAX_HTML_REFERENCES: usize = 20_000;
const MAX_HTML_BYTES: u64 = 128 * 1024 * 1024;
const MAX_TEXT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PDF_BYTES: u64 = 512 * 1024 * 1024;

fn export_error(detail: impl Into<String>) -> AppError {
    AppError::new("EXPORT_FAILED", detail)
}

fn safe_entry(path: &Path) -> AppResult<fs::Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        return Err(export_error("HTML output contains a symbolic link"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(export_error("HTML output contains a reparse point"));
        }
    }
    Ok(metadata)
}

fn allowed_html_asset(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "html"
            | "htm"
            | "css"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "bmp"
            | "webp"
            | "svg"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
    )
}

pub(crate) fn checked_relative(root: &Path, path: &Path) -> AppResult<String> {
    let canonical = path.canonicalize()?;
    let relative = canonical
        .strip_prefix(root)
        .map_err(|_| export_error("HTML asset escaped the build directory"))?;
    let mut parts = Vec::new();
    for component in relative.components() {
        if let Component::Normal(name) = component {
            let value = name
                .to_str()
                .ok_or_else(|| export_error("HTML asset filename is not UTF-8"))?;
            if value.is_empty() || value.contains(['/', '\\', ':']) {
                return Err(export_error("invalid HTML asset filename"));
            }
            parts.push(value);
        } else {
            return Err(export_error("invalid HTML asset path"));
        }
    }
    if parts.is_empty() {
        return Err(export_error("empty HTML asset path"));
    }
    Ok(parts.join("/"))
}

fn local_reference(base: &str, reference: &str) -> AppResult<Option<String>> {
    let reference = reference.trim();
    if reference.is_empty()
        || reference.starts_with('#')
        || reference.starts_with("data:")
        || reference.starts_with("mailto:")
        || reference.starts_with("http:")
        || reference.starts_with("https:")
        || reference.starts_with("//")
    {
        return Ok(None);
    }
    let without_suffix = reference.split(['?', '#']).next().unwrap_or_default();
    if without_suffix.is_empty() {
        return Ok(None);
    }
    let decoded = percent_decode_str(without_suffix)
        .decode_utf8()
        .map_err(|_| export_error("invalid encoded HTML asset path"))?;
    if decoded.contains(['\\', ':']) || decoded.starts_with('/') {
        return Err(export_error(
            "HTML asset has an absolute or unsupported path",
        ));
    }
    let mut parts = base
        .split('/')
        .take(base.split('/').count().saturating_sub(1))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    for component in Path::new(decoded.as_ref()).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(name) => {
                let name = name
                    .to_str()
                    .ok_or_else(|| export_error("HTML asset filename is not UTF-8"))?;
                parts.push(name.to_owned());
            }
            Component::ParentDir if !parts.is_empty() => {
                parts.pop();
            }
            _ => return Err(export_error("HTML asset escapes the export bundle")),
        }
    }
    if parts.is_empty() {
        return Err(export_error("empty HTML asset reference"));
    }
    Ok(Some(parts.join("/")))
}

fn asset_references(text: &str) -> AppResult<Vec<&str>> {
    static REFERENCES: OnceLock<Regex> = OnceLock::new();
    let parser = REFERENCES.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(src|href|srcset)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^"')]+)|@import\s+["']([^"']+)"#,
        )
        .expect("static HTML reference pattern")
    });
    let mut references = Vec::new();
    for captures in parser.captures_iter(text) {
        if let Some(value) = captures.get(2) {
            if captures
                .get(1)
                .is_some_and(|kind| kind.as_str().eq_ignore_ascii_case("srcset"))
            {
                for candidate in value.as_str().split(',') {
                    if let Some(path) = candidate.split_whitespace().next() {
                        references.push(path);
                        if references.len() > MAX_HTML_REFERENCES {
                            return Err(export_error("HTML export has too many local references"));
                        }
                    }
                }
            } else {
                references.push(value.as_str());
            }
        } else if let Some(value) = captures.get(3).or_else(|| captures.get(4)) {
            references.push(value.as_str().trim());
        }
        if references.len() > MAX_HTML_REFERENCES {
            return Err(export_error("HTML export has too many local references"));
        }
    }
    Ok(references)
}

fn read_text_bounded(path: &Path, limit: u64) -> AppResult<String> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(export_error("HTML or CSS asset exceeds 16 MiB"));
    }
    String::from_utf8(bytes)
        .map_err(|error| export_error(format!("HTML asset must be UTF-8: {error}")))
}

fn html_export_files(source: &Path) -> AppResult<Vec<(PathBuf, String)>> {
    let source = source.canonicalize()?;
    if !matches!(
        source.extension().and_then(|extension| extension.to_str()),
        Some("html" | "htm")
    ) {
        return Err(export_error("HTML artifact has an unexpected extension"));
    }
    let root = source
        .parent()
        .ok_or_else(|| export_error("HTML artifact has no parent directory"))?;
    let mut directories = vec![root.to_path_buf()];
    let mut directory_count = 0;
    let mut scanned_entries = 0;
    let mut files = Vec::new();
    while let Some(directory) = directories.pop() {
        directory_count += 1;
        if directory_count > MAX_HTML_DIRECTORIES {
            return Err(export_error("HTML export has too many directories"));
        }
        for entry in fs::read_dir(&directory)? {
            scanned_entries += 1;
            if scanned_entries > MAX_HTML_SCANNED_ENTRIES {
                return Err(export_error("HTML export has too many generated entries"));
            }
            let entry = entry?;
            let path = entry.path();
            let metadata = safe_entry(&path)?;
            if metadata.is_dir() {
                directories.push(path);
            } else if metadata.is_file() && allowed_html_asset(&path) {
                files.push((path.clone(), checked_relative(root, &path)?));
            }
        }
    }
    let names = files
        .into_iter()
        .map(|(path, relative)| (relative, path))
        .collect::<HashMap<_, _>>();
    let main = checked_relative(root, &source)?;
    if !names.contains_key(&main) {
        return Err(export_error("main HTML file is missing from export"));
    }
    let mut queue = VecDeque::from([main]);
    let mut visited = HashSet::new();
    let mut selected = Vec::new();
    let mut total_bytes = 0u64;
    while let Some(relative) = queue.pop_front() {
        if !visited.insert(relative.clone()) {
            continue;
        }
        let path = names.get(&relative).ok_or_else(|| {
            export_error(format!("HTML export is missing local asset: {relative}"))
        })?;
        let metadata = safe_entry(path)?;
        total_bytes = total_bytes.saturating_add(metadata.len());
        if total_bytes > MAX_HTML_BYTES || selected.len() >= MAX_HTML_FILES {
            return Err(export_error("HTML export exceeds its file or size limit"));
        }
        if matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("html" | "htm" | "css" | "svg")
        ) {
            if metadata.len() > MAX_TEXT_BYTES {
                return Err(export_error("HTML or CSS asset exceeds 16 MiB"));
            }
            let content = read_text_bounded(path, MAX_TEXT_BYTES)?;
            for reference in asset_references(&content)? {
                if let Some(resolved) = local_reference(&relative, reference)? {
                    if queue.len() >= MAX_HTML_REFERENCES {
                        return Err(export_error("HTML export has too many local references"));
                    }
                    queue.push_back(resolved);
                }
            }
        }
        selected.push((path.clone(), relative));
    }
    selected.sort_by(|left, right| left.1.cmp(&right.1));
    Ok(selected)
}

fn persist_new(temp: tempfile::NamedTempFile, destination: &Path) -> AppResult<()> {
    temp.as_file().sync_all()?;
    temp.persist_noclobber(destination).map_err(|error| {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            AppError::new("ALREADY_EXISTS", destination.display().to_string())
        } else {
            error.error.into()
        }
    })?;
    Ok(())
}

fn temp_export(destination: &Path) -> AppResult<tempfile::NamedTempFile> {
    let parent = destination
        .parent()
        .ok_or_else(|| export_error("export destination has no parent"))?;
    if !parent.is_dir() {
        return Err(export_error("export destination directory does not exist"));
    }
    tempfile::Builder::new()
        .prefix(".oli-export-")
        .tempfile_in(parent)
        .map_err(Into::into)
}

fn copy_bounded(source: impl Read, mut destination: impl Write, limit: u64) -> AppResult<u64> {
    let copied = io::copy(&mut source.take(limit + 1), &mut destination)?;
    if copied > limit {
        return Err(export_error(
            "artifact changed or exceeded the export size limit",
        ));
    }
    Ok(copied)
}

pub fn export_pdf(source: &Path, destination: &Path) -> AppResult<()> {
    let metadata = safe_entry(source)?;
    if !metadata.is_file() || metadata.len() > MAX_PDF_BYTES {
        return Err(export_error("PDF artifact is missing or exceeds 512 MiB"));
    }
    let mut temp = temp_export(destination)?;
    copy_bounded(fs::File::open(source)?, temp.as_file_mut(), MAX_PDF_BYTES)?;
    persist_new(temp, destination)
}

pub fn export_html_bundle(source: &Path, destination: &Path) -> AppResult<usize> {
    let files = html_export_files(source)?;
    let mut temp = temp_export(destination)?;
    {
        let mut writer = ZipWriter::new(temp.as_file_mut());
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let mut copied_total = 0u64;
        for (path, relative) in &files {
            writer
                .start_file(relative, options)
                .map_err(|error| export_error(error.to_string()))?;
            let remaining = MAX_HTML_BYTES.saturating_sub(copied_total);
            let copied = copy_bounded(fs::File::open(path)?, &mut writer, remaining)?;
            copied_total += copied;
        }
        writer
            .finish()
            .map_err(|error| export_error(error.to_string()))?;
    }
    persist_new(temp, destination)?;
    Ok(files.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn html_bundle_retains_local_css_formula_and_navigation() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("chapters")).unwrap();
        fs::write(
            root.path().join("main.html"),
            r#"<link href="main.css"><img src="main0x.png"><a href="chapters/next.html#section">Next</a>"#,
        )
        .unwrap();
        fs::write(
            root.path().join("main.css"),
            "body { background:url(main0x.png) }",
        )
        .unwrap();
        fs::write(root.path().join("main0x.png"), b"formula").unwrap();
        fs::write(root.path().join("unrelated.png"), b"not this build").unwrap();
        fs::write(
            root.path().join("chapters/next.html"),
            r#"<a href="../main.html">Back</a>"#,
        )
        .unwrap();
        fs::write(root.path().join("main.log"), "private build log").unwrap();
        let destination = root.path().join("export.zip");
        assert_eq!(
            export_html_bundle(&root.path().join("main.html"), &destination).unwrap(),
            4
        );
        let mut archive = zip::ZipArchive::new(fs::File::open(&destination).unwrap()).unwrap();
        let mut names = Vec::new();
        for index in 0..archive.len() {
            names.push(
                archive
                    .by_index(index)
                    .unwrap()
                    .name()
                    .unwrap()
                    .into_owned(),
            );
        }
        names.sort();
        assert_eq!(
            names,
            ["chapters/next.html", "main.css", "main.html", "main0x.png"]
        );
        let mut image = Vec::new();
        archive
            .by_name("main0x.png")
            .unwrap()
            .read_to_end(&mut image)
            .unwrap();
        assert_eq!(image, b"formula");
        assert!(archive.by_name("main.log").is_err());
        assert!(archive.by_name("unrelated.png").is_err());
    }

    #[test]
    fn html_bundle_rejects_missing_or_escaping_assets_without_writing() {
        let root = tempfile::tempdir().unwrap();
        let destination = root.path().join("export.zip");
        fs::write(root.path().join("main.html"), r#"<img src="missing.png">"#).unwrap();
        assert_eq!(
            export_html_bundle(&root.path().join("main.html"), &destination)
                .unwrap_err()
                .code,
            "EXPORT_FAILED"
        );
        assert!(!destination.exists());
        fs::write(
            root.path().join("main.html"),
            r#"<a href="../outside.html">"#,
        )
        .unwrap();
        assert!(export_html_bundle(&root.path().join("main.html"), &destination).is_err());
        assert!(!destination.exists());
    }

    #[test]
    fn export_refuses_to_replace_a_selected_existing_file() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("main.pdf");
        let destination = root.path().join("existing.pdf");
        fs::write(&source, b"%PDF-1.4").unwrap();
        fs::write(&destination, b"keep this file").unwrap();
        assert_eq!(
            export_pdf(&source, &destination).unwrap_err().code,
            "ALREADY_EXISTS"
        );
        assert_eq!(fs::read(&destination).unwrap(), b"keep this file");
    }

    #[test]
    fn bounded_copy_rejects_growth_without_unbounded_reading() {
        let mut destination = Vec::new();
        assert_eq!(
            copy_bounded(io::Cursor::new(b"sixteen bytes...."), &mut destination, 4)
                .unwrap_err()
                .code,
            "EXPORT_FAILED"
        );
        assert_eq!(destination.len(), 5);
        let root = tempfile::tempdir().unwrap();
        let text = root.path().join("asset.html");
        fs::write(&text, b"six bytes").unwrap();
        assert_eq!(
            read_text_bounded(&text, 4).unwrap_err().code,
            "EXPORT_FAILED"
        );
        assert_eq!(read_text_bounded(&text, 9).unwrap(), "six bytes");
    }

    #[test]
    fn html_export_caps_scanned_entries_and_reference_fanout() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("main.html"), "valid").unwrap();
        for index in 0..MAX_HTML_SCANNED_ENTRIES {
            fs::write(root.path().join(format!("aux-{index}.log")), "").unwrap();
        }
        let destination = root.path().join("export.zip");
        assert_eq!(
            export_html_bundle(&root.path().join("main.html"), &destination)
                .unwrap_err()
                .code,
            "EXPORT_FAILED"
        );
        assert!(!destination.exists());
        let references = "<img src='main.png'>".repeat(MAX_HTML_REFERENCES + 1);
        assert_eq!(
            asset_references(&references).unwrap_err().code,
            "EXPORT_FAILED"
        );
    }

    #[cfg(windows)]
    #[test]
    fn html_bundle_rejects_junction_outside_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("image.png"), b"outside").unwrap();
        fs::write(
            root.path().join("main.html"),
            r#"<img src="linked/image.png">"#,
        )
        .unwrap();
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.path().join("linked"))
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        let destination = root.path().join("export.zip");
        assert!(export_html_bundle(&root.path().join("main.html"), &destination).is_err());
        assert!(!destination.exists());
    }
}
