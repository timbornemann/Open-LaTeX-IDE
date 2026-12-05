use crate::{
    config,
    error::{AppError, AppResult},
    workspace::{atomic_write, read_bounded, regular_entry, Workspace},
};
use latex_services::{Artifact, BuildTarget};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_PDF_BYTES: u64 = 512 * 1024 * 1024;
const MAX_BUILD_DIRS: usize = 20_000;
const MAX_LEGACY_CHECKS: usize = 128;
const BOOKKEEPING_LIMIT: usize = 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct RecordedPdf {
    file: String,
    identity: String,
}

fn marker_path(pdf_dir: &Path, main: &str) -> PathBuf {
    pdf_dir.join(format!(".last-good-{}.json", blake3::hash(main.as_bytes())))
}

fn regular_path(ws: &Workspace, path: &Path) -> Option<PathBuf> {
    let relative = path.strip_prefix(&ws.root).ok()?;
    let mut current = ws.root.clone();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        current.push(name);
        if !regular_entry(&current.symlink_metadata().ok()?) {
            return None;
        }
    }
    let actual = current.canonicalize().ok()?;
    actual.starts_with(&ws.root).then_some(actual)
}

fn build_stamp(name: &str) -> Option<u128> {
    let mut fields = name.strip_prefix("build-")?.split('-');
    let _: u32 = fields.next()?.parse().ok()?;
    let stamp = fields.next()?.parse().ok()?;
    let _: u64 = fields.next()?.parse().ok()?;
    fields.next().is_none().then_some(stamp)
}

fn disk_pdf(ws: &Workspace, path: &Path) -> Option<(Artifact, SystemTime)> {
    if !path.extension()?.eq_ignore_ascii_case("pdf") {
        return None;
    }
    let path = regular_path(ws, path)?;
    let mut file = fs::File::open(&path).ok()?;
    let metadata = file.metadata().ok()?;
    let len = metadata.len();
    if !metadata.is_file() || !(10..=MAX_PDF_BYTES).contains(&len) {
        return None;
    }
    let mut header = [0; 512];
    let header = &mut header[..len.min(512) as usize];
    file.read_exact(header).ok()?;
    if !header.starts_with(b"%PDF-") {
        return None;
    }
    let mut tail = [0; 4096];
    let tail = &mut tail[..len.min(4096) as usize];
    file.seek(SeekFrom::End(-(tail.len() as i64))).ok()?;
    file.read_exact(tail).ok()?;
    if !tail.trim_ascii_end().ends_with(b"%%EOF") {
        return None;
    }

    let modified = metadata.modified().ok()?;
    let timestamp = modified
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut hash = blake3::Hasher::new();
    let relative = path.strip_prefix(&ws.root).ok()?.to_str()?;
    hash.update(relative.replace(std::path::MAIN_SEPARATOR, "/").as_bytes());
    hash.update(&len.to_le_bytes());
    hash.update(&timestamp.to_le_bytes());
    hash.update(header);
    hash.update(tail);
    Some((
        Artifact {
            id: format!("disk-pdf-{}", hash.finalize()),
            target: BuildTarget::Pdf,
            revision: 0,
            path,
            restored_from_disk: true,
        },
        modified,
    ))
}

pub(crate) fn remember(ws: &Workspace, main: &str, artifact: &Artifact) -> AppResult<()> {
    if artifact.target != BuildTarget::Pdf {
        return Ok(());
    }
    let Some((saved, _)) = disk_pdf(ws, &artifact.path) else {
        return Ok(());
    };
    let Some(build_dir) = saved.path.parent().filter(|dir| {
        dir.file_name().and_then(|name| name.to_str()) == Some(artifact.id.as_str())
            && build_stamp(&artifact.id).is_some()
    }) else {
        return Ok(());
    };
    let Some(pdf_dir) = build_dir
        .parent()
        .filter(|dir| dir.file_name().is_some_and(|name| name == "pdf"))
    else {
        return Ok(());
    };
    let Some(file) = saved.path.strip_prefix(pdf_dir).ok().and_then(Path::to_str) else {
        return Ok(());
    };
    let marker = marker_path(pdf_dir, main);
    if marker
        .symlink_metadata()
        .is_ok_and(|metadata| !metadata.is_file() || !regular_entry(&metadata))
    {
        return Ok(());
    }
    let bytes = serde_json::to_vec(&RecordedPdf {
        file: file.replace(std::path::MAIN_SEPARATOR, "/"),
        identity: saved.id,
    })
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?;
    atomic_write(&marker, &bytes)
}

