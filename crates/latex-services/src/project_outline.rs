//! A bounded, non-executing outline in literal LaTeX input order.
use crate::{
    dependency_scan::mask_literal_examples_and_comments,
    project_completion::{
        clean_path, command, group, parse_declaration, validate_contained, whitespace,
        CompletionBuffer, MAX_DEPTH, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES,
    },
    ServiceError,
};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_NODES: usize = 2000;
const MAX_INCLUDES: usize = 1024;
const MAX_EVENTS_PER_FILE: usize = MAX_NODES + MAX_INCLUDES;
const MAX_TITLE_CHARS: usize = 180;
const MAX_PATH_BYTES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectOutlineKind {
    Heading,
    File,
    Figure,
    Table,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOutlineNode {
    pub name: String,
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub kind: ProjectOutlineKind,
    pub children: Vec<ProjectOutlineNode>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOutlineResult {
    pub nodes: Vec<ProjectOutlineNode>,
    pub partial: bool,
}

#[derive(Default)]
struct Snapshot<'a> {
    open: HashMap<PathBuf, &'a str>,
    excluded: HashSet<PathBuf>,
}

impl<'a> Snapshot<'a> {
    fn new(
        root: &Path,
        buffers: &'a [CompletionBuffer],
        excluded_paths: &[String],
    ) -> Result<Self, ServiceError> {
        if buffers.len() > MAX_FILES || excluded_paths.len() > MAX_FILES * 4 {
            return Err(ServiceError::new(
                "OUTLINE_LIMIT",
                "Too many outline buffers",
            ));
        }
        let mut snapshot = Self::default();
        let mut bytes = 0usize;
        for buffer in buffers {
            let path = resolve_local(root, &relative_path(&buffer.path)?)?;
            bytes = bytes.saturating_add(buffer.text.len());
            if buffer.text.len() > MAX_FILE_BYTES || bytes > MAX_TOTAL_BYTES {
                return Err(ServiceError::new(
                    "OUTLINE_LIMIT",
                    "Open outline buffers exceed scan byte limits",
                ));
            }
            if buffer.version < 1
                || (path.on_disk && !path.identity.is_file())
                || snapshot.open.insert(path.identity, &buffer.text).is_some()
            {
                return Err(ServiceError::new(
                    "OUTLINE_INVALID",
                    "Invalid outline buffer",
                ));
            }
        }
        for path in excluded_paths {
            let path = resolve_local(root, &relative_path(path)?)?.identity;
            if snapshot.open.contains_key(&path) || !snapshot.excluded.insert(path) {
                return Err(ServiceError::new(
                    "OUTLINE_INVALID",
                    "Invalid omitted buffer",
                ));
            }
        }
        Ok(snapshot)
    }
}

fn relative_path(value: &str) -> Result<PathBuf, ServiceError> {
    if value.len() > MAX_PATH_BYTES {
        return Err(ServiceError::new(
            "OUTLINE_LIMIT",
            "Outline path is too long",
        ));
    }
    if value.chars().any(char::is_control) {
        return Err(ServiceError::new(
            "OUTLINE_INVALID",
            "Outline path contains a control character",
        ));
    }
    clean_path(Path::new(""), value)
        .ok_or_else(|| ServiceError::new("PATH_OUTSIDE_WORKSPACE", value))
}

struct ResolvedPath {
    identity: PathBuf,
    on_disk: bool,
}

fn resolve_local(root: &Path, relative: &Path) -> Result<ResolvedPath, ServiceError> {
    let full = root.join(relative);
    match full.canonicalize() {
        Ok(identity) if identity.starts_with(root) => Ok(ResolvedPath {
            identity,
            on_disk: true,
        }),
        Ok(_) => Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            "Outline source resolves outside the workspace",
        )),
        Err(_) => {
            validate_contained(root, relative)?;
            Ok(ResolvedPath {
                identity: full,
                on_disk: false,
            })
        }
    }
}

pub fn project_outline(
    workspace: &Path,
    main: &str,
    buffers: &[CompletionBuffer],
    excluded_paths: &[String],
    partial: bool,
) -> Result<ProjectOutlineResult, ServiceError> {
    let root = workspace.canonicalize()?;
    let main = relative_path(main)?;
    resolve_local(&root, &main)?;
    let snapshot = Snapshot::new(&root, buffers, excluded_paths)?;
    let mut outline = Outline {
        root: &root,
        main_directory: main.parent().unwrap_or(Path::new("")),
        snapshot,
        active: HashSet::new(),
        files: 0,
        bytes: 0,
        includes: 0,
        node_count: 0,
        hierarchy: Hierarchy::default(),
        partial,
    };
    outline.walk(&main, 0, None);
    Ok(ProjectOutlineResult {
        nodes: outline.hierarchy.finish(),
        partial: outline.partial,
    })
}

