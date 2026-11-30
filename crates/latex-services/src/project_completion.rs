//! Bounded, non-executing project graph and declaration index for source tools.
use crate::{dependency_scan::mask_literal_examples_and_comments, ServiceError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::Read,
    ops::Range,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

pub(super) const MAX_FILES: usize = 128;
pub(super) const MAX_FILE_BYTES: usize = 1024 * 1024;
pub(super) const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_DEPTH: usize = 16;
const MAX_SYMBOLS: usize = 2000;
const MAX_EDGES: usize = 512;
const MAX_GROUP: usize = 16 * 1024;
const MAX_DEFINITIONS: usize = 8;
const MAX_DEFINITION_PREVIEW_BYTES: usize = 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionBuffer {
    pub path: String,
    pub version: i64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCompletionSymbol {
    pub name: String,
    pub kind: String,
    pub signature: String,
    pub required_arguments: Option<u8>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCompletionResult {
    pub symbols: Vec<ProjectCompletionSymbol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definitions: Option<Vec<ProjectCommandDefinition>>,
    pub partial: bool,
    pub active_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCommandDefinition {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
}

#[derive(Clone, Copy)]
pub struct ProjectIndexQuery<'a> {
    pub command_name: Option<&'a str>,
    pub partial: bool,
}

#[derive(Debug, Clone)]
pub(super) struct Declaration {
    name: String,
    environment: bool,
    args: Option<Vec<bool>>,
    name_offset: usize,
    pub(super) source_range: Range<usize>,
}
#[derive(Debug, Clone)]
struct Edge {
    directory: String,
    name: String,
    extension: &'static str,
    required: bool,
}
#[derive(Debug, Default, Clone)]
struct Parsed {
    declarations: Vec<Declaration>,
    edges: Vec<Edge>,
    partial: bool,
}
struct Cached {
    hash: [u8; 32],
    parsed: Arc<Parsed>,
}

#[derive(Default)]
pub struct ProjectCompletionIndex {
    cache: HashMap<PathBuf, Cached>,
}

impl ProjectCompletionIndex {
    pub fn scan(
        &mut self,
        workspace: &Path,
        main: Option<&str>,
        active: &str,
        buffers: &[CompletionBuffer],
        partial: bool,
    ) -> Result<ProjectCompletionResult, ServiceError> {
        self.scan_excluding(workspace, main, active, buffers, &[], partial)
    }

    pub fn scan_excluding(
        &mut self,
        workspace: &Path,
        main: Option<&str>,
        active: &str,
        buffers: &[CompletionBuffer],
        excluded_paths: &[String],
        partial: bool,
    ) -> Result<ProjectCompletionResult, ServiceError> {
        self.scan_query(
            workspace,
            main,
            active,
            buffers,
            excluded_paths,
            ProjectIndexQuery {
                command_name: None,
                partial,
            },
        )
    }

    pub fn scan_query(
        &mut self,
        workspace: &Path,
        main: Option<&str>,
        active: &str,
        buffers: &[CompletionBuffer],
        excluded_paths: &[String],
        query: ProjectIndexQuery<'_>,
    ) -> Result<ProjectCompletionResult, ServiceError> {
        if query.command_name.is_some_and(|name| {
            name.is_empty()
                || name.len() > 128
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphabetic() || byte == b'@')
        }) {
            return Err(ServiceError::new(
                "COMPLETION_INVALID",
                "Invalid command name",
            ));
        }
        let root = workspace.canonicalize()?;
        let active_path = clean_path(Path::new(""), active).ok_or_else(|| invalid_path(active))?;
        let mut open = HashMap::new();
        let mut total = 0usize;
        if buffers.len() > MAX_FILES {
            return Err(ServiceError::new(
                "COMPLETION_LIMIT",
                "Too many open buffers",
            ));
        }
        for buffer in buffers {
            let path = clean_path(Path::new(""), &buffer.path)
                .ok_or_else(|| invalid_path(&buffer.path))?;
            if buffer.version < 1 || buffer.text.len() > MAX_FILE_BYTES || open.contains_key(&path)
            {
                return Err(ServiceError::new(
                    "COMPLETION_INVALID",
                    "Invalid completion buffer",
                ));
            }
            total = total.saturating_add(buffer.text.len());
            if total > MAX_TOTAL_BYTES {
                return Err(ServiceError::new(
                    "COMPLETION_LIMIT",
                    "Open buffers exceed scan limit",
                ));
            }
            validate_contained(&root, &path)?;
            open.insert(path, buffer);
        }
        let active_version = open
            .get(&active_path)
            .ok_or_else(|| ServiceError::new("COMPLETION_INVALID", "Active buffer is missing"))?
            .version;
        if excluded_paths.len() > MAX_FILES * 4 {
            return Err(ServiceError::new(
                "COMPLETION_LIMIT",
                "Too many omitted buffers",
            ));
        }
        let mut excluded = HashSet::new();
        for path in excluded_paths {
            let relative = clean_path(Path::new(""), path).ok_or_else(|| invalid_path(path))?;
            validate_contained(&root, &relative)?;
            if open.contains_key(&relative) || !excluded.insert(relative) {
                return Err(ServiceError::new(
                    "COMPLETION_INVALID",
                    "Invalid omitted buffer",
                ));
            }
        }
        let main_path = main.and_then(|value| clean_path(Path::new(""), value));
        let initial = main_path.as_ref().unwrap_or(&active_path);
        let first = self.walk(&root, initial, &open, &excluded, query);
        let result = if first.visited.contains(&active_path) {
            first
        } else {
            self.walk(
                &root,
                &active_path,
                &open,
                &excluded,
                ProjectIndexQuery {
                    partial: first.partial,
                    ..query
                },
            )
        };
        Ok(ProjectCompletionResult {
            symbols: result.symbols,
            definitions: result.definitions,
            partial: result.partial,
            active_version,
        })
    }

    fn walk(
        &mut self,
        root: &Path,
        start: &Path,
        open: &HashMap<PathBuf, &CompletionBuffer>,
        excluded: &HashSet<PathBuf>,
        query: ProjectIndexQuery<'_>,
    ) -> WalkResult {
        let mut result = WalkResult {
            visited: HashSet::new(),
            symbols: Vec::new(),
            definitions: query.command_name.map(|_| Vec::new()),
            partial: query.partial,
        };
        let mut queue = VecDeque::from([(start.to_path_buf(), 0usize)]);
        let mut bytes = 0usize;
        while let Some((path, depth)) = queue.pop_front() {
            if result.visited.contains(&path) {
                continue;
            }
            if excluded.contains(&path) {
                result.partial = true;
                continue;
            }
            if depth > MAX_DEPTH || result.visited.len() >= MAX_FILES {
                result.partial = true;
                continue;
            }
            if validate_contained(root, &path).is_err() {
                result.partial = true;
                continue;
            }
            let data = if let Some(buffer) = open.get(&path) {
                buffer.text.as_bytes().to_vec()
            } else {
                let mut data = Vec::new();
                match fs::File::open(root.join(&path)).and_then(|file| {
                    file.take((MAX_FILE_BYTES + 1) as u64)
                        .read_to_end(&mut data)
                }) {
                    Ok(_) => data,
                    Err(_) => {
                        result.partial = true;
                        continue;
                    }
                }
            };
            if data.len() > MAX_FILE_BYTES || bytes.saturating_add(data.len()) > MAX_TOTAL_BYTES {
                result.partial = true;
                continue;
            }
            bytes += data.len();
            result.visited.insert(path.clone());
            let hash: [u8; 32] = Sha256::digest(&data).into();
            let parsed =
                if let Some(cached) = self.cache.get(&path).filter(|cached| cached.hash == hash) {
                    cached.parsed.clone()
                } else {
                    let parsed = Arc::new(parse_source(&String::from_utf8_lossy(&data)));
                    if self.cache.len() >= MAX_FILES * 2 {
                        self.cache.clear();
                    }
                    self.cache.insert(
                        path.clone(),
                        Cached {
                            hash,
                            parsed: parsed.clone(),
                        },
                    );
                    parsed
                };
            result.partial |= parsed.partial;
            let source = path.to_string_lossy().replace('\\', "/");
            let mut source_text = None;
            for item in &parsed.declarations {
                if let Some((name, definitions)) =
                    query.command_name.zip(result.definitions.as_mut())
                {
                    if !item.environment && item.name == name {
                        if definitions.len() == MAX_DEFINITIONS {
                            result.partial = true;
                            break;
                        }
                        let text =
                            source_text.get_or_insert_with(|| String::from_utf8_lossy(&data));
                        definitions.push(project_definition(&source, text, item));
                    }
                    continue;
                }
                if result.symbols.len() >= MAX_SYMBOLS {
                    result.partial = true;
                    break;
                }
                let required_arguments = item
                    .args
                    .as_ref()
                    .map(|args| args.iter().filter(|arg| **arg).count() as u8);
                let mut signature = if item.environment {
                    format!("\\begin{{{}}}", item.name)
                } else {
                    format!("\\{}", item.name)
                };
                if let Some(args) = &item.args {
                    let mut number = 0;
                    for required in args {
                        if *required {
                            number += 1;
                            signature.push_str(&format!("{{arg{number}}}"));
                        } else {
                            signature.push_str("[optional]");
                        }
                    }
                }
                result.symbols.push(ProjectCompletionSymbol {
                    name: item.name.clone(),
                    kind: if item.environment {
                        "environment"
                    } else {
                        "command"
                    }
                    .into(),
                    signature,
                    required_arguments,
                    source: source.clone(),
                });
            }
            for edge in &parsed.edges {
                let parent = path.parent().unwrap_or(Path::new(""));
                let mut name = PathBuf::from(&edge.name);
                if name.extension().is_none() {
                    name.set_extension(edge.extension);
                }
                let combined = Path::new(&edge.directory).join(name);
                let Some(relative) = combined.to_str() else {
                    result.partial = true;
                    continue;
                };
                let mut found = None;
                for base in [parent, Path::new("")] {
                    let Some(candidate) = clean_path(base, relative) else {
                        continue;
                    };
                    if validate_contained(root, &candidate).is_err() {
                        result.partial = true;
                        continue;
                    }
                    if open.contains_key(&candidate) || root.join(&candidate).is_file() {
                        found = Some(candidate);
                        break;
                    }
                }
                if let Some(candidate) = found {
                    queue.push_back((candidate, depth + 1));
                } else if edge.required {
                    result.partial = true;
                }
            }
        }
        result
    }
}

struct WalkResult {
    visited: HashSet<PathBuf>,
    symbols: Vec<ProjectCompletionSymbol>,
    definitions: Option<Vec<ProjectCommandDefinition>>,
    partial: bool,
}

fn project_definition(
    path: &str,
    source: &str,
    declaration: &Declaration,
) -> ProjectCommandDefinition {
    let prefix = &source[..declaration.name_offset];
    let line_start = prefix.rfind('\n').map_or(0, |index| index + 1);
    let mut end = declaration
        .source_range
        .end
        .min(declaration.source_range.start + MAX_DEFINITION_PREVIEW_BYTES);
    while !source.is_char_boundary(end) {
        end -= 1;
    }
    let mut preview = source[declaration.source_range.start..end].to_owned();
    if end < declaration.source_range.end {
        preview.push('…');
    }
    ProjectCommandDefinition {
        path: path.into(),
        line: prefix.bytes().filter(|byte| *byte == b'\n').count() + 1,
        column: prefix[line_start..].encode_utf16().count() + 1,
        preview,
    }
}
fn invalid_path(path: &str) -> ServiceError {
    ServiceError::new("PATH_OUTSIDE_WORKSPACE", path)
}

pub(super) fn clean_path(base: &Path, value: &str) -> Option<PathBuf> {
    if value.is_empty() || value.contains(['\0', '\\', ':']) {
        return None;
    }
    let path = Path::new(value);
    if path.is_absolute() {
        return None;
    }
    let mut result = base.to_path_buf();
    for component in path.components() {
        match component {
            Component::Normal(part) => result.push(part),
            Component::CurDir => {}
            Component::ParentDir => {
                if !result.pop() {
                    return None;
                }
            }
            _ => return None,
        }
    }
    (!result.as_os_str().is_empty()).then_some(result)
}

pub(super) fn validate_contained(root: &Path, relative: &Path) -> Result<(), ServiceError> {
    let full = root.join(relative);
    let mut existing = full.as_path();
    while !existing.exists() {
        existing = existing
            .parent()
            .ok_or_else(|| invalid_path("missing ancestor"))?;
    }
    let canonical = existing.canonicalize()?;
    if !canonical.starts_with(root) {
        return Err(invalid_path("dependency resolves outside workspace"));
    }
    Ok(())
}

pub(super) fn whitespace(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    at
}
pub(super) fn group(text: &str, start: usize, open: u8, close: u8) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&open) {
        return None;
    }
    let mut depth = 1usize;
    let mut at = start + 1;
    while at < bytes.len() && at - start <= MAX_GROUP {
        if bytes[at] == b'\\'
            && bytes
                .get(at + 1)
                .is_some_and(|next| !next.is_ascii_alphabetic())
        {
            at += 2;
            continue;
        }
        if bytes[at] == open {
            depth += 1;
            if depth > 32 {
                return None;
            }
        }
        if bytes[at] == close {
            depth -= 1;
            if depth == 0 {
                return Some((text.get(start + 1..at)?, at + 1));
            }
        }
        at += 1;
    }
    None
}
pub(super) fn command(text: &str, start: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'\\') {
        return None;
    }
    let mut end = start + 1;
    while end < bytes.len() && (bytes[end].is_ascii_alphabetic() || bytes[end] == b'@') {
        end += 1;
    }
    if end == start + 1 || end - start > 129 {
        return None;
    }
    Some((&text[start + 1..end], end))
}
fn declaration_name(text: &str, start: usize, environment: bool) -> Option<(String, usize, usize)> {
    let bytes = text.as_bytes();
    let start = whitespace(bytes, start);
    if bytes.get(start) == Some(&b'{') {
        let (name, end) = group(text, start, b'{', b'}')?;
        let leading = name.trim_start();
        let name_offset = start + 1 + name.len() - leading.len();
        let name = leading.trim_end();
        if environment {
            if name.is_empty()
                || name.len() > 128
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"@*_-".contains(&b))
            {
                return None;
            }
            Some((name.into(), name_offset, end))
        } else {
            let (found, length) = command(name, 0)?;
            (length == name.len()).then(|| (found.into(), name_offset, end))
        }
    } else if !environment {
        let (name, end) = command(text, start)?;
        Some((name.into(), start, end))
    } else {
        None
    }
}

