use crate::{
    error::{AppError, AppResult},
    workspace::{atomic_create, invalid_windows_name, open_regular_file, regular_entry},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

const FIGURE_DIRECTORY: &str = "figures";
const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_SCAN_ENTRIES: usize = 20_000;
const MAX_SCAN_BYTES: usize = 128 * 1024 * 1024;
const MAX_IMPORT_NAMES: usize = 10_000;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum FigureImageSource {
    Project { path: String },
    Dropped { name: String, data_base64: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FigureImage {
    pub path: String,
    pub workspace_revision: u64,
    pub imported: bool,
}

#[derive(Clone, Copy)]
enum ImageFormat {
    Png,
    Jpeg,
    Pdf,
}

impl ImageFormat {
    fn from_name(name: &str) -> AppResult<Self> {
        let extension = Path::new(name)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        match extension.as_str() {
            "png" => Ok(Self::Png),
            "jpg" | "jpeg" => Ok(Self::Jpeg),
            "pdf" => Ok(Self::Pdf),
            _ => Err(AppError::new("FIGURE_IMAGE_UNSUPPORTED", name)),
        }
    }

    fn validate(self, name: &str, header: &[u8]) -> AppResult<()> {
        let signature = match self {
            Self::Png => b"\x89PNG\r\n\x1a\n".as_slice(),
            Self::Jpeg => b"\xff\xd8\xff",
            Self::Pdf => b"%PDF-",
        };
        if !header.starts_with(signature) {
            return Err(AppError::new("FIGURE_IMAGE_UNSUPPORTED", name));
        }
        Ok(())
    }
}

pub(crate) fn prepare(root: &Path, source: FigureImageSource) -> AppResult<(String, bool)> {
    check_root(root)?;
    match source {
        FigureImageSource::Project { path } => {
            let file = checked_entry(root, &path, false)?;
            validate_latex_path(&path)?;
            let format = ImageFormat::from_name(&path)?;
            let (mut file, metadata) = open_regular_file(&file)?;
            let mut header = [0; 8];
            let header_len = metadata.len().min(header.len() as u64) as usize;
            file.read_exact(&mut header[..header_len])?;
            format.validate(&path, &header[..header_len])?;
            Ok((path, false))
        }
        FigureImageSource::Dropped { name, data_base64 } => {
            if name.is_empty()
                || name.len() > 1024
                || name.contains(['/', '\\', ':'])
                || name.chars().any(char::is_control)
            {
                return Err(AppError::new("FIGURE_IMAGE_INVALID", "invalid name"));
            }
            let format = ImageFormat::from_name(&name)?;
            if data_base64.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
                return Err(image_too_large());
            }
            let bytes = STANDARD
                .decode(data_base64)
                .map_err(|_| AppError::new("FIGURE_IMAGE_INVALID", "invalid file data"))?;
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(image_too_large());
            }
            format.validate(&name, &bytes)?;

            let (stem, extension) = import_name(&name);
            if let Some(path) = find_existing(root, &name, &stem, &extension, &bytes) {
                validate_latex_path(&path)?;
                return Ok((path, false));
            }
            import(root, &stem, &extension, &bytes).map(|path| (path, true))
        }
    }
}

fn image_too_large() -> AppError {
    AppError::new("FILE_TOO_LARGE", "figure exceeds 32 MiB")
}

fn check_root(root: &Path) -> AppResult<()> {
    let metadata = root.symlink_metadata()?;
    if !metadata.is_dir() || !regular_entry(&metadata) {
        return Err(AppError::new(
            "PATH_OUTSIDE_WORKSPACE",
            root.display().to_string(),
        ));
    }
    Ok(())
}

fn checked_entry(root: &Path, relative: &str, directory: bool) -> AppResult<PathBuf> {
    let invalid_path = || AppError::new("PATH_OUTSIDE_WORKSPACE", relative);
    let names = relative.split('/');
    if relative.contains(['\\', '\0'])
        || names
            .clone()
            .any(|name| name.is_empty() || matches!(name, "." | "..") || invalid_windows_name(name))
    {
        return Err(invalid_path());
    }
    let mut path = root.to_path_buf();
    let mut components = names.peekable();
    while let Some(name) = components.next() {
        path.push(name);
        let metadata = path.symlink_metadata().map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                AppError::new("NOT_FOUND", relative)
            } else {
                error.into()
            }
        })?;
        let expect_directory = directory || components.peek().is_some();
        if !regular_entry(&metadata) || metadata.is_dir() != expect_directory {
            return Err(invalid_path());
        }
    }
    let canonical = path.canonicalize()?;
    if !canonical.starts_with(root) {
        return Err(invalid_path());
    }
    Ok(canonical)
}