#[derive(Default)]
struct Hierarchy {
    roots: Vec<ProjectOutlineNode>,
    headings: Vec<(u8, ProjectOutlineNode)>,
}

impl Hierarchy {
    fn push(&mut self, node: ProjectOutlineNode, level: Option<u8>) {
        if let Some(level) = level {
            while self
                .headings
                .last()
                .is_some_and(|(active, _)| *active >= level)
            {
                self.close_heading();
            }
            self.headings.push((level, node));
        } else {
            self.append(node);
        }
    }

    fn append(&mut self, node: ProjectOutlineNode) {
        match self.headings.last_mut() {
            Some((_, parent)) => parent.children.push(node),
            None => self.roots.push(node),
        }
    }

    fn close_heading(&mut self) {
        if let Some((_, node)) = self.headings.pop() {
            self.append(node);
        }
    }

    fn finish(mut self) -> Vec<ProjectOutlineNode> {
        while !self.headings.is_empty() {
            self.close_heading();
        }
        self.roots
    }
}

struct Outline<'a> {
    root: &'a Path,
    main_directory: &'a Path,
    snapshot: Snapshot<'a>,
    active: HashSet<PathBuf>,
    files: usize,
    bytes: usize,
    includes: usize,
    node_count: usize,
    hierarchy: Hierarchy,
    partial: bool,
}