fn ordinary_args(text: &str, mut at: usize) -> (Option<Vec<bool>>, usize) {
    let bytes = text.as_bytes();
    at = whitespace(bytes, at);
    if bytes.get(at) != Some(&b'[') {
        return (Some(vec![]), at);
    }
    let Some((count, end)) = group(text, at, b'[', b']') else {
        return (None, at);
    };
    at = whitespace(bytes, end);
    let count = count.trim().parse::<usize>().ok().filter(|n| *n <= 9);
    let mut optional = false;
    if bytes.get(at) == Some(&b'[') {
        let Some((_, end)) = group(text, at, b'[', b']') else {
            return (None, at);
        };
        optional = true;
        at = whitespace(bytes, end);
    }
    let args = count.and_then(|count| {
        if optional && count == 0 {
            None
        } else {
            Some((0..count).map(|index| !(optional && index == 0)).collect())
        }
    });
    (args, at)
}
fn xparse_args(spec: &str) -> Option<Vec<bool>> {
    let bytes = spec.as_bytes();
    let mut at = 0;
    let mut args = Vec::new();
    while at < bytes.len() {
        if bytes[at].is_ascii_whitespace() {
            at += 1;
            continue;
        }
        match bytes[at] {
            b'm' => {
                args.push(true);
                at += 1;
            }
            b'o' | b's' => {
                args.push(false);
                at += 1;
            }
            b'O' => {
                let (_, end) = group(spec, whitespace(bytes, at + 1), b'{', b'}')?;
                args.push(false);
                at = end;
            }
            _ => return None,
        }
        if args.len() > 9 {
            return None;
        }
    }
    Some(args)
}
fn def_args(text: &str, start: usize) -> (Option<Vec<bool>>, usize) {
    let bytes = text.as_bytes();
    let mut at = start;
    let mut expected = 1u8;
    let mut simple = true;
    while at < bytes.len() && at - start < MAX_GROUP && bytes[at] != b'{' {
        if bytes[at].is_ascii_whitespace() {
            if expected > 1 {
                simple = false;
            }
            at += 1;
            continue;
        }
        if bytes[at] == b'#' && bytes.get(at + 1) == Some(&(b'0' + expected)) && expected <= 9 {
            expected += 1;
            at += 2;
        } else {
            simple = false;
            at += 1;
        }
    }
    (simple.then(|| vec![true; (expected - 1) as usize]), at)
}

