use crate::{
    error::{AppError, AppResult},
    workspace::{regular_entry, Workspace},
};
use latex_services::has_literal_document_class;
use serde::Serialize;
use std::{fs, io::Read, path::Path};

const MAX_DEPTH: usize = 16;
const MAX_ENTRIES: usize = 20_000;
const MAX_HEADER_BYTES: u64 = 64 * 1024;
const MAX_SCAN_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Default)]
pub(crate) struct MainDocumentDiscovery {
    pub(crate) choices: Vec<String>,
    pub(crate) candidates: Vec<String>,
    pub(crate) partial: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MainDocumentSource {
    Project,
    Detected,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct MainDocumentResolution {
    pub(crate) path: String,
    pub(crate) source: MainDocumentSource,
}

impl MainDocumentDiscovery {
    pub(crate) fn scan(ws: &Workspace, output: Option<&str>) -> Self {
        let mut discovery = Self::default();
        let output = output
            .and_then(|path| ws.resolve(path).ok())
            .and_then(|path| path.canonicalize().ok());
        let (mut entries_left, mut bytes_left) = (MAX_ENTRIES, MAX_SCAN_BYTES);
        let mut directories = vec![(ws.root.clone(), 0)];
        let mut header = Vec::new();
        while let Some((directory, depth)) = directories.pop() {
            let Ok(entries) = fs::read_dir(directory) else {
                discovery.partial = true;
                continue;
            };
            for entry in entries {
                if entries_left == 0 {
                    discovery.partial = true;
                    break;
                }
                entries_left -= 1;
                let Ok(entry) = entry else {
                    discovery.partial = true;
                    continue;
                };
                if crate::workspace::is_copy_staging_path(Path::new(&entry.file_name())) {
                    continue;
                }
                let path = entry.path();
                if output.as_ref() == Some(&path) {
                    continue;
                }
                let Ok(entry_type) = entry.file_type() else {
                    discovery.partial = true;
                    continue;
                };
                if entry_type.is_dir() && ignored_directory(&path) {
                    continue;
                }
                if !(entry_type.is_dir() || (entry_type.is_file() && is_latex_source(&path))) {
                    continue;
                }
                let Ok(metadata) = fs::symlink_metadata(&path) else {
                    discovery.partial = true;
                    continue;
                };
                if !regular_entry(&metadata) {
                    continue;
                }
                if metadata.is_dir() {
                    if depth == MAX_DEPTH {
                        discovery.partial = true;
                    } else {
                        directories.push((path, depth + 1));
                    }
                    continue;
                }
                let Some(relative) = path.strip_prefix(&ws.root).ok().and_then(Path::to_str) else {
                    continue;
                };
                let relative = relative.replace(std::path::MAIN_SEPARATOR, "/");
                if relative.contains('\\') {
                    continue;
                }
                discovery.choices.push(relative.clone());
                let limit = metadata.len().min(MAX_HEADER_BYTES);
                if limit > bytes_left as u64 {
                    discovery.partial = true;
                    continue;
                }
                header.clear();
                let read = fs::File::open(&path)
                    .and_then(|file| file.take(limit).read_to_end(&mut header));
                bytes_left -= header.len();
                match read {
                    Ok(_) => {
                        if has_literal_document_class(&String::from_utf8_lossy(&header)) {
                            discovery.candidates.push(relative);
                        }
                    }
                    Err(_) => discovery.partial = true,
                }
            }
            if entries_left == 0 {
                discovery.partial = true;
                break;
            }
        }
        discovery.choices.sort();
        discovery.candidates.sort();
        discovery
    }

    pub(crate) fn detected(&self) -> Option<&str> {
        if self.partial {
            return None;
        }
        if let [only] = self.candidates.as_slice() {
            return Some(only);
        }
        let mut conventional = self.candidates.iter().filter(|path| {
            path.eq_ignore_ascii_case("main.tex") || path.eq_ignore_ascii_case("main.ltx")
        });
        let preferred = conventional.next()?;
        conventional.next().is_none().then_some(preferred)
    }
}

pub(crate) fn resolve(
    ws: &Workspace,
    configured: Option<&str>,
    detected: Option<&str>,
) -> Option<MainDocumentResolution> {
    let (path, source) = match configured {
        Some(path) => (path, MainDocumentSource::Project),
        None => (detected?, MainDocumentSource::Detected),
    };
    ws.resolve(path)
        .ok()?
        .is_file()
        .then(|| MainDocumentResolution {
            path: path.to_owned(),
            source,
        })
}

pub(crate) fn validate_selection(ws: &Workspace, path: &str) -> AppResult<()> {
    let resolved = ws.resolve(path)?;
    if !is_latex_source(&resolved) || !resolved.is_file() {
        return Err(AppError::new("MAIN_DOCUMENT_INVALID", path));
    }
    Ok(())
}

fn is_latex_source(path: &Path) -> bool {
    path.extension()
        .and_then(|part| part.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("tex") || extension.eq_ignore_ascii_case("ltx")
        })
}

fn ignored_directory(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|part| part.to_str()),
        Some(".open-latex-ide" | ".git" | ".hg" | ".svn" | "node_modules")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Workspaces;