impl Outline<'_> {
    fn walk(&mut self, path: &Path, depth: usize, import_directory: Option<&Path>) {
        if depth > MAX_DEPTH || self.files >= MAX_FILES || self.node_count >= MAX_NODES {
            self.partial = true;
            return;
        }
        let Ok(resolved) = resolve_local(self.root, path) else {
            self.partial = true;
            return;
        };
        if self.snapshot.excluded.contains(&resolved.identity)
            || !self.active.insert(resolved.identity.clone())
        {
            self.partial = true;
            return;
        }
        self.files += 1;
        if let Some(source) = self.read(&resolved) {
            let target = resolved
                .identity
                .strip_prefix(self.root)
                .ok()
                .filter(|target| {
                    target.to_str().is_some_and(|value| {
                        value.len() <= MAX_PATH_BYTES && !value.chars().any(char::is_control)
                    })
                })
                .unwrap_or(path);
            self.bytes += source.len();
            self.walk_source(path, target, depth, import_directory, &source);
        } else {
            self.partial = true;
        }
        self.active.remove(&resolved.identity);
    }

    fn read(&self, source: &ResolvedPath) -> Option<String> {
        let limit = MAX_FILE_BYTES.min(MAX_TOTAL_BYTES.saturating_sub(self.bytes));
        if let Some(text) = self.snapshot.open.get(&source.identity) {
            return (text.len() <= limit).then(|| text.to_string());
        }
        // A missing path is allowed only as an in-memory buffer. Do not follow a
        // newly created file or link without canonicalizing it first.
        if !source.on_disk || !source.identity.is_file() {
            return None;
        }
        let mut data = Vec::new();
        fs::File::open(&source.identity)
            .ok()?
            .take((limit + 1) as u64)
            .read_to_end(&mut data)
            .ok()?;
        if data.len() > limit {
            return None;
        }
        String::from_utf8(data).ok()
    }

    fn walk_source(
        &mut self,
        path: &Path,
        target: &Path,
        depth: usize,
        import_directory: Option<&Path>,
        source: &str,
    ) {
        let (events, partial) = parse_source(source);
        self.partial |= partial;
        let wire_path = target.to_string_lossy().replace('\\', "/");
        if depth > 0
            && !events
                .iter()
                .any(|event| matches!(event, Event::Symbol(..)))
        {
            let name = target
                .file_name()
                .unwrap_or(target.as_os_str())
                .to_string_lossy();
            self.add(
                &wire_path,
                name.into_owned(),
                (1, 1),
                ProjectOutlineKind::File,
                None,
            );
        }
        let mut position = Position::default();
        for event in events {
            match event {
                Event::Symbol(offset, name, kind, level) => {
                    let location = position.advance(source, offset);
                    self.add(&wire_path, name, location, kind, level);
                }
                Event::Input(input) => {
                    if self.includes >= MAX_INCLUDES {
                        self.partial = true;
                        continue;
                    }
                    self.includes += 1;
                    if let Some((included, child_directory)) =
                        self.resolve(path, import_directory, &input)
                    {
                        self.walk(&included, depth + 1, child_directory.as_deref());
                    } else {
                        self.partial = true;
                    }
                }
            }
        }
    }

    fn resolve(
        &self,
        source: &Path,
        import_directory: Option<&Path>,
        input: &Input,
    ) -> Option<(PathBuf, Option<PathBuf>)> {
        let mut name = PathBuf::from(&input.name);
        if name.extension().is_none() {
            name.set_extension("tex");
        }
        let combined = Path::new(&input.directory).join(name);
        let relative = combined.to_str()?;
        if relative.len() > MAX_PATH_BYTES {
            return None;
        }
        let workspace = Path::new("");
        let main = self.main_directory;
        let parent = source.parent().unwrap_or(workspace);
        // The built-in profiles run from the main document's directory. Import targets
        // add a scoped search directory for their descendants.
        let bases = match input.kind {
            InputKind::Ordinary | InputKind::Subfile => {
                [import_directory.unwrap_or(main), main, parent, workspace]
            }
            InputKind::Import => [main, parent, workspace, workspace],
            InputKind::Subimport => [import_directory.unwrap_or(parent), parent, main, workspace],
        };
        for (index, base) in bases.iter().copied().enumerate() {
            if bases[..index].contains(&base) {
                continue;
            }
            let Some(candidate) = clean_path(base, relative) else {
                continue;
            };
            if candidate.as_os_str().len() > MAX_PATH_BYTES {
                continue;
            }
            let Ok(resolved) = resolve_local(self.root, &candidate) else {
                return None;
            };
            if self.snapshot.excluded.contains(&resolved.identity)
                || self.snapshot.open.contains_key(&resolved.identity)
                || (resolved.on_disk && resolved.identity.is_file())
            {
                let context = match input.kind {
                    InputKind::Ordinary => import_directory.map(Path::to_path_buf),
                    InputKind::Import | InputKind::Subimport => {
                        Some(if input.directory.is_empty() {
                            base.to_path_buf()
                        } else {
                            clean_path(base, &input.directory).unwrap_or_default()
                        })
                    }
                    InputKind::Subfile => candidate.parent().map(Path::to_path_buf),
                };
                return Some((candidate, context));
            }
        }
        None
    }

    fn add(
        &mut self,
        path: &str,
        name: String,
        (line, column): (usize, usize),
        kind: ProjectOutlineKind,
        level: Option<u8>,
    ) {
        if self.node_count >= MAX_NODES {
            self.partial = true;
            return;
        }
        self.node_count += 1;
        self.hierarchy.push(
            ProjectOutlineNode {
                name,
                path: path.into(),
                line,
                column,
                kind,
                children: Vec::new(),
            },
            level,
        );
    }
}

#[derive(Default)]
struct Position {
    previous: usize,
    line: usize,
    column: usize,
}

impl Position {
    fn advance(&mut self, source: &str, offset: usize) -> (usize, usize) {
        for char in source[self.previous..offset].chars() {
            if char == '\n' {
                self.line += 1;
                self.column = 0;
            } else {
                self.column += char.len_utf16();
            }
        }
        self.previous = offset;
        (self.line + 1, self.column + 1)
    }
}

enum Event {
    Symbol(usize, String, ProjectOutlineKind, Option<u8>),
    Input(Input),
}

struct Input {
    kind: InputKind,
    directory: String,
    name: String,
}

#[derive(Clone, Copy)]
enum InputKind {
    Ordinary,
    Import,
    Subimport,
    Subfile,
}

fn input_kind(name: &str) -> Option<InputKind> {
    Some(match name {
        "input" | "include" => InputKind::Ordinary,
        "import" | "inputfrom" | "includefrom" => InputKind::Import,
        "subimport" | "subinputfrom" | "subincludefrom" => InputKind::Subimport,
        "subfile" | "subfileinclude" => InputKind::Subfile,
        _ => return None,
    })
}