pub(super) fn parse_declaration(
    text: &str,
    start: usize,
    name: &str,
    end: usize,
) -> Result<Option<Declaration>, ()> {
    let bytes = text.as_bytes();
    let ordinary = matches!(
        name,
        "newcommand"
            | "renewcommand"
            | "providecommand"
            | "DeclareRobustCommand"
            | "DeclareMathOperator"
            | "newenvironment"
            | "renewenvironment"
    );
    let xparse = matches!(
        name,
        "NewDocumentCommand"
            | "NewExpandableDocumentCommand"
            | "DeclareExpandableDocumentCommand"
            | "RenewDocumentCommand"
            | "ProvideDocumentCommand"
            | "DeclareDocumentCommand"
            | "NewDocumentEnvironment"
            | "RenewDocumentEnvironment"
            | "ProvideDocumentEnvironment"
            | "DeclareDocumentEnvironment"
    );
    let definition = matches!(name, "def" | "gdef" | "edef" | "xdef");
    if !ordinary && !xparse && !definition {
        return Ok(None);
    }
    let environment = name.contains("Environment") || name.ends_with("environment");
    let mut next = whitespace(bytes, end);
    if bytes.get(next) == Some(&b'*') {
        next = whitespace(bytes, next + 1);
    }
    let (declared, name_offset, after_name) = declaration_name(text, next, environment).ok_or(())?;
    let (args, body_at) = if definition {
        def_args(text, after_name)
    } else if xparse {
        let spec_at = whitespace(bytes, after_name);
        match group(text, spec_at, b'{', b'}') {
            Some((spec, end)) => (xparse_args(spec), whitespace(bytes, end)),
            None => (None, spec_at),
        }
    } else if name == "DeclareMathOperator" {
        (Some(vec![]), whitespace(bytes, after_name))
    } else {
        ordinary_args(text, after_name)
    };
    let (_, body_end) = group(text, whitespace(bytes, body_at), b'{', b'}').ok_or(())?;
    let final_end = if environment {
        group(text, whitespace(bytes, body_end), b'{', b'}')
            .ok_or(())?
            .1
    } else {
        body_end
    };
    Ok(Some(Declaration {
        name: declared,
        environment,
        args,
        name_offset,
        source_range: start..final_end,
    }))
}