    #[test]
    fn finds_document_class_commands_outside_comments_and_examples() {
        for input in [
            r"\documentclass{article}",
            r"\RequirePackage{foo} \documentclass [draft]{article}",
            "\\documentclass % continued\r\n{article}",
            r"\% \documentclass{article}",
        ] {
            assert!(has_literal_document_class(input), "{input}");
        }
        for input in [
            r"% \documentclass{article}",
            r"\\ % \documentclass{article}",
            r"\\documentclass{article}",
            r"\documentclassExtra{article}",
            r"\verb|\documentclass{article}|",
            "\\begin{verbatim}\n\\documentclass{article}\n\\end{verbatim}",
            "\\begin {verbatim}\n\\documentclass{article}\n\\end{verbatim}",
            "\\begin% example\n{verbatim}\n\\documentclass{article}\n\\end{verbatim}",
            r"\documentclass[not-a-declaration]",
        ] {
            assert!(!has_literal_document_class(input), "{input}");
        }
    }

    #[test]
    fn resolves_conservative_default_and_preserves_explicit_choice() {
        let folder = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(folder.path()).unwrap();
        for directory in ["chapters", ".git", ".open-latex-ide", "out"] {
            fs::create_dir(ws.root.join(directory)).unwrap();
        }
        for path in [
            "paper.TEX",
            ".git/main.tex",
            ".open-latex-ide/src.tex",
            "out/main.tex",
        ] {
            fs::write(ws.root.join(path), b"\\documentclass{article}").unwrap();
        }
        fs::write(
            ws.root.join("chapters/method.tex"),
            b"% \\documentclass{article}",
        )
        .unwrap();
        let first = MainDocumentDiscovery::scan(&ws, Some("out"));
        assert_eq!(first.choices, ["chapters/method.tex", "paper.TEX"]);
        assert_eq!(first.detected(), Some("paper.TEX"));
        assert_eq!(
            resolve(&ws, None, first.detected()).unwrap().source,
            MainDocumentSource::Detected
        );
        assert_eq!(
            resolve(&ws, Some("chapters/method.tex"), first.detected())
                .unwrap()
                .source,
            MainDocumentSource::Project
        );
        assert!(resolve(&ws, Some("missing.tex"), first.detected()).is_none());
        assert!(validate_selection(&ws, "missing.tex").is_err());
        assert!(validate_selection(&ws, "paper.TEX").is_ok());
        fs::write(ws.root.join("second.ltx"), b"\\documentclass{memoir}").unwrap();
        assert_eq!(
            MainDocumentDiscovery::scan(&ws, Some("out")).detected(),
            None
        );
        fs::write(ws.root.join("main.tex"), b"\\documentclass{article}").unwrap();
        assert_eq!(
            MainDocumentDiscovery::scan(&ws, Some("out")).detected(),
            Some("main.tex")
        );
        fs::write(ws.root.join("main.ltx"), b"\\documentclass{article}").unwrap();
        assert_eq!(
            MainDocumentDiscovery::scan(&ws, Some("out")).detected(),
            None
        );
    }
}