fn input_arguments(
    text: &str,
    at: usize,
    kind: InputKind,
    allow_bare: bool,
) -> Option<(Input, usize)> {
    let import = matches!(kind, InputKind::Import | InputKind::Subimport);
    let bytes = text.as_bytes();
    let at = whitespace(bytes, at);
    let at = if import && bytes.get(at) == Some(&b'*') {
        whitespace(bytes, at + 1)
    } else {
        at
    };
    let (first, end) = group(text, at, b'{', b'}').or_else(|| {
        if !allow_bare || bytes.get(at) == Some(&b'{') {
            return None;
        }
        let end = bytes[at..]
            .iter()
            .position(|byte| byte.is_ascii_whitespace() || b"{}\\%".contains(byte))
            .map_or(bytes.len(), |length| at + length);
        text.get(at..end).map(|name| (name, end))
    })?;
    let (directory, path, end) = if import {
        let (path, end) = group(text, whitespace(bytes, end), b'{', b'}')?;
        (first.trim(), path.trim(), end)
    } else {
        ("", first.trim(), end)
    };
    if path.is_empty()
        || path.contains(['\\', '{', '}', '#', '\r', '\n', ':', '\0'])
        || directory.contains(['\\', '{', '}', '#', '\r', '\n', ':', '\0'])
        || path.chars().chain(directory.chars()).any(char::is_control)
        || Path::new(path).has_root()
        || Path::new(directory).has_root()
    {
        return None;
    }
    Some((
        Input {
            kind,
            directory: directory.into(),
            name: path.into(),
        },
        end,
    ))
}

fn heading_level(name: &str) -> Option<u8> {
    Some(match name {
        "part" | "addpart" => 0,
        "chapter" | "addchap" => 1,
        "section" | "addsec" => 2,
        "subsection" => 3,
        "subsubsection" => 4,
        "paragraph" => 5,
        "subparagraph" => 6,
        _ => return None,
    })
}

fn caption_kind(name: &str) -> Option<ProjectOutlineKind> {
    match name.trim() {
        "figure" | "figure*" => Some(ProjectOutlineKind::Figure),
        "table" | "table*" | "longtable" => Some(ProjectOutlineKind::Table),
        _ => None,
    }
}

fn title_argument(text: &str, at: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let mut at = whitespace(bytes, at);
    if bytes.get(at) == Some(&b'*') {
        at = whitespace(bytes, at + 1);
    }
    if bytes.get(at) == Some(&b'[') {
        at = whitespace(bytes, group(text, at, b'[', b']')?.1);
    }
    group(text, at, b'{', b'}')
}

fn display_title(raw: &str) -> String {
    let mut clean = String::new();
    let mut at = 0;
    while at < raw.len() {
        if let Some((name, end)) = command(raw, at) {
            at = end;
            match name {
                "label" | "index" | "glossary" | "footnote" => {
                    if let Some((_, end)) = group(raw, whitespace(raw.as_bytes(), at), b'{', b'}') {
                        at = end;
                    }
                }
                "textbf" | "textit" | "textsf" | "texttt" | "textsc" | "textrm" | "textnormal"
                | "emph" | "underline" | "mbox" | "protect" => {}
                "TeX" | "LaTeX" | "BibTeX" => clean.push_str(name),
                _ => {
                    clean.push('\\');
                    clean.push_str(name);
                }
            }
            continue;
        }
        let ch = raw[at..].chars().next().expect("UTF-8 character");
        at += ch.len_utf8();
        match ch {
            '{' | '}' => {}
            '~' => clean.push(' '),
            '\\' => {
                if let Some(next) = raw[at..].chars().next() {
                    clean.push(next);
                    at += next.len_utf8();
                }
            }
            _ => clean.push(ch),
        }
    }
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = clean.char_indices();
    if let Some((offset, _)) = chars.nth(MAX_TITLE_CHARS) {
        format!("{}…", clean[..offset].trim_end())
    } else {
        clean
    }
}