fn validate_latex_path(path: &str) -> AppResult<()> {
    if path.contains(['{', '}', '%', '#', '$', '^', '~', '&']) {
        return Err(AppError::new("FIGURE_IMAGE_NAME_UNSUPPORTED", path));
    }
    Ok(())
}

fn import_name(name: &str) -> (String, String) {
    let (stem, extension) = name.rsplit_once('.').unwrap();
    let mut safe_stem = String::new();
    for character in stem.chars().map(|character| {
        if character.is_alphanumeric() || matches!(character, '.' | '-' | '_' | ' ') {
            character
        } else {
            '_'
        }
    }) {
        if safe_stem.len() + character.len_utf8() > 120 {
            break;
        }
        safe_stem.push(character);
    }
    let safe_stem = safe_stem.trim_matches(['.', ' ']);
    let safe_stem = if safe_stem.is_empty() || invalid_windows_name(safe_stem) {
        "figure"
    } else {
        safe_stem
    };
    (safe_stem.to_owned(), extension.to_ascii_lowercase())
}

fn find_existing(
    root: &Path,
    name: &str,
    stem: &str,
    extension: &str,
    bytes: &[u8],
) -> Option<String> {
    let mut directories = vec![PathBuf::new()];
    let mut remaining_entries = MAX_SCAN_ENTRIES;
    let mut remaining_bytes = MAX_SCAN_BYTES;
    let mut unsafe_match = None;
    while let Some(directory) = directories.pop() {
        let path = if directory.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            let Some(relative) = relative_name(&directory) else {
                continue;
            };
            let Ok(path) = checked_entry(root, &relative, true) else {
                continue;
            };
            path
        };
        let Ok(entries) = fs::read_dir(path) else {
            continue;
        };
        let figure_directory = directory
            .to_str()
            .is_some_and(|path| same_file_name(path, FIGURE_DIRECTORY));
        for entry in entries {
            if remaining_entries == 0 || remaining_bytes < bytes.len() {
                return unsafe_match;
            }
            remaining_entries -= 1;
            let Ok(entry) = entry else { continue };
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            if file_name.eq_ignore_ascii_case(".git")
                || file_name.eq_ignore_ascii_case(".open-latex-ide")
                || file_name.starts_with(".oli-tmp-")
            {
                continue;
            }
            let Ok(metadata) = entry.path().symlink_metadata() else {
                continue;
            };
            if !regular_entry(&metadata) {
                continue;
            }
            let child = directory.join(file_name);
            if metadata.is_dir() {
                directories.push(child);
                continue;
            }
            let previous_import =
                figure_directory && matches_import_name(file_name, stem, extension);
            if !(same_file_name(file_name, name) || previous_import)
                || metadata.len() != bytes.len() as u64
            {
                continue;
            }
            let Some(relative) = relative_name(&child) else {
                continue;
            };
            let Ok(path) = checked_entry(root, &relative, false) else {
                continue;
            };
            remaining_bytes -= bytes.len();
            if identical_file(&path, bytes).unwrap_or(false) {
                if validate_latex_path(&relative).is_ok() {
                    return Some(relative);
                }
                unsafe_match = Some(relative);
            }
        }
    }
    unsafe_match
}

fn relative_name(path: &Path) -> Option<String> {
    let name = path.to_str()?;
    #[cfg(windows)]
    return Some(name.replace('\\', "/"));
    #[cfg(not(windows))]
    return Some(name.to_owned());
}

fn same_file_name(left: &str, right: &str) -> bool {
    left == right || cfg!(windows) && left.to_lowercase() == right.to_lowercase()
}

fn matches_import_name(candidate: &str, stem: &str, extension: &str) -> bool {
    let Some((candidate_stem, candidate_extension)) = candidate.rsplit_once('.') else {
        return false;
    };
    candidate_extension.eq_ignore_ascii_case(extension)
        && (same_file_name(candidate_stem, stem)
            || candidate_stem
                .rsplit_once('-')
                .is_some_and(|(prefix, suffix)| {
                    same_file_name(prefix, stem)
                        && suffix
                            .parse::<usize>()
                            .is_ok_and(|number| (2..=MAX_IMPORT_NAMES).contains(&number))
                }))
}

fn identical_file(path: &Path, bytes: &[u8]) -> AppResult<bool> {
    let (mut file, metadata) = open_regular_file(path)?;
    if metadata.len() != bytes.len() as u64 {
        return Ok(false);
    }
    let mut chunk = [0; 8192];
    for expected in bytes.chunks(chunk.len()) {
        let chunk = &mut chunk[..expected.len()];
        file.read_exact(chunk)?;
        if chunk != expected {
            return Ok(false);
        }
    }
    Ok(file.read(&mut chunk[..1])? == 0)
}