fn read_recorded(ws: &Workspace, pdf_dir: &Path, marker: &Path) -> Option<Artifact> {
    let marker = regular_path(ws, marker)?;
    let data = read_bounded(&marker, 16 * 1024).ok()?;
    let record: RecordedPdf = serde_json::from_slice(&data).ok()?;
    let file = Path::new(&record.file);
    let mut components = file.components();
    let Component::Normal(build_dir) = components.next()? else {
        return None;
    };
    build_stamp(build_dir.to_str()?)?;
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return None;
    }
    let (artifact, _) = disk_pdf(ws, &pdf_dir.join(file))?;
    (artifact.id == record.identity).then_some(artifact)
}

fn expected_pdf_name(project: &config::ProjectConfig, main: &str) -> Option<OsString> {
    if project
        .pdf_profile
        .get("kind")
        .and_then(serde_json::Value::as_str)
        == Some("custom")
    {
        let id = project.pdf_profile.get("id")?.as_str()?;
        let profile = project
            .custom_profiles
            .iter()
            .find(|profile| profile.id == id && profile.target == "pdf")?;
        return Path::new(&profile.output_path)
            .file_name()
            .map(OsString::from);
    }
    Path::new(main)
        .with_extension("pdf")
        .file_name()
        .map(OsString::from)
}

fn legacy_build_usable(ws: &Workspace, pdf: &Path, main: &Path) -> bool {
    let database = pdf.with_extension("fdb_latexmk");
    match database.symlink_metadata() {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    }
    let Some(database) = regular_path(ws, &database) else {
        return false;
    };
    let Ok(data) = read_bounded(&database, BOOKKEEPING_LIMIT) else {
        return false;
    };
    let data = String::from_utf8_lossy(&data);
    let mut source = None;
    for rule in data.lines().filter(|line| line.starts_with("[\"")) {
        if matches!(rule.split_whitespace().next_back(), Some("1" | "2")) {
            return false;
        }
        let mut fields = rule.split('"');
        let name = fields.nth(1);
        if matches!(name, Some("latex" | "pdflatex" | "xelatex" | "lualatex")) {
            source = fields.nth(1).map(Path::new);
        }
    }
    let Some(source) = source else {
        return true;
    };
    if source.is_absolute() {
        return recorded_input_matches(source, main);
    }

    let recorder = pdf.with_extension("fls");
    let working_dir = regular_path(ws, &recorder).and_then(|file| {
        let mut first_line = Vec::new();
        fs::File::open(file)
            .ok()?
            .take(16 * 1024)
            .read_to_end(&mut first_line)
            .ok()?;
        String::from_utf8_lossy(&first_line)
            .lines()
            .find_map(|line| line.strip_prefix("PWD "))
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
    });
    working_dir.is_none_or(|dir| recorded_input_matches(&dir.join(source), main))
}

// Recorder paths are build data and may name external or network paths.
// Compare their spelling without probing the referenced filesystem.
fn recorded_input_matches(input: &Path, main: &Path) -> bool {
    #[cfg(windows)]
    {
        fn normal(path: &Path) -> PathBuf {
            let path = path.to_string_lossy().replace('\\', "/").to_lowercase();
            if let Some(unc) = path.strip_prefix("//?/unc/") {
                return PathBuf::from(format!("//{unc}"));
            }
            PathBuf::from(path.strip_prefix("//?/").unwrap_or(&path))
        }
        let input = normal(input);
        input == normal(main)
            || short_main_directory(main).is_some_and(|path| input == normal(&path))
    }
    #[cfg(not(windows))]
    {
        input == main
    }
}

