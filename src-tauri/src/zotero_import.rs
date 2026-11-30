use crate::{
    config,
    error::{AppError, AppResult},
    owned, service_error,
    workspace::{self, Document, ReviewedChange, Workspace},
    AppState, WorkspaceRequest,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tauri::WebviewWindow;

const MAX_ENTRIES: usize = 20_000;
const MAX_BIBLIOGRAPHIES: usize = 500;
static BIBTEX_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*@\w+\s*\{\s*([^,\s]+)\s*,").unwrap());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BibliographyTargets {
    paths: Vec<String>,
    configured_path: Option<String>,
    partial: bool,
}

#[tauri::command]
pub(crate) async fn zotero_bibliographies(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<BibliographyTargets> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || discover_bibliographies(&ws, MAX_ENTRIES))
        .await
        .map_err(|error| AppError::new("INTERNAL", error.to_string()))
}

fn output_directory(ws: &Workspace, project: Option<&config::ProjectConfig>) -> Option<PathBuf> {
    project
        .and_then(|project| project.output_directory.as_deref())
        .and_then(|relative| ws.resolve(relative).ok())
        .map(|path| path.canonicalize().unwrap_or(path))
}

fn excluded_path(path: &Path, root: &Path, output: Option<&Path>) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return true;
    };
    output.is_some_and(|output| path.starts_with(output))
        || workspace::is_copy_staging_path(relative)
        || relative.components().any(|part| {
            let part = part.as_os_str().to_string_lossy();
            [".open-latex-ide", ".git", ".hg", ".svn", "node_modules"]
                .iter()
                .any(|name| part.eq_ignore_ascii_case(name))
        })
}

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extensions
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
}