fn import(root: &Path, stem: &str, extension: &str, bytes: &[u8]) -> AppResult<String> {
    check_root(root)?;
    let directory = root.join(FIGURE_DIRECTORY);
    let created_directory = match fs::create_dir(&directory) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
        Err(error) => return Err(error.into()),
    };
    let result = checked_entry(root, FIGURE_DIRECTORY, true).and_then(|directory| {
        let name = directory
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| AppError::new("FIGURE_IMAGE_NAME_UNSUPPORTED", FIGURE_DIRECTORY))?;
        publish(&directory, stem, extension, bytes).map(|file_name| format!("{name}/{file_name}"))
    });
    if result.is_err() && created_directory {
        let _ = fs::remove_dir(directory);
    }
    result
}

fn publish(directory: &Path, stem: &str, extension: &str, bytes: &[u8]) -> AppResult<String> {
    for number in 1..=MAX_IMPORT_NAMES {
        let name = if number == 1 {
            format!("{stem}.{extension}")
        } else {
            format!("{stem}-{number}.{extension}")
        };
        let target = directory.join(&name);
        match target.symlink_metadata() {
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        match atomic_create(&target, bytes) {
            Ok(()) => return Ok(name),
            Err(error) if error.code == "ALREADY_EXISTS" => continue,
            Err(error) => return Err(error),
        }
    }
    Err(AppError::new(
        "ALREADY_EXISTS",
        format!("{stem}.{extension}"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Workspaces;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nimage data";

    fn project(path: &str) -> FigureImageSource {
        FigureImageSource::Project { path: path.into() }
    }

    fn dropped(name: &str, bytes: &[u8]) -> FigureImageSource {
        FigureImageSource::Dropped {
            name: name.into(),
            data_base64: STANDARD.encode(bytes),
        }
    }

    #[test]
    fn project_and_native_drops_reuse_saved_assets_without_revision_change() {
        let project_folder = tempfile::tempdir().unwrap();
        let directory = project_folder.path().join("assets/subfolder");
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("Fläche oben.PNG"), PNG).unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();

        for source in [
            project("assets/subfolder/Fläche oben.PNG"),
            dropped("Fläche oben.PNG", PNG),
        ] {
            let result = ws.prepare_figure_image(source).unwrap();
            assert_eq!(result.path, "assets/subfolder/Fläche oben.PNG");
            assert!(!result.imported);
            assert_eq!(result.workspace_revision, 0);
        }
        assert!(!ws.root.join(FIGURE_DIRECTORY).exists());
    }

    #[test]
    fn external_drops_sanitize_names_and_preserve_collisions() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        fs::create_dir(ws.root.join(FIGURE_DIRECTORY)).unwrap();
        let existing = ws.root.join("figures/Diagramm_ 1.png");
        fs::write(&existing, b"\x89PNG\r\n\x1a\nother data").unwrap();

        let result = ws
            .prepare_figure_image(dropped("Diagramm% 1.PNG", PNG))
            .unwrap();
        assert_eq!(result.path, "figures/Diagramm_ 1-2.png");
        assert!(result.imported);
        assert_eq!(result.workspace_revision, 1);
        assert_eq!(fs::read(ws.root.join(&result.path)).unwrap(), PNG);
        assert_eq!(fs::read(&existing).unwrap(), b"\x89PNG\r\n\x1a\nother data");

        let reused = ws
            .prepare_figure_image(dropped("Diagramm% 1.PNG", PNG))
            .unwrap();
        assert_eq!(reused.path, result.path);
        assert!(!reused.imported);
        assert_eq!(reused.workspace_revision, 1);
        assert_eq!(
            fs::read_dir(ws.root.join(FIGURE_DIRECTORY))
                .unwrap()
                .count(),
            2
        );
    }

    #[test]
    fn concurrent_drops_of_the_same_image_publish_once() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();

        let results = std::thread::scope(|scope| {
            let first = scope.spawn(|| ws.prepare_figure_image(dropped("plot.png", PNG)).unwrap());
            let second = scope.spawn(|| ws.prepare_figure_image(dropped("plot.png", PNG)).unwrap());
            [first.join().unwrap(), second.join().unwrap()]
        });
        assert!(results
            .iter()
            .all(|result| result.path == "figures/plot.png"));
        assert_eq!(results.iter().filter(|result| result.imported).count(), 1);
        assert_eq!(ws.revision(), 1);
    }

    #[test]
    fn retired_workspaces_cannot_import_dropped_images() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();

        ws.retire();
        let error = ws
            .prepare_figure_image(dropped("chart.png", PNG))
            .unwrap_err();
        assert_eq!(error.code, "WORKSPACE_NOT_OPEN");
        assert!(!ws.root.join(FIGURE_DIRECTORY).exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_drops_reuse_case_insensitive_names_and_return_actual_spelling() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        fs::create_dir(ws.root.join("Figures")).unwrap();
        let initial = ws.prepare_figure_image(dropped("Plot%.PNG", PNG)).unwrap();
        let next = ws.prepare_figure_image(dropped("plot%.PNG", PNG)).unwrap();
        assert_eq!(initial.path, "Figures/Plot_.png");
        assert_eq!(next.path, initial.path);
        assert!(!next.imported);
    }

    #[test]
    fn validates_signature_extension_size_and_workspace_paths() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        for (name, bytes) in [
            ("chart.png", b"%PDF-1.6".as_slice()),
            ("chart.svg", PNG),
            ("chart.jpeg", b"\xff\xd8"),
        ] {
            let error = ws.prepare_figure_image(dropped(name, bytes)).unwrap_err();
            assert_eq!(error.code, "FIGURE_IMAGE_UNSUPPORTED");
        }

        let source = serde_json::from_value(serde_json::json!({
            "kind": "dropped",
            "name": "photo.jpeg",
            "dataBase64": "!!!"
        }))
        .unwrap();
        assert_eq!(
            ws.prepare_figure_image(source).unwrap_err().code,
            "FIGURE_IMAGE_INVALID"
        );
        let error = ws
            .prepare_figure_image(dropped("../chart.png", PNG))
            .unwrap_err();
        assert_eq!(error.code, "FIGURE_IMAGE_INVALID");
        for path in [
            "../chart.png",
            "/chart.png",
            "C:/chart.png",
            "a/../chart.png",
            "a\\chart.png",
        ] {
            let error = ws.prepare_figure_image(project(path)).unwrap_err();
            assert_eq!(error.code, "PATH_OUTSIDE_WORKSPACE", "{path}");
        }

        fs::write(ws.root.join("chart%.png"), PNG).unwrap();
        for source in [project("chart%.png"), dropped("chart%.png", PNG)] {
            let error = ws.prepare_figure_image(source).unwrap_err();
            assert_eq!(error.code, "FIGURE_IMAGE_NAME_UNSUPPORTED");
        }
        let error = ws
            .prepare_figure_image(FigureImageSource::Dropped {
                name: "large.png".into(),
                data_base64: "a".repeat(MAX_IMAGE_BYTES.div_ceil(3) * 4 + 1),
            })
            .unwrap_err();
        assert_eq!(error.code, "FILE_TOO_LARGE");
        assert!(!ws.root.join(FIGURE_DIRECTORY).exists());
    }

    #[test]
    fn existing_assets_only_require_a_header_read() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        let path = ws.root.join("large.png");
        fs::write(&path, PNG).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES as u64 + 1)
            .unwrap();
        let result = ws.prepare_figure_image(project("large.png")).unwrap();
        assert_eq!(result.path, "large.png");
        assert!(!result.imported);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn does_not_follow_links_in_sources_or_the_import_directory() {
        let project_folder = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        fs::write(outside.path().join("chart.png"), PNG).unwrap();
        for directory in ["assets", FIGURE_DIRECTORY] {
            let link = project_folder.path().join(directory);
            #[cfg(unix)]
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();
            #[cfg(windows)]
            assert!(std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(outside.path())
                .output()
                .unwrap()
                .status
                .success());
        }

        let error = ws
            .prepare_figure_image(project("assets/chart.png"))
            .unwrap_err();
        assert_eq!(error.code, "PATH_OUTSIDE_WORKSPACE");
        let error = ws
            .prepare_figure_image(dropped("chart.png", PNG))
            .unwrap_err();
        assert_eq!(error.code, "PATH_OUTSIDE_WORKSPACE");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
        assert_eq!(ws.revision(), 0);
    }

    #[test]
    fn accepts_pdf_and_jpeg_and_sanitizes_reserved_names() {
        let project_folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(project_folder.path()).unwrap();
        let pdf = ws
            .prepare_figure_image(dropped("AUX.pdf", b"%PDF-1.7"))
            .unwrap();
        let jpeg = ws
            .prepare_figure_image(dropped("photo.JPEG", b"\xff\xd8\xffimage data"))
            .unwrap();
        assert_eq!(pdf.path, "figures/figure.pdf");
        assert_eq!(jpeg.path, "figures/photo.jpeg");
        assert!(pdf.imported && jpeg.imported);
    }
}