#[cfg(windows)]
fn short_main_directory(main: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let filename = main.file_name()?;
    let wide: Vec<u16> = main
        .parent()?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut buffer = vec![0u16; 32768];
    // Both pointers reference live UTF-16 buffers. The input is the known workspace source parent.
    let len = unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
        as usize;
    (0 < len && len < buffer.len())
        .then(|| PathBuf::from(OsString::from_wide(&buffer[..len])).join(filename))
}

pub(crate) fn restore(ws: &Workspace) -> AppResult<Option<Artifact>> {
    let project = config::get_project(ws)?;
    let Some(main) = super::resolve_project_main_document(ws, &project) else {
        return Ok(None);
    };
    let main_file = ws.resolve(&main.path)?.canonicalize()?;
    let output = ws.resolve(
        project
            .output_directory
            .as_deref()
            .unwrap_or(".open-latex-ide/build"),
    )?;
    let Some(output) = regular_path(ws, &output).filter(|path| path.is_dir()) else {
        return Ok(None);
    };
    let pdf_dir = regular_path(ws, &output.join("pdf")).filter(|path| path.is_dir());
    if let Some(pdf_dir) = &pdf_dir {
        let marker = marker_path(pdf_dir, &main.path);
        match marker.symlink_metadata() {
            Ok(_) => return Ok(read_recorded(ws, pdf_dir, &marker)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }

    let Some(filename) = expected_pdf_name(&project, &main.path) else {
        return Ok(None);
    };
    let mut candidates = Vec::new();
    if let Some(pdf_dir) = &pdf_dir {
        let mut builds: Vec<_> = fs::read_dir(pdf_dir)?
            .take(MAX_BUILD_DIRS)
            .filter_map(Result::ok)
            .filter_map(|entry| Some((build_stamp(entry.file_name().to_str()?)?, entry.path())))
            .collect();
        builds.sort_unstable_by(|a, b| b.cmp(a));
        if let Some(pdf) = builds
            .into_iter()
            .take(MAX_LEGACY_CHECKS)
            .filter_map(|(_, dir)| disk_pdf(ws, &dir.join(&filename)))
            .find(|(artifact, _)| legacy_build_usable(ws, &artifact.path, &main_file))
        {
            candidates.push(pdf);
        }
        candidates.extend(disk_pdf(ws, &pdf_dir.join(&filename)));
    }
    candidates.extend(disk_pdf(ws, &output.join(filename)));
    Ok(candidates
        .into_iter()
        .filter(|(artifact, _)| legacy_build_usable(ws, &artifact.path, &main_file))
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.path.cmp(&b.0.path)))
        .map(|(artifact, _)| artifact))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Workspaces;

    fn write_file(root: &Path, path: &str, data: &[u8]) -> PathBuf {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, data).unwrap();
        path
    }

    const PDF: &[u8] = b"%PDF-1.6\npreview\n%%EOF\n";

    #[test]
    fn legacy_restore_matches_main_document_and_skips_failed_or_truncated_builds() {
        let directory = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(directory.path()).unwrap();
        write_file(&ws.root, "chapters/paper.tex", b"\\documentclass{article}");
        let good = write_file(
            &ws.root,
            ".open-latex-ide/build/pdf/build-1-10-1/paper.pdf",
            PDF,
        );
        write_file(
            &ws.root,
            ".open-latex-ide/build/pdf/build-1-20-2/notes.pdf",
            PDF,
        );
        write_file(
            &ws.root,
            ".open-latex-ide/build/pdf/build-1-30-3/paper.pdf",
            b"%PDF-1.6\nincomplete",
        );
        let failed = write_file(
            &ws.root,
            ".open-latex-ide/build/pdf/build-1-40-4/paper.pdf",
            PDF,
        );
        fs::write(failed.with_extension("fdb_latexmk"), b"# Fdb version 4\n[\"pdflatex\"] 111 \"paper.tex\" \"paper.pdf\" \"paper\" 111 0\n[\"biber paper\"] 111 \"paper.bcf\" \"paper.bbl\" \"paper\" 111 2\n").unwrap();

        let outside = write_file(
            &ws.root,
            ".open-latex-ide/build/pdf/build-1-50-5/paper.pdf",
            PDF,
        );
        fs::write(
            outside.with_extension("fdb_latexmk"),
            b"# Fdb version 4\n[\"pdflatex\"] 111 \"paper.tex\" \"paper.pdf\" \"paper\" 111 0\n",
        )
        .unwrap();
        #[cfg(windows)]
        let external = "//outside.invalid/remote";
        #[cfg(not(windows))]
        let external = "/outside/workspace";
        fs::write(outside.with_extension("fls"), format!("PWD {external}\n")).unwrap();

        let restored = restore(&ws).unwrap().unwrap();
        assert_eq!(restored.path, good);
        assert_eq!(restored.revision, 0);
        assert!(restored.restored_from_disk);
        assert_eq!(restored.id, restore(&ws).unwrap().unwrap().id);
    }

    #[test]
    fn recorded_success_wins_over_newer_unrecorded_pdfs_after_restart() {
        let directory = tempfile::tempdir().unwrap();
        {
            let ws = Workspaces::default().open(directory.path()).unwrap();
            write_file(&ws.root, "main.tex", b"\\documentclass{article}");
            let path = write_file(
                &ws.root,
                ".open-latex-ide/build/pdf/build-1-10-1/main.pdf",
                PDF,
            );
            remember(
                &ws,
                "main.tex",
                &Artifact {
                    id: "build-1-10-1".into(),
                    revision: 6,
                    target: BuildTarget::Pdf,
                    path,
                    restored_from_disk: false,
                },
            )
            .unwrap();
            write_file(
                &ws.root,
                ".open-latex-ide/build/pdf/build-1-20-2/main.pdf",
                PDF,
            );
        }

        let ws = Workspaces::default().open(directory.path()).unwrap();
        let restored = restore(&ws).unwrap().unwrap();
        assert!(restored.path.ends_with("build-1-10-1/main.pdf"));
        assert_eq!(restored.revision, 0);
        fs::remove_file(restored.path).unwrap();
        assert!(restore(&ws).unwrap().is_none());
    }

    #[test]
    fn direct_output_uses_configured_build_folder() {
        let directory = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(directory.path()).unwrap();
        write_file(&ws.root, "book.tex", b"\\documentclass{article}");
        config::set_project(
            &ws,
            config::ProjectConfig {
                output_directory: Some("custom/output".into()),
                ..Default::default()
            },
        )
        .unwrap();
        write_file(&ws.root, "book.pdf", PDF);
        write_file(&ws.root, ".open-latex-ide/build/book.pdf", PDF);
        assert!(restore(&ws).unwrap().is_none());
        let output = write_file(&ws.root, "custom/output/book.pdf", PDF);
        assert_eq!(restore(&ws).unwrap().unwrap().path, output);
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn legacy_restore_does_not_follow_redirected_build_directories() {
        let directory = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(directory.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        write_file(&ws.root, "main.tex", b"\\documentclass{article}");
        write_file(outside.path(), "main.pdf", PDF);
        let build = ws.root.join(".open-latex-ide/build/pdf/build-1-10-1");
        fs::create_dir_all(build.parent().unwrap()).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &build).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(build.to_string_lossy().trim_start_matches(r"\\?\"))
            .arg(outside.path())
            .output()
            .unwrap()
            .status
            .success());
        assert!(restore(&ws).unwrap().is_none());
    }
}