fn parse_source(source: &str) -> (Vec<Event>, bool) {
    let text = mask_literal_examples_and_comments(source);
    let mut events = Vec::new();
    let mut partial = false;
    let mut floats = Vec::new();
    let mut at = 0;
    while at < text.len() {
        if events.len() >= MAX_EVENTS_PER_FILE {
            partial = true;
            break;
        }
        let start = at;
        if text.as_bytes()[at] != b'\\' {
            at += 1;
            continue;
        }
        let Some((name, end)) = command(&text, at) else {
            at = (at + 2).min(text.len());
            continue;
        };
        at = end;
        match parse_declaration(&text, start, name, end) {
            Ok(Some(declaration)) => {
                at = declaration.source_range.end;
                continue;
            }
            Err(()) => {
                partial = true;
                break;
            }
            Ok(None) => {}
        }
        if let Some(kind) = input_kind(name) {
            if let Some((input, end)) = input_arguments(&text, at, kind, name == "input") {
                events.push(Event::Input(input));
                at = end;
            } else {
                partial = true;
            }
            continue;
        }
        let mut kind = ProjectOutlineKind::Heading;
        let level = heading_level(name);
        match name {
            "begin" | "end" => {
                if let Some((environment, end)) =
                    group(&text, whitespace(text.as_bytes(), at), b'{', b'}')
                {
                    at = end;
                    if name == "end" && environment.trim() == "document" {
                        break;
                    }
                    if let Some(kind) = caption_kind(environment) {
                        if name == "begin" {
                            if floats.len() >= MAX_DEPTH {
                                partial = true;
                                break;
                            }
                            floats.push(kind);
                        } else if floats.last() == Some(&kind) {
                            floats.pop();
                        }
                    }
                }
                continue;
            }
            "endinput" => break,
            "string" => {
                let token = whitespace(text.as_bytes(), at);
                at = command(&text, token).map_or_else(
                    || {
                        text[token..]
                            .chars()
                            .next()
                            .map_or(token, |ch| token + ch.len_utf8())
                    },
                    |(_, end)| end,
                );
                continue;
            }
            "detokenize" => {
                if let Some((_, end)) = group(&text, whitespace(text.as_bytes(), at), b'{', b'}') {
                    at = end;
                }
                continue;
            }
            "caption" => {
                let Some(float) = floats.last() else { continue };
                kind = *float;
            }
            "captionof" => {
                let Some((environment, end)) =
                    group(&text, whitespace(text.as_bytes(), at), b'{', b'}')
                else {
                    continue;
                };
                at = end;
                let Some(float) = caption_kind(environment) else {
                    continue;
                };
                kind = float;
            }
            _ if level.is_none() => continue,
            _ => {}
        }
        if let Some((title, end)) = title_argument(&text, at) {
            at = end;
            let title = display_title(title);
            if !title.is_empty() {
                events.push(Event::Symbol(start, title, kind, level));
            }
        } else {
            partial = true;
        }
    }
    (events, partial)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str, text: &str) {
        let target = root.join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(target, text).unwrap();
    }

    fn buffer(path: &str, text: &str) -> CompletionBuffer {
        CompletionBuffer {
            path: path.into(),
            version: 2,
            text: text.into(),
        }
    }

    #[test]
    fn project_outline_preserves_document_order_and_cross_file_hierarchy() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(
            root,
            "main.tex",
            r"\documentclass{book}
\begin{document}
\part[Short]{Part \textbf{I}}
\input{chapters/first}
\section{After the first file}
\include{chapters/second}
\end{document}
\chapter{Outside the document}",
        );
        write(
            root,
            "chapters/first.tex",
            r"\chapter*{First}
\import{topics/}{method}
\input{resources/text}
\input notes",
        );
        write(
            root,
            "chapters/topics/method.tex",
            r"😀 α\section{Méthod \label{method}}
\subimport*{parts/}{detail}",
        );
        write(
            root,
            "chapters/topics/parts/detail.tex",
            r"\subsection{Detail}",
        );
        write(root, "chapters/notes.tex", "A short note with no heading.");
        write(
            root,
            "resources/text.tex",
            r"\begin{figure*}
\caption[Short]{A \emph{figure}}
\end{figure*}
\captionof{table}{A table}",
        );
        write(
            root,
            "chapters/second.tex",
            r"\addchap{Second}
\section*{Results}",
        );
        let result = project_outline(root, "main.tex", &[], &[], false).unwrap();
        assert!(!result.partial);
        let [part] = result.nodes.as_slice() else {
            panic!("{:?}", result.nodes)
        };
        assert_eq!(
            (part.name.as_str(), part.path.as_str(), part.line),
            ("Part I", "main.tex", 3)
        );
        let [first, second] = part.children.as_slice() else {
            panic!("{:?}", part.children)
        };
        assert_eq!(
            (first.name.as_str(), first.path.as_str()),
            ("First", "chapters/first.tex")
        );
        let [method, next] = first.children.as_slice() else {
            panic!("{:?}", first.children)
        };
        assert_eq!(
            (method.name.as_str(), method.line, method.column),
            ("Méthod", 1, 5)
        );
        let [detail] = method.children.as_slice() else {
            panic!("{:?}", method.children)
        };
        assert_eq!(
            (detail.name.as_str(), detail.path.as_str()),
            ("Detail", "chapters/topics/parts/detail.tex")
        );
        let [figure, table, note] = detail.children.as_slice() else {
            panic!("{:?}", detail.children)
        };
        assert_eq!(
            (
                figure.name.as_str(),
                figure.kind,
                figure.path.as_str(),
                figure.line
            ),
            (
                "A figure",
                ProjectOutlineKind::Figure,
                "resources/text.tex",
                2
            )
        );
        assert_eq!(
            (table.name.as_str(), table.kind),
            ("A table", ProjectOutlineKind::Table)
        );
        assert_eq!(
            (note.name.as_str(), note.kind, note.line, note.column),
            ("notes.tex", ProjectOutlineKind::File, 1, 1)
        );
        assert_eq!(
            (next.name.as_str(), next.path.as_str()),
            ("After the first file", "main.tex")
        );
        assert_eq!(
            (second.name.as_str(), second.children[0].name.as_str()),
            ("Second", "Results")
        );
    }

    #[test]
    fn project_outline_uses_unsaved_sources_and_honors_exclusions() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(root, "doc/main.tex", r"\input{old}");
        write(root, "doc/old.tex", r"\chapter{Old}");
        write(root, "doc/chapter.tex", r"\chapter{Saved}");
        write(root, "doc/hidden.tex", r"\section{Stale and omitted}");
        let buffers = [
            buffer("doc/main.tex", r"\input{chapter}\input{new}\input{hidden}"),
            buffer("doc/chapter.tex", r"\chapter{Unsaved}"),
            buffer("doc/new.tex", r"\section{New content in an unsaved file}"),
        ];
        let result = project_outline(
            root,
            "doc/main.tex",
            &buffers,
            &["doc/hidden.tex".into()],
            false,
        )
        .unwrap();
        assert!(result.partial);
        let [chapter] = result.nodes.as_slice() else {
            panic!("{:?}", result.nodes)
        };
        assert_eq!(chapter.name, "Unsaved");
        let [new] = chapter.children.as_slice() else {
            panic!("{:?}", chapter.children)
        };
        assert_eq!(
            (new.name.as_str(), new.path.as_str()),
            ("New content in an unsaved file", "doc/new.tex")
        );
    }

    #[test]
    fn project_outline_uses_build_directory_or_scoped_import_before_siblings() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(
            root,
            "doc/main.tex",
            r"\input{chapters/ordinary}
\import{chapters/}{nested/imported}
\subfile{chapters/subfile}",
        );
        write(
            root,
            "doc/chapters/ordinary.tex",
            r"\chapter{Ordinary}\input{common}",
        );
        write(
            root,
            "doc/chapters/nested/imported.tex",
            r"\chapter{Imported}\input{common}",
        );
        write(
            root,
            "doc/chapters/subfile.tex",
            r"\chapter{Subfile}\input{common}",
        );
        write(root, "doc/common.tex", r"\section{Build directory}");
        write(
            root,
            "doc/chapters/common.tex",
            r"\section{Import directory}",
        );
        write(root, "doc/chapters/nested/common.tex", r"\section{Sibling}");
        let result = project_outline(root, "doc/main.tex", &[], &[], false).unwrap();
        assert!(!result.partial);
        let [ordinary, imported, subfile] = result.nodes.as_slice() else {
            panic!("{:?}", result.nodes);
        };
        assert_eq!(ordinary.children[0].name, "Build directory");
        assert_eq!(imported.children[0].name, "Import directory");
        assert_eq!(subfile.children[0].name, "Import directory");
    }

    #[test]
    fn project_outline_skips_literal_examples_and_macro_declarations() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(
            root,
            "main.tex",
            r"
% \chapter{Commented} \input{missing}
\\section{Escaped backslash}
\verb|\section{Inline verbatim}|
\lstinline[language=TeX]|\input{missing}|
\begin{minted}{latex}
\section{Displayed example}
\end{minted}
\newcommand{\generated}[1]{\section{Macro body}\input{missing}}
\newenvironment{demo}{\chapter{Entry body}}{\chapter{Exit body}}
\def\example#1{\input{missing}}
\DeclareDocumentCommand{\expand}{m}{\section{Macro in xparse}}
\string\section
\detokenize{\section{Literal argument}}
\section{Visible \TeX{}}
\endinput
\section{Beyond endinput}",
        );
        let result = project_outline(root, "main.tex", &[], &[], false).unwrap();
        assert!(!result.partial);
        assert_eq!(result.nodes.len(), 1);
        assert_eq!(result.nodes[0].name, "Visible TeX");
    }

    #[test]
    fn project_outline_reports_skipped_edges_without_losing_other_sources() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(
            root,
            "main.tex",
            r"\input{chapters/cycle}
\include{missing}
\import{chapters/}{\dynamic}
\input{../outside}
\input{/absolute}
\chapter{Last}",
        );
        write(
            root,
            "chapters/cycle.tex",
            r"\chapter{First}
\input{../main}",
        );
        let result = project_outline(root, "main.tex", &[], &[], false).unwrap();
        assert!(result.partial);
        assert_eq!(
            result
                .nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            ["First", "Last"]
        );
    }

    #[test]
    fn project_outline_checks_snapshot_limits_and_path_ownership() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(root, "main.tex", r"\section{Visible}");
        let scan = |buffers: &[CompletionBuffer], excluded: &[String]| {
            project_outline(root, "main.tex", buffers, excluded, false)
                .expect_err("invalid snapshot")
                .code
        };
        assert_eq!(
            scan(&[buffer("../outside.tex", "")], &[]),
            "PATH_OUTSIDE_WORKSPACE"
        );
        assert_eq!(
            scan(&[buffer("main.tex", "")], &["./main.tex".into()]),
            "OUTLINE_INVALID"
        );
        assert_eq!(
            scan(
                &[CompletionBuffer {
                    version: 0,
                    ..buffer("main.tex", "")
                }],
                &[]
            ),
            "OUTLINE_INVALID"
        );
        let oversized = " ".repeat(MAX_FILE_BYTES + 1);
        assert_eq!(
            scan(&[buffer("main.tex", &oversized)], &[]),
            "OUTLINE_LIMIT"
        );
        let too_many = (0..=MAX_FILES)
            .map(|index| buffer(&format!("{index}.tex"), ""))
            .collect::<Vec<_>>();
        assert_eq!(scan(&too_many, &[]), "OUTLINE_LIMIT");
        let headings = (0..=MAX_NODES)
            .map(|index| format!("\\section{{Section {index}}}\n"))
            .collect::<String>();
        let limited = project_outline(
            root,
            "main.tex",
            &[buffer("main.tex", &headings)],
            &[],
            false,
        )
        .unwrap();
        assert!(limited.partial);
        assert_eq!(limited.nodes.len(), MAX_NODES);
    }

    #[cfg(windows)]
    #[test]
    fn project_outline_matches_windows_snapshot_paths_case_insensitively() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        write(root, "main.tex", r"\input{chapters/INTRO}");
        write(root, "Chapters/intro.tex", r"\section{Disk}");
        let result = project_outline(
            root,
            "main.tex",
            &[buffer("Chapters/intro.tex", r"\section{Open}")],
            &[],
            false,
        )
        .unwrap();
        assert!(!result.partial);
        assert_eq!(result.nodes[0].name, "Open");
        assert_eq!(result.nodes[0].path, "Chapters/intro.tex");
    }

    #[cfg(unix)]
    #[test]
    fn project_outline_rejects_external_symlinks_and_canonical_cycles() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let away = tempfile::tempdir().unwrap();
        write(
            root.path(),
            "main.tex",
            r"\input{alias}\input{escaped}\section{Inside}",
        );
        write(away.path(), "outside.tex", r"\section{Outside}");
        symlink(root.path().join("main.tex"), root.path().join("alias.tex")).unwrap();
        symlink(
            away.path().join("outside.tex"),
            root.path().join("escaped.tex"),
        )
        .unwrap();
        let result = project_outline(root.path(), "main.tex", &[], &[], false).unwrap();
        assert!(result.partial);
        assert_eq!(result.nodes.len(), 1);
        assert_eq!(result.nodes[0].name, "Inside");
    }
}