fn parse_source(source: &str) -> Parsed {
    // Keep byte offsets aligned for definition previews, including skipped Unicode text.
    let text = mask_literal_examples_and_comments(source);
    let bytes = text.as_bytes();
    let mut result = Parsed::default();
    let mut at = 0usize;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        let start = at;
        let Some((name, end)) = command(&text, at) else {
            at = (at + 2).min(bytes.len());
            continue;
        };
        at = end;
        match parse_declaration(&text, start, name, end) {
            Ok(Some(declaration)) => {
                at = declaration.source_range.end;
                result.declarations.push(declaration);
                if result.declarations.len() >= MAX_SYMBOLS {
                    result.partial = true;
                    break;
                }
                continue;
            }
            Err(()) => {
                result.partial = true;
                continue;
            }
            Ok(None) => {}
        }
        let package = matches!(
            name,
            "usepackage"
                | "RequirePackage"
                | "RequirePackageWithOptions"
                | "documentclass"
                | "LoadClass"
                | "LoadClassWithOptions"
        );
        if !package && !matches!(name, "input" | "include" | "import" | "subimport") {
            continue;
        }
        let mut next = whitespace(bytes, at);
        if package && bytes.get(next) == Some(&b'[') {
            if let Some((_, end)) = group(&text, next, b'[', b']') {
                next = whitespace(bytes, end);
            } else {
                result.partial = true;
                continue;
            }
        }
        let (first, end) = if let Some((value, end)) = group(&text, next, b'{', b'}') {
            (value, end)
        } else if !package && !matches!(name, "import" | "subimport") {
            let mut end = next;
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && !b"{}\\%".contains(&bytes[end])
            {
                end += 1;
            }
            if end == next {
                result.partial = true;
                continue;
            }
            (&text[next..end], end)
        } else {
            result.partial = true;
            continue;
        };
        at = end;
        let (directory, value) = if matches!(name, "import" | "subimport") {
            let Some((value, end)) = group(&text, whitespace(bytes, at), b'{', b'}') else {
                result.partial = true;
                continue;
            };
            at = end;
            (first.trim(), value)
        } else {
            ("", first)
        };
        let extension = if matches!(name, "documentclass" | "LoadClass" | "LoadClassWithOptions") {
            "cls"
        } else if package {
            "sty"
        } else {
            "tex"
        };
        for value in value.split(',').map(str::trim) {
            if result.edges.len() >= MAX_EDGES {
                result.partial = true;
                break;
            }
            if value.is_empty()
                || value.contains(['\\', '{', '}', '#'])
                || directory.contains(['\\', '{', '}', '#'])
            {
                result.partial = true;
                continue;
            }
            result.edges.push(Edge {
                directory: directory.into(),
                name: value.into(),
                extension,
                required: !package,
            });
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn buffer(path: &str, text: &str, version: i64) -> CompletionBuffer {
        CompletionBuffer {
            path: path.into(),
            text: text.into(),
            version,
        }
    }

    #[test]
    fn respects_edge_limit_and_tex_control_symbols() {
        let mut source = String::from(r"\\input{not-an-import} \\newcommand{\fake}{x}");
        for n in 0..MAX_EDGES + 30 {
            source.push_str(&format!("\\input{{file{n}}}\n"));
        }
        source.push_str(
            r"\def\spaced#1 #2{#1#2} \newcommand{\row}{one \\} \newcommand{\escaped}{\}more}",
        );
        let parsed = parse_source(&source);
        assert_eq!(parsed.edges.len(), MAX_EDGES);
        assert!(parsed.partial);
        assert!(!parsed.declarations.iter().any(|item| item.name == "fake"));
        assert!(parsed.declarations.iter().any(|item| item.name == "row"));
        assert!(parsed
            .declarations
            .iter()
            .any(|item| item.name == "escaped"));
        assert_eq!(
            parsed
                .declarations
                .iter()
                .find(|item| item.name == "spaced")
                .unwrap()
                .args,
            None
        );
        let malformed = format!(
            "{}\n\\newcommand{{\\after}}{{ok}}",
            "\\lstinline[".repeat(10_000)
        );
        let parsed = parse_source(&malformed);
        assert!(parsed.declarations.iter().any(|item| item.name == "after"));
    }

    #[test]
    fn parses_supported_signatures_and_skips_comments_verbatim_and_definition_bodies() {
        let parsed = parse_source(
            r#"
% \newcommand{\hidden}{bad}
\newcommand{\first}[2][default]{#1 #2 \newcommand{\nested}{bad}}
\renewcommand*\second[2]{#1 #2}
\DeclareRobustCommand{\third}[1]{#1}
\DeclareMathOperator*{\operator}{Op}
\def\simple#1#2{#1 #2}
\gdef\delimited#1/#2{#1 #2}
\NewDocumentCommand{\xparse}{m O{default} m}{#1 #2 #3}
\NewDocumentCommand{\complex}{r()}{#1}
\NewExpandableDocumentCommand{\expandable}{m}{#1}
\DeclareExpandableDocumentCommand{\declaredexpandable}{m}{#1}
\newenvironment{example}[2][default]{#1 #2}{end}
\NewDocumentEnvironment{sample}{m o}{start}{end}
\verb|\newcommand{\fake}{bad}|
\lstinline[style=plain]|\newcommand{\fakeinline}{bad}|
\begin{verbatim}
\newcommand{\fakeblock}{bad}
\end{verbatim}
\begin{verbatim*}
\newcommand{\fakestar}{bad}
\end{verbatim*}
"#,
        );
        let names: Vec<_> = parsed
            .declarations
            .iter()
            .map(|item| item.name.as_str())
            .collect();
        assert_eq!(
            names,
            [
                "first",
                "second",
                "third",
                "operator",
                "simple",
                "delimited",
                "xparse",
                "complex",
                "expandable",
                "declaredexpandable",
                "example",
                "sample"
            ]
        );
        assert_eq!(parsed.declarations[0].args, Some(vec![false, true]));
        assert_eq!(parsed.declarations[4].args, Some(vec![true, true]));
        assert_eq!(parsed.declarations[5].args, None);
        assert_eq!(parsed.declarations[6].args, Some(vec![true, false, true]));
        assert_eq!(parsed.declarations[7].args, None);
        assert!(parsed.declarations[10].environment);
        assert_eq!(parsed.declarations[10].args, Some(vec![false, true]));
    }

    #[test]
    fn finds_exact_definitions_with_original_source_and_utf16_positions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let main = "\\input{chapters}\n\\usepackage{local}\n\\Demo{Hallo}";
        fs::write(root.join("main.tex"), main).unwrap();
        fs::write(root.join("chapters.tex"), r"\newcommand{\old}{disk only}").unwrap();
        fs::write(root.join("local.sty"), r"\def\Demo#1{other #1}").unwrap();
        fs::write(root.join("unrelated.tex"), r"\def\Demo#1{unrelated}").unwrap();
        let before_name = r"🧭 \verb🦊\newcommand{\Demo}{example}🦊 \newcommand{";
        let declaration = "\\newcommand{\\Demo}[1]{\r\n  #1 % Größe\r\n}";
        let edited = format!(
            "% \\newcommand{{\\Demo}}{{comment}}\r\n{before_name}\\Demo}}[1]{{\r\n  #1 % Größe\r\n}}\r\n\\newcommand{{\\demo}}{{different case}}"
        );
        let mut index = ProjectCompletionIndex::default();
        let query = ProjectIndexQuery {
            command_name: Some("Demo"),
            partial: false,
        };
        let result = index
            .scan_query(
                root,
                Some("main.tex"),
                "main.tex",
                &[
                    buffer("main.tex", main, 2),
                    buffer("chapters.tex", &edited, 5),
                ],
                &[],
                query,
            )
            .unwrap();
        assert!(result.symbols.is_empty());
        assert!(!result.partial);
        assert_eq!(result.active_version, 2);
        assert_eq!(
            result.definitions.unwrap(),
            [
                ProjectCommandDefinition {
                    path: "chapters.tex".into(),
                    line: 2,
                    column: before_name.encode_utf16().count() + 1,
                    preview: declaration.into()
                },
                ProjectCommandDefinition {
                    path: "local.sty".into(),
                    line: 1,
                    column: 5,
                    preview: r"\def\Demo#1{other #1}".into()
                },
            ]
        );

        let excluded = index
            .scan_query(
                root,
                Some("main.tex"),
                "main.tex",
                &[buffer("main.tex", main, 2)],
                &["chapters.tex".into()],
                query,
            )
            .unwrap();
        assert!(excluded.partial);
        assert_eq!(excluded.definitions.unwrap().len(), 1);
    }

    #[test]
    fn caps_definition_count_and_preview_on_utf8_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let source =
            format!("\\newcommand{{\\test}}{{{}}}\n", "🧪".repeat(512)).repeat(MAX_DEFINITIONS + 1);
        fs::write(root.join("main.tex"), &source).unwrap();
        let mut index = ProjectCompletionIndex::default();
        let result = index
            .scan_query(
                root,
                None,
                "main.tex",
                &[buffer("main.tex", &source, 2)],
                &[],
                ProjectIndexQuery {
                    command_name: Some("test"),
                    partial: false,
                },
            )
            .unwrap();
        assert!(result.partial);
        let definitions = result.definitions.unwrap();
        assert_eq!(definitions.len(), MAX_DEFINITIONS);
        assert!(definitions
            .iter()
            .all(|definition| definition.preview.ends_with('…')
                && definition.preview.len() <= MAX_DEFINITION_PREVIEW_BYTES + '…'.len_utf8()));
    }

    #[test]
    fn scans_connected_graph_with_unsaved_buffers_and_content_hash_cache() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("chapters/inner")).unwrap();
        let main = "\\input{chapters/part}\n\\usepackage{local}\n\\documentclass{localclass}\n\\newcommand{\\maincmd}{x}";
        fs::write(root.join("main.tex"), main).unwrap();
        fs::write(
            root.join("chapters/part.tex"),
            "\\subimport{inner/}{leaf}\n\\input{../main}",
        )
        .unwrap();
        fs::write(
            root.join("chapters/inner/leaf.tex"),
            "\\input{../../other}\n\\newcommand{\\diskname}{x}",
        )
        .unwrap();
        fs::write(root.join("other.tex"), "\\newcommand{\\othercmd}{x}").unwrap();
        fs::write(root.join("local.sty"), "\\newcommand{\\stylecmd}{x}").unwrap();
        fs::write(root.join("localclass.cls"), "\\newcommand{\\classcmd}{x}").unwrap();
        fs::write(root.join("unrelated.tex"), "\\newcommand{\\unrelated}{x}").unwrap();
        let mut index = ProjectCompletionIndex::default();
        let open = [buffer(
            "chapters/inner/leaf.tex",
            "\\input{../../other}\n\\newcommand{\\unsaved}{x}",
            2,
        )];
        let first = index
            .scan(
                root,
                Some("main.tex"),
                "chapters/inner/leaf.tex",
                &open,
                false,
            )
            .unwrap();
        let names: Vec<_> = first.symbols.iter().map(|s| s.name.as_str()).collect();
        for name in ["maincmd", "unsaved", "othercmd", "stylecmd", "classcmd"] {
            assert!(names.contains(&name), "missing {name}: {names:?}");
        }
        assert!(!names.contains(&"diskname"));
        assert!(!names.contains(&"unrelated"));
        assert_eq!(first.active_version, 2);
        assert!(!first.partial);
        let cached = index.cache[Path::new("other.tex")].parsed.clone();
        let second = index
            .scan(
                root,
                Some("main.tex"),
                "chapters/inner/leaf.tex",
                &open,
                false,
            )
            .unwrap();
        assert_eq!(first.symbols, second.symbols);
        assert!(Arc::ptr_eq(
            &cached,
            &index.cache[Path::new("other.tex")].parsed
        ));
        fs::write(root.join("other.tex"), "\\newcommand{\\othernew}{x}").unwrap();
        let changed = index
            .scan(
                root,
                Some("main.tex"),
                "chapters/inner/leaf.tex",
                &open,
                false,
            )
            .unwrap();
        assert!(changed.symbols.iter().any(|s| s.name == "othernew"));
        assert!(!changed.symbols.iter().any(|s| s.name == "othercmd"));
        assert!(!Arc::ptr_eq(
            &cached,
            &index.cache[Path::new("other.tex")].parsed
        ));
        let mut changed_open = open.to_vec();
        changed_open.push(buffer("other.tex", "\\newcommand{\\unsavedother}{x}", 3));
        let unsaved = index
            .scan(
                root,
                Some("main.tex"),
                "chapters/inner/leaf.tex",
                &changed_open,
                false,
            )
            .unwrap();
        assert!(unsaved
            .symbols
            .iter()
            .any(|symbol| symbol.name == "unsavedother"));
        assert!(!unsaved
            .symbols
            .iter()
            .any(|symbol| symbol.name == "othernew"));
        let omitted = index
            .scan_excluding(
                root,
                Some("main.tex"),
                "chapters/inner/leaf.tex",
                &open,
                &["other.tex".into()],
                true,
            )
            .unwrap();
        assert!(omitted.partial);
        assert!(!omitted
            .symbols
            .iter()
            .any(|symbol| symbol.name == "othernew" || symbol.name == "unsavedother"));
    }

    #[test]
    fn falls_back_to_active_graph_and_rejects_escape_and_invalid_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("main.tex"), "\\newcommand{\\unrelated}{x}").unwrap();
        fs::write(temp.path().join("secret.tex"), "\\newcommand{\\secret}{x}").unwrap();
        let active = "\\input{../secret}\n\\input{missing}\n\\newcommand{\\here}{x}";
        fs::write(root.join("active.tex"), active).unwrap();
        let mut index = ProjectCompletionIndex::default();
        let result = index
            .scan(
                &root,
                Some("main.tex"),
                "active.tex",
                &[buffer("active.tex", active, 1)],
                false,
            )
            .unwrap();
        assert!(result.partial);
        assert_eq!(
            result
                .symbols
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>(),
            ["here"]
        );
        assert_eq!(
            index
                .scan(
                    &root,
                    None,
                    "../secret.tex",
                    &[buffer("../secret.tex", "", 1)],
                    false
                )
                .unwrap_err()
                .code,
            "PATH_OUTSIDE_WORKSPACE"
        );
        assert_eq!(
            index
                .scan(
                    &root,
                    None,
                    "active.tex",
                    &[
                        buffer("active.tex", active, 1),
                        buffer("active.tex", active, 2)
                    ],
                    false
                )
                .unwrap_err()
                .code,
            "COMPLETION_INVALID"
        );
    }

    #[test]
    fn handles_deleted_files_cycles_and_limits_without_unbounded_work() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let main = "\\input{a}\n\\input{deleted}\n\\newcommand{\\ok}{x}";
        fs::write(root.join("main.tex"), main).unwrap();
        fs::write(root.join("a.tex"), "\\input{main}").unwrap();
        let mut index = ProjectCompletionIndex::default();
        let result = index
            .scan(
                root,
                Some("main.tex"),
                "main.tex",
                &[buffer("main.tex", main, 1)],
                false,
            )
            .unwrap();
        assert!(result.partial);
        assert_eq!(result.symbols.len(), 1);
        assert_eq!(result.symbols[0].name, "ok");
        let oversized = "x".repeat(MAX_FILE_BYTES + 1);
        assert_eq!(
            index
                .scan(
                    root,
                    None,
                    "main.tex",
                    &[buffer("main.tex", &oversized, 1)],
                    false
                )
                .unwrap_err()
                .code,
            "COMPLETION_INVALID"
        );
    }
}