fn discover_bibliographies(ws: &Workspace, limit: usize) -> BibliographyTargets {
    let project = config::get_project(ws).ok();
    let output = output_directory(ws, project.as_ref());
    let configured_path = project
        .and_then(|project| project.bibliography_file)
        .and_then(|path| {
            read_bibliography(ws, &path, false, output.as_deref()).ok()?;
            let canonical = ws.reveal_path(&path).ok()?;
            Some(
                canonical
                    .strip_prefix(&ws.root)
                    .ok()?
                    .to_str()?
                    .replace('\\', "/"),
            )
        });
    let mut paths = Vec::new();
    let mut pending = vec![ws.root.clone()];
    let mut inspected = 0;
    let mut partial = false;
    'scan: while let Some(dir) = pending.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            partial = true;
            continue;
        };
        for entry in entries {
            if inspected == limit {
                partial = true;
                break 'scan;
            }
            inspected += 1;
            let Ok(entry) = entry else {
                partial = true;
                continue;
            };
            let path = entry.path();
            if excluded_path(&path, &ws.root, output.as_deref()) {
                continue;
            }
            let Ok(metadata) = path.symlink_metadata() else {
                partial = true;
                continue;
            };
            if !workspace::regular_entry(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                pending.push(path);
            } else if has_extension(&path, &["bib"])
                && metadata.len() <= workspace::MAX_DOCUMENT_BYTES as u64
            {
                let Some(relative) = path.strip_prefix(&ws.root).ok().and_then(Path::to_str) else {
                    partial = true;
                    continue;
                };
                if paths.len() == MAX_BIBLIOGRAPHIES {
                    partial = true;
                    break 'scan;
                }
                paths.push(relative.replace('\\', "/"));
            }
        }
    }
    if let Some(path) = configured_path.as_ref() {
        if !paths.iter().any(|entry| entry == path) {
            paths.push(path.clone());
        }
    }
    paths.sort();
    BibliographyTargets {
        paths,
        configured_path,
        partial,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZoteroImportRequest {
    workspace_id: String,
    item_key: String,
    bibliography_path: String,
    create_bibliography: Option<bool>,
    citation: Option<CitationTarget>,
    // Keep the old positional bridge usable while editor frontends switch to the citation object.
    citation_path: Option<String>,
    citation_revision: Option<String>,
    line: Option<usize>,
    column: Option<usize>,
    on_collision: Option<String>,
    new_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CitationTarget {
    path: String,
    revision: String,
    line: Option<usize>,
    column: Option<usize>,
    command: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZoteroPreview {
    changes: Vec<ReviewedChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    citation_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bibtex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    citation_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    collision: Option<KeyCollision>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyCollision {
    existing_key: String,
    suggested_key: String,
}

enum KeyChoice {
    Collision(KeyCollision),
    Selected { key: String, append: bool },
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key
            .chars()
            .all(|c| c.is_alphanumeric() || "_:-.".contains(c))
}

fn choose_key(
    current_bib: &str,
    original: &str,
    on_collision: Option<&str>,
    new_key: Option<&str>,
) -> AppResult<KeyChoice> {
    let exists = |key: &str| latex_services::citation_key_exists(current_bib, key);
    let collision = |key: &str| {
        let suggested_key = (2..=1000)
            .map(|suffix| {
                let suffix = suffix.to_string();
                let mut end = key.len().min(128 - suffix.len());
                while !key.is_char_boundary(end) {
                    end -= 1;
                }
                format!("{}{suffix}", &key[..end])
            })
            .find(|candidate| !exists(candidate))
            .ok_or_else(|| AppError::new("ZOTERO_KEY_COLLISION", key))?;
        Ok(KeyChoice::Collision(KeyCollision {
            existing_key: key.into(),
            suggested_key,
        }))
    };
    if !valid_key(original) {
        return Err(AppError::new(
            "ZOTERO_INVALID_RESPONSE",
            "invalid BibTeX key",
        ));
    }
    let (key, append) = match on_collision {
        None if exists(original) => return collision(original),
        None => (original, true),
        Some("reuse") => {
            let key = new_key.unwrap_or(original);
            if !valid_key(key) {
                return Err(AppError::new("ZOTERO_KEY_INVALID", "invalid existing key"));
            }
            if !exists(key) {
                return Err(AppError::new(
                    "EXTERNAL_CHANGE",
                    "the existing citation key was removed",
                ));
            }
            (key, false)
        }
        Some("newKey") => {
            let candidate = new_key
                .filter(|key| valid_key(key))
                .ok_or_else(|| AppError::new("ZOTERO_KEY_INVALID", "invalid newKey"))?;
            if exists(candidate) {
                return collision(candidate);
            }
            (candidate, true)
        }
        _ => {
            return Err(AppError::new(
                "ZOTERO_KEY_INVALID",
                "invalid collision choice",
            ))
        }
    };
    Ok(KeyChoice::Selected {
        key: key.into(),
        append,
    })
}

fn resolve_target(
    ws: &Workspace,
    relative: &str,
    extensions: &[&str],
    output: Option<&Path>,
    code: &str,
) -> AppResult<PathBuf> {
    if relative.len() > 1024 {
        return Err(AppError::new(code, "project path is too long"));
    }
    let path = ws.resolve(relative)?;
    if !has_extension(&path, extensions) || excluded_path(&path, &ws.root, output) {
        return Err(AppError::new(code, relative));
    }
    // Reject directory links before using a previously reviewed project path again.
    let mut parent = ws.root.clone();
    for part in Path::new(relative)
        .parent()
        .into_iter()
        .flat_map(Path::components)
    {
        parent.push(part.as_os_str());
        if !parent
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_dir() && workspace::regular_entry(&metadata))
        {
            return Err(AppError::new(code, relative));
        }
    }
    if output.is_some_and(|output| {
        parent
            .canonicalize()
            .is_ok_and(|parent| parent.starts_with(output))
    }) {
        return Err(AppError::new(code, relative));
    }
    Ok(path)
}

fn read_bibliography(
    ws: &Workspace,
    relative: &str,
    create: bool,
    output: Option<&Path>,
) -> AppResult<Option<Document>> {
    let path = resolve_target(
        ws,
        relative,
        &["bib"],
        output,
        "ZOTERO_BIBLIOGRAPHY_INVALID",
    )?;
    match path.symlink_metadata() {
        Ok(_) if create => Err(AppError::new("ALREADY_EXISTS", relative)),
        Ok(metadata) if metadata.is_file() && workspace::regular_entry(&metadata) => {
            ws.read(relative).map(Some)
        }
        Ok(_) => Err(AppError::new("ZOTERO_BIBLIOGRAPHY_INVALID", relative)),
        Err(error) if error.kind() == io::ErrorKind::NotFound && create => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            Err(AppError::new("FILE_NOT_FOUND", relative))
        }
        Err(error) => Err(error.into()),
    }
}

#[tauri::command]
pub(crate) async fn zotero_preview_import(
    request: ZoteroImportRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<ZoteroPreview> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        preview_import(&ws, request, |key| {
            latex_services::ZoteroClient::default()
                .export(key, false)
                .map_err(service_error)
        })
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

fn preview_import(
    ws: &Workspace,
    request: ZoteroImportRequest,
    export: impl FnOnce(&str) -> AppResult<String>,
) -> AppResult<ZoteroPreview> {
    let legacy = request.citation.is_none() && request.citation_path.is_some();
    let citation_target = match (
        request.citation,
        request.citation_path,
        request.citation_revision,
    ) {
        (Some(target), None, None) => Some(target),
        (None, Some(path), Some(revision)) => Some(CitationTarget {
            path,
            revision,
            line: request.line,
            column: request.column,
            command: None,
        }),
        (None, None, None) => None,
        _ => {
            return Err(AppError::new(
                "ZOTERO_CITATION_INVALID",
                "incomplete citation target",
            ))
        }
    };
    let project = config::get_project(ws).ok();
    let output = output_directory(ws, project.as_ref());
    let command = citation_target
        .as_ref()
        .and_then(|target| target.command.as_deref())
        .unwrap_or("cite");
    if !["cite", "parencite", "textcite", "autocite"].contains(&command) {
        return Err(AppError::new("ZOTERO_CITATION_INVALID", command));
    }
    let citation = citation_target
        .as_ref()
        .map(|target| {
            let path = resolve_target(
                ws,
                &target.path,
                &["tex", "ltx"],
                output.as_deref(),
                "ZOTERO_CITATION_INVALID",
            )?;
            if !path
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.is_file() && workspace::regular_entry(&metadata))
            {
                return Err(AppError::new("ZOTERO_CITATION_INVALID", &target.path));
            }
            let source = ws.read(&target.path)?;
            if source.revision != target.revision {
                return Err(AppError::new("EXTERNAL_CHANGE", &target.path));
            }
            Ok(source)
        })
        .transpose()?;
    let bib = match read_bibliography(
        ws,
        &request.bibliography_path,
        request.create_bibliography.unwrap_or(false),
        output.as_deref(),
    ) {
        Err(error)
            if legacy
                && request.create_bibliography.is_none()
                && error.code == "FILE_NOT_FOUND" =>
        {
            read_bibliography(ws, &request.bibliography_path, true, output.as_deref())?
        }
        result => result?,
    };
    let mut entry = export(&request.item_key)?;
    let key_match = BIBTEX_KEY
        .captures(&entry)
        .and_then(|capture| capture.get(1))
        .ok_or_else(|| AppError::new("ZOTERO_INVALID_RESPONSE", "BibTeX key missing"))?;
    let key_range = key_match.range();
    let current_bib = bib.as_ref().map(|bib| bib.content.as_str()).unwrap_or("");
    let (key, append) = match choose_key(
        current_bib,
        key_match.as_str(),
        request.on_collision.as_deref(),
        request.new_key.as_deref(),
    )? {
        KeyChoice::Collision(collision) => {
            return Ok(ZoteroPreview {
                collision: Some(collision),
                changes: vec![],
                citation_key: None,
                bibtex: None,
                citation_text: None,
            })
        }
        KeyChoice::Selected { key, append } => (key, append),
    };
    let citation_text = format!("\\{command}{{{key}}}");
    let mut changes = Vec::new();
    if append {
        entry.replace_range(key_range, &key);
        let line_ending = if current_bib.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let mut bib_after = current_bib.to_owned();
        if !bib_after.is_empty() && !bib_after.ends_with('\n') {
            bib_after.push_str(line_ending);
        }
        if line_ending == "\r\n" {
            bib_after.push_str(&entry.replace("\r\n", "\n").replace('\n', line_ending));
        } else {
            bib_after.push_str(&entry);
        }
        if bib_after.len() > workspace::MAX_DOCUMENT_BYTES {
            return Err(AppError::new("FILE_TOO_LARGE", &request.bibliography_path));
        }
        changes.push(ReviewedChange {
            path: request.bibliography_path,
            before: current_bib.into(),
            after: bib_after,
            expected_revision: bib
                .as_ref()
                .map(|bib| bib.revision.clone())
                .unwrap_or_else(|| "absent".into()),
        });
    }
    if let (Some(target), Some(source)) = (citation_target, citation) {
        let mut after = source.content.clone();
        let offset = target
            .line
            .map(|line| line_col_offset(&after, line, target.column.unwrap_or(1)))
            .unwrap_or_else(|| after.find("\\end{document}").unwrap_or(after.len()));
        after.insert_str(offset, &citation_text);
        if after.len() > workspace::MAX_DOCUMENT_BYTES {
            return Err(AppError::new("FILE_TOO_LARGE", &target.path));
        }
        changes.push(ReviewedChange {
            path: target.path,
            before: source.content,
            after,
            expected_revision: source.revision,
        });
    }
    Ok(ZoteroPreview {
        changes,
        citation_key: Some(key),
        bibtex: append.then_some(entry),
        citation_text: Some(citation_text),
        collision: None,
    })
}

fn line_col_offset(content: &str, line: usize, column: usize) -> usize {
    let mut offset = 0;
    for _ in 1..line.max(1) {
        if let Some(next) = content[offset..].find('\n') {
            offset += next + 1;
        } else {
            return content.len();
        }
    }
    let current = content[offset..]
        .split('\n')
        .next()
        .unwrap_or("")
        .trim_end_matches('\r');
    let target = column.saturating_sub(1);
    let mut units = 0;
    for (byte, c) in current.char_indices() {
        if units >= target || units + c.len_utf16() > target {
            return offset + byte;
        }
        units += c.len_utf16();
    }
    offset + current.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Workspaces;
    use serde_json::{json, Value};

    const EXPORT: &str = "@article{example,\n  title = {Example},\n}\n";

    fn input(path: &str) -> Value {
        json!({"workspaceId":"workspace","itemKey":"ABCD1234","bibliographyPath":path})
    }

    fn preview(ws: &Workspace, request: Value) -> AppResult<ZoteroPreview> {
        preview_import(ws, serde_json::from_value(request).unwrap(), |key| {
            assert_eq!(key, "ABCD1234");
            Ok(EXPORT.into())
        })
    }

    #[test]
    fn discovers_nested_bibliographies_and_skips_generated_and_invalid_defaults() {
        let project = tempfile::tempdir().unwrap();
        for dir in [
            "source",
            "_output",
            ".git",
            ".open-latex-ide",
            "node_modules",
        ] {
            fs::create_dir(project.path().join(dir)).unwrap();
            fs::write(project.path().join(dir).join("entries.BIB"), EXPORT).unwrap();
        }
        fs::write(project.path().join("main.bib"), EXPORT).unwrap();
        fs::create_dir(project.path().join("folder.bib")).unwrap();
        let ws = Workspaces::default().open(project.path()).unwrap();
        config::set_project(
            &ws,
            config::ProjectConfig {
                bibliography_file: Some("missing.bib".into()),
                output_directory: Some("_output".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let targets = discover_bibliographies(&ws, MAX_ENTRIES);
        assert_eq!(targets.paths, ["main.bib", "source/entries.BIB"]);
        assert_eq!(targets.configured_path, None);
        assert!(!targets.partial);

        config::set_project(
            &ws,
            config::ProjectConfig {
                bibliography_file: Some("source/entries.BIB".into()),
                output_directory: Some("_output".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let targets = discover_bibliographies(&ws, 0);
        assert_eq!(targets.paths, ["source/entries.BIB"]);
        assert_eq!(
            targets.configured_path.as_deref(),
            Some("source/entries.BIB")
        );
        assert!(targets.partial);
    }

    #[test]
    fn new_bibliography_is_reviewed_without_writes_and_never_overwrites_a_late_file() {
        let project = tempfile::tempdir().unwrap();
        fs::create_dir(project.path().join("source")).unwrap();
        let ws = Workspaces::default().open(project.path()).unwrap();
        let mut request = input("source/references.bib");
        assert_eq!(
            preview(&ws, request.clone()).unwrap_err().code,
            "FILE_NOT_FOUND"
        );
        request["createBibliography"] = true.into();
        let result = preview(&ws, request.clone()).unwrap();
        assert_eq!(result.changes.len(), 1);
        assert_eq!(result.changes[0].expected_revision, "absent");
        assert_eq!(result.changes[0].before, "");
        assert_eq!(result.citation_text.as_deref(), Some("\\cite{example}"));
        let path = project.path().join("source/references.bib");
        assert!(!path.exists());
        ws.apply_changes(&result.changes).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), EXPORT);
        assert_eq!(preview(&ws, request).unwrap_err().code, "ALREADY_EXISTS");

        let mut request = input("source/later.bib");
        request["createBibliography"] = true.into();
        let result = preview(&ws, request).unwrap();
        let existing = project.path().join("source/later.bib");
        fs::write(&existing, "Someone else's content").unwrap();
        assert_eq!(
            ws.apply_changes(&result.changes).unwrap_err().code,
            "EXTERNAL_CHANGE"
        );
        assert_eq!(
            fs::read_to_string(existing).unwrap(),
            "Someone else's content"
        );
    }

    #[test]
    fn import_requires_a_regular_bibliography_and_an_existing_workspace_parent() {
        let project = tempfile::tempdir().unwrap();
        fs::create_dir(project.path().join("folder.bib")).unwrap();
        let ws = Workspaces::default().open(project.path()).unwrap();
        for path in [
            "folder.bib",
            ".open-latex-ide/build.bib",
            "invalid.tex",
            "missing-dir/refs.bib",
        ] {
            let mut request = input(path);
            request["createBibliography"] = (path != "folder.bib").into();
            assert_eq!(
                preview(&ws, request).unwrap_err().code,
                "ZOTERO_BIBLIOGRAPHY_INVALID"
            );
        }
        assert_eq!(
            preview(&ws, input("../outside.bib")).unwrap_err().code,
            "PATH_OUTSIDE_WORKSPACE"
        );
    }

    #[test]
    fn combined_import_reviews_exact_source_revision_and_selected_citation_command() {
        let project = tempfile::tempdir().unwrap();
        fs::write(project.path().join("main.tex"), "😀Section text\r\n").unwrap();
        fs::write(project.path().join("refs.bib"), "% Existing\r\n").unwrap();
        let ws = Workspaces::default().open(project.path()).unwrap();
        let source = ws.read("main.tex").unwrap();
        let mut request = input("refs.bib");
        request["citation"] = json!({"path":"main.tex","revision":source.revision,
            "line":1,"column":3,"command":"parencite"});
        let result = preview(&ws, request.clone()).unwrap();
        assert_eq!(result.changes.len(), 2);
        assert_eq!(
            result.changes[0].after,
            "% Existing\r\n@article{example,\r\n  title = {Example},\r\n}\r\n"
        );
        assert_eq!(
            result.changes[1].after,
            "😀\\parencite{example}Section text\r\n"
        );
        fs::write(project.path().join("main.tex"), "Changed before apply").unwrap();
        assert_eq!(
            ws.apply_changes(&result.changes).unwrap_err().code,
            "EXTERNAL_CHANGE"
        );
        assert_eq!(
            preview(&ws, request.clone()).unwrap_err().code,
            "EXTERNAL_CHANGE"
        );
        request["citation"]["command"] = "input".into();
        assert_eq!(
            preview(&ws, request).unwrap_err().code,
            "ZOTERO_CITATION_INVALID"
        );
        assert_eq!(
            fs::read_to_string(project.path().join("refs.bib")).unwrap(),
            "% Existing\r\n"
        );
    }

    #[test]
    fn colliding_keys_support_explicit_reuse_and_non_conflicting_new_keys() {
        let project = tempfile::tempdir().unwrap();
        fs::write(
            project.path().join("refs.bib"),
            "@article{example, title={Earlier}}\n@article{chosen, title={Chosen}}\n",
        )
        .unwrap();
        let ws = Workspaces::default().open(project.path()).unwrap();
        let mut request = input("refs.bib");
        let result = preview(&ws, request.clone()).unwrap();
        assert!(result.changes.is_empty());
        assert_eq!(result.collision.unwrap().suggested_key, "example2");
        request["onCollision"] = "newKey".into();
        request["newKey"] = "chosen".into();
        let result = preview(&ws, request.clone()).unwrap();
        assert_eq!(result.collision.unwrap().existing_key, "chosen");
        request["onCollision"] = "reuse".into();
        let result = preview(&ws, request.clone()).unwrap();
        assert!(result.changes.is_empty());
        assert_eq!(result.citation_key.as_deref(), Some("chosen"));
        assert_eq!(result.citation_text.as_deref(), Some("\\cite{chosen}"));
        assert!(result.bibtex.is_none());
        request["onCollision"] = "newKey".into();
        request["newKey"] = "new2026".into();
        let result = preview(&ws, request).unwrap();
        assert_eq!(result.changes.len(), 1);
        assert!(result.bibtex.unwrap().starts_with("@article{new2026,"));
    }

    #[test]
    fn citation_position_uses_utf16_columns_and_crlf_lines() {
        let source = "😀ä\r\nsecond😀here\r\n";
        assert_eq!(line_col_offset(source, 1, 3), "😀".len());
        assert_eq!(line_col_offset(source, 1, 4), "😀".len() + "ä".len());
        assert_eq!(line_col_offset(source, 1, 99), "😀ä".len());
        assert_eq!(line_col_offset(source, 2, 9), source.find("here").unwrap());
    }
}
