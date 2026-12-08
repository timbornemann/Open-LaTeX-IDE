use crate::ServiceError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_FILES: usize = 128;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_DEPTH: usize = 16;
const MAX_DEPENDENCIES: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedProjectFile {
    pub relative_path: PathBuf,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteralDependency {
    pub file: String,
    pub source: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyScan {
    pub sources: Vec<ScannedProjectFile>,
    pub dependencies: Vec<LiteralDependency>,
    pub dynamic_references_skipped: bool,
}

struct Scanner {
    workspace: PathBuf,
    build_directory: PathBuf,
    visited: HashSet<PathBuf>,
    dependencies_seen: HashSet<(String, PathBuf)>,
    scan: DependencyScan,
    bytes: usize,
}

pub fn discover_literal_dependencies(
    workspace: &Path,
    main: &Path,
) -> Result<DependencyScan, ServiceError> {
    if main.is_absolute() {
        return Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            "Main document must be workspace-relative",
        ));
    }
    let workspace = workspace.canonicalize().map_err(ServiceError::from)?;
    let mut scanner = Scanner {
        workspace: workspace.clone(),
        build_directory: workspace.clone(),
        visited: HashSet::new(),
        dependencies_seen: HashSet::new(),
        scan: DependencyScan {
            sources: Vec::new(),
            dependencies: Vec::new(),
            dynamic_references_skipped: false,
        },
        bytes: 0,
    };
    let main = scanner
        .local_file(&workspace, main)?
        .ok_or_else(|| ServiceError::new("PACKAGE_SCAN_FAILED", "Main document is missing"))?;
    scanner.build_directory = main.parent().unwrap_or(&workspace).to_path_buf();
    if let Err(error) = scanner.walk(main, 0) {
        if error.code != "PACKAGE_SCAN_LIMIT" {
            return Err(error);
        }
        scanner.scan.dynamic_references_skipped = true;
    }
    Ok(scanner.scan)
}

impl Scanner {
    fn local_file(&self, base: &Path, relative: &Path) -> Result<Option<PathBuf>, ServiceError> {
        if relative.is_absolute() {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                "Absolute project dependency path",
            ));
        }
        let candidate = base.join(relative);
        if !candidate.is_file() {
            return Ok(None);
        }
        let path = candidate.canonicalize().map_err(ServiceError::from)?;
        if !path.starts_with(&self.workspace) {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                "Project dependency resolves outside the workspace",
            ));
        }
        Ok(Some(path))
    }

    fn local_named_file(
        &self,
        source: &Path,
        relative: &Path,
    ) -> Result<Option<PathBuf>, ServiceError> {
        // The built-in TeX process reads plain relative names from the main document's directory.
        let directories = [
            self.build_directory.as_path(),
            source.parent().unwrap_or(&self.workspace),
            &self.workspace,
        ];
        for (index, directory) in directories.iter().enumerate() {
            if directories[..index].contains(directory) {
                continue;
            }
            if let Some(path) = self.local_file(directory, relative)? {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    fn add_dependency(&mut self, file: String, source: &Path) -> Result<(), ServiceError> {
        let relative = source
            .strip_prefix(&self.workspace)
            .map_err(|_| ServiceError::new("PATH_OUTSIDE_WORKSPACE", "Source escaped workspace"))?
            .to_path_buf();
        if self
            .dependencies_seen
            .insert((file.clone(), relative.clone()))
        {
            if self.scan.dependencies.len() >= MAX_DEPENDENCIES {
                return Err(scan_limit("Too many literal TeX dependencies"));
            }
            self.scan.dependencies.push(LiteralDependency {
                file,
                source: relative,
            });
        }
        Ok(())
    }

    fn walk(&mut self, path: PathBuf, depth: usize) -> Result<(), ServiceError> {
        if !self.visited.insert(path.clone()) {
            return Ok(());
        }
        if depth > MAX_DEPTH || self.scan.sources.len() >= MAX_FILES {
            return Err(scan_limit("Project dependency traversal limit reached"));
        }
        let mut bytes = Vec::new();
        fs::File::open(&path)?
            .take((MAX_FILE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX_FILE_BYTES || bytes.len() > MAX_TOTAL_BYTES.saturating_sub(self.bytes)
        {
            return Err(scan_limit(
                "Project dependency source exceeds scan byte limit",
            ));
        }
        self.bytes += bytes.len();
        let relative = path
            .strip_prefix(&self.workspace)
            .map_err(|_| ServiceError::new("PATH_OUTSIDE_WORKSPACE", "Source escaped workspace"))?
            .to_path_buf();
        self.scan.sources.push(ScannedProjectFile {
            relative_path: relative,
            sha256: format!("{:x}", Sha256::digest(&bytes)),
        });
        let text = String::from_utf8_lossy(&bytes);
        let text = strip_tex_comments(&mask_literal_examples(&text));
        let mut offset = 0;
        while let Some((command, options, argument, end)) =
            next_literal_command(&text, offset, &mut self.scan.dynamic_references_skipped)
        {
            offset = end;
            let argument = argument.trim();
            match command {
                "input" | "include" => {
                    if argument.is_empty()
                        || argument.contains('\\')
                        || argument.contains(['{', '}'])
                    {
                        self.scan.dynamic_references_skipped = true;
                        continue;
                    }
                    let mut name = PathBuf::from(argument);
                    if name.extension().is_none() {
                        name.set_extension("tex");
                    }
                    if !matches!(
                        name.extension().and_then(|ext| ext.to_str()),
                        Some("tex" | "sty" | "cls")
                    ) {
                        self.scan.dynamic_references_skipped = true;
                        continue;
                    }
                    if let Some(local) = self.local_named_file(&path, &name)? {
                        self.walk(local, depth + 1)?;
                    } else {
                        self.scan.dynamic_references_skipped = true;
                    }
                }
                "documentclass" | "LoadClass" | "LoadClassWithOptions" => {
                    self.package_list(&path, argument, "cls", depth)?;
                }
                "usepackage" | "RequirePackage" | "RequirePackageWithOptions" => {
                    self.package_list(&path, argument, "sty", depth)?;
                    if argument.split(',').any(|name| name.trim() == "babel") {
                        self.babel_options(&path, options.as_deref().unwrap_or_default())?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn package_list(
        &mut self,
        source: &Path,
        names: &str,
        extension: &str,
        depth: usize,
    ) -> Result<(), ServiceError> {
        for name in names.split(',').map(str::trim) {
            if !valid_tex_name(name) {
                self.scan.dynamic_references_skipped = true;
                continue;
            }
            let file = format!("{name}.{extension}");
            if let Some(local) = self.local_named_file(source, Path::new(&file))? {
                self.walk(local, depth + 1)?;
            } else {
                self.add_dependency(file, source)?;
            }
        }
        Ok(())
    }

    fn babel_options(&mut self, source: &Path, options: &str) -> Result<(), ServiceError> {
        for option in options.split(',').map(str::trim) {
            let language = if let Some((key, value)) = option.split_once('=') {
                if key.trim() != "main" {
                    continue;
                }
                value.trim()
            } else {
                option
            };
            if matches!(
                language,
                "" | "shorthands" | "noconfigs" | "silent" | "safe" | "math" | "bidi"
            ) {
                continue;
            }
            if !valid_tex_name(language) || language.chars().any(|c| c.is_ascii_digit()) {
                self.scan.dynamic_references_skipped = true;
                continue;
            }
            self.add_dependency(format!("{language}.ldf"), source)?;
        }
        Ok(())
    }
}

fn valid_tex_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && name != "."
        && name != ".."
}

fn scan_limit(detail: &str) -> ServiceError {
    ServiceError::new("PACKAGE_SCAN_LIMIT", detail)
}

pub fn has_literal_document_class(text: &str) -> bool {
    if !text.contains("\\documentclass") {
        return false;
    }
    let text = strip_tex_comments(&mask_literal_examples(text));
    let mut offset = 0;
    let mut incomplete = false;
    while let Some((command, _, argument, end)) =
        next_literal_command(&text, offset, &mut incomplete)
    {
        if command == "documentclass" && !argument.trim().is_empty() {
            return true;
        }
        offset = end;
    }
    false
}

pub(crate) fn strip_tex_comments(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let mut backslashes = 0;
        let mut comment = false;
        for character in line.chars() {
            if character == '%' && backslashes % 2 == 0 {
                comment = true;
                break;
            }
            output.push(character);
            backslashes = if character == '\\' {
                backslashes + 1
            } else {
                0
            };
        }
        if comment && line.ends_with('\n') {
            output.push('\n');
        }
    }
    output
}

pub(crate) fn mask_literal_examples(text: &str) -> String {
    mask_tex_regions(text, false)
}

pub(crate) fn mask_literal_examples_and_comments(text: &str) -> String {
    mask_tex_regions(text, true)
}

fn mask_tex_regions(text: &str, mask_comments: bool) -> String {
    let mut output = text.as_bytes().to_vec();
    let bytes = text.as_bytes();
    let mut cursor = 0;
    while cursor < bytes.len() {
        if bytes[cursor] == b'%' {
            let mut previous = cursor;
            let mut backslashes = 0;
            while previous > 0 && bytes[previous - 1] == b'\\' {
                previous -= 1;
                backslashes += 1;
            }
            if backslashes % 2 == 0 {
                let start = cursor;
                while cursor < bytes.len() && bytes[cursor] != b'\n' {
                    cursor += 1;
                }
                if mask_comments {
                    output[start..cursor].fill(b' ');
                }
                continue;
            }
        }
        if bytes[cursor] != b'\\' {
            cursor += 1;
            continue;
        }
        if bytes.get(cursor + 1) == Some(&b'\\') {
            cursor += 2;
            continue;
        }
        let start = cursor;
        let inline = if bytes[start..].starts_with(b"\\verb") {
            Some(start + 5)
        } else if bytes[start..].starts_with(b"\\lstinline") {
            Some(start + 10)
        } else {
            None
        };
        let end = if let Some(mut delimiter) = inline {
            if bytes.get(delimiter) == Some(&b'*') {
                delimiter += 1;
            }
            let mut malformed = None;
            if bytes[start..].starts_with(b"\\lstinline") && bytes.get(delimiter) == Some(&b'[') {
                if let Some(offset) = bytes[delimiter + 1..]
                    .iter()
                    .position(|c| *c == b']' || *c == b'\n')
                {
                    if bytes[delimiter + 1 + offset] == b']' {
                        delimiter += offset + 2;
                    } else {
                        malformed = Some(delimiter + 1 + offset);
                    }
                } else {
                    malformed = Some(bytes.len());
                }
            }
            if malformed.is_some() {
                malformed
            } else {
                text[delimiter..]
                    .chars()
                    .next()
                    .filter(|marker| !marker.is_ascii_alphabetic() && *marker != '\n')
                    .map(|marker| {
                        let body = delimiter + marker.len_utf8();
                        text[body..]
                            .char_indices()
                            .find(|(_, character)| *character == marker || *character == '\n')
                            .map_or(bytes.len(), |(offset, character)| {
                                body + offset + usize::from(character != '\n') * marker.len_utf8()
                            })
                    })
            }
        } else {
            literal_environment_end(text, start)
        };
        if let Some(end) = end {
            for byte in &mut output[start..end] {
                if *byte != b'\n' {
                    *byte = b' ';
                }
            }
            cursor = end;
        } else {
            cursor += 1;
        }
    }
    String::from_utf8(output).expect("masked UTF-8")
}

fn literal_environment_end(text: &str, start: usize) -> Option<usize> {
    let mut rest = text[start..].strip_prefix("\\begin")?;
    loop {
        rest = rest.trim_start_matches(|character: char| character.is_ascii_whitespace());
        if !rest.starts_with('%') {
            break;
        }
        rest = rest.split_once('\n')?.1;
    }
    let (name, body) = rest.strip_prefix('{')?.split_once('}')?;
    if !matches!(
        name,
        "verbatim" | "verbatim*" | "Verbatim" | "Verbatim*" | "lstlisting" | "minted" | "comment"
    ) {
        return None;
    }
    let finish = format!("\\end{{{name}}}");
    Some(body.find(&finish).map_or(text.len(), |offset| {
        text.len() - body.len() + offset + finish.len()
    }))
}

fn next_literal_command<'a>(
    text: &'a str,
    from: usize,
    incomplete: &mut bool,
) -> Option<(&'a str, Option<String>, String, usize)> {
    let bytes = text.as_bytes();
    let mut cursor = from;
    while cursor < bytes.len() {
        if bytes[cursor] != b'\\' {
            cursor += 1;
            continue;
        }
        let start = cursor + 1;
        if bytes.get(start) == Some(&b'\\') {
            cursor = start + 1;
            continue;
        }
        cursor = start;
        while cursor < bytes.len() && bytes[cursor].is_ascii_alphabetic() {
            cursor += 1;
        }
        let command = &text[start..cursor];
        if !matches!(
            command,
            "input"
                | "include"
                | "documentclass"
                | "LoadClass"
                | "LoadClassWithOptions"
                | "usepackage"
                | "RequirePackage"
                | "RequirePackageWithOptions"
        ) {
            continue;
        }
        let mut after = cursor;
        while after < bytes.len() && bytes[after].is_ascii_whitespace() {
            after += 1;
        }
        let options = if bytes.get(after) == Some(&b'[') {
            let Some((value, end)) = parse_group(text, after, b'[', b']') else {
                *incomplete = true;
                continue;
            };
            after = end;
            while after < bytes.len() && bytes[after].is_ascii_whitespace() {
                after += 1;
            }
            Some(value)
        } else {
            None
        };
        if bytes.get(after) != Some(&b'{') {
            *incomplete = true;
            continue;
        }
        let Some((argument, end)) = parse_group(text, after, b'{', b'}') else {
            *incomplete = true;
            continue;
        };
        return Some((command, options, argument, end));
    }
    None
}

fn parse_group(text: &str, start: usize, open: u8, close: u8) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut depth = 0;
    for (index, byte) in bytes
        .iter()
        .enumerate()
        .take(bytes.len().min(start + 4096))
        .skip(start)
    {
        if *byte == open {
            depth += 1;
        } else if *byte == close {
            depth -= 1;
            if depth == 0 {
                return Some((text.get(start + 1..index)?.to_owned(), index + 1));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_sanitized_multifile_project_without_comments_or_local_packages() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("sections")).unwrap();
        fs::write(
            temp.path().join("main.tex"),
            r"\documentclass{article}
\usepackage{inputenc,fontenc}
\usepackage[main=ngerman,shorthands=off]{babel}
\usepackage{lmodern,microtype,geometry,localstyle}
% \usepackage{commented}
\input{sections/intro}
\begin{document}Example\end{document}
",
        )
        .unwrap();
        fs::write(
            temp.path().join("localstyle.sty"),
            "\\RequirePackage{enumitem,needspace}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("sections/intro.tex"),
            "Text % \\usepackage{hidden}\n",
        )
        .unwrap();
        let scan = discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap();
        let names: Vec<_> = scan
            .dependencies
            .iter()
            .map(|item| item.file.as_str())
            .collect();
        assert_eq!(
            names,
            [
                "article.cls",
                "inputenc.sty",
                "fontenc.sty",
                "babel.sty",
                "ngerman.ldf",
                "lmodern.sty",
                "microtype.sty",
                "geometry.sty",
                "enumitem.sty",
                "needspace.sty"
            ]
        );
        assert_eq!(scan.sources.len(), 3);
        assert!(!scan.dynamic_references_skipped);
        assert_eq!(
            scan,
            discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap()
        );
        fs::write(
            temp.path().join("localstyle.sty"),
            "\\RequirePackage{enumitem}\n",
        )
        .unwrap();
        assert_ne!(
            scan,
            discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap()
        );
    }

    #[test]
    fn dynamic_and_oversize_sources_are_reported_as_incomplete() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("main.tex"),
            "\\usepackage{known,\\dynamic}\n",
        )
        .unwrap();
        let scan = discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap();
        assert!(scan.dynamic_references_skipped);
        assert!(scan
            .dependencies
            .iter()
            .any(|item| item.file == "known.sty"));
        fs::write(temp.path().join("main.tex"), "x".repeat(MAX_FILE_BYTES + 1)).unwrap();
        let scan = discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap();
        assert!(scan.dynamic_references_skipped);
        assert!(scan.sources.is_empty());
    }

    #[test]
    fn malformed_literal_marks_scan_incomplete_and_keeps_later_known_names() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("main.tex"),
            "\\usepackage[unterminated\n\\usepackage{known}\n",
        )
        .unwrap();
        let scan = discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap();
        assert!(scan.dynamic_references_skipped);
        assert!(scan
            .dependencies
            .iter()
            .any(|item| item.file == "known.sty"));
    }

    #[test]
    fn rejects_existing_dependency_outside_workspace() {
        let parent = tempfile::tempdir().unwrap();
        let workspace = parent.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::write(parent.path().join("outside.tex"), "external").unwrap();
        fs::write(workspace.join("main.tex"), "\\input{../outside}\n").unwrap();
        assert_eq!(
            discover_literal_dependencies(&workspace, Path::new("main.tex"))
                .unwrap_err()
                .code,
            "PATH_OUTSIDE_WORKSPACE"
        );
    }

    #[test]
    fn nested_dependency_paths_prefer_the_main_document_directory() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("book/chapters")).unwrap();
        for (file, content) in [
            ("book/main.tex", r"\input{chapters/intro}"),
            ("book/chapters/intro.tex", r"\input{shared}"),
            ("book/shared.tex", r"\usepackage{selectedpackage}"),
            ("book/chapters/shared.tex", r"\usepackage{siblingpackage}"),
            ("shared.tex", r"\usepackage{rootpackage}"),
        ] {
            fs::write(temp.path().join(file), content).unwrap();
        }

        let scan = discover_literal_dependencies(temp.path(), Path::new("book/main.tex")).unwrap();
        assert_eq!(
            scan.dependencies,
            [LiteralDependency {
                file: "selectedpackage.sty".into(),
                source: PathBuf::from("book").join("shared.tex"),
            }]
        );
    }

    #[test]
    fn literal_examples_do_not_become_package_proposals() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("main.tex"),
            r"\documentclass{article}
\verb|\usepackage{fakeverb}|
\verb|%| \usepackage{afterverb}
% \begin{verbatim}
\begin{verbatim}
\usepackage{fakeblock}
\end{verbatim}
\begin {verbatim}
\usepackage{fakeblockwithspace}
\end{verbatim}
\begin% comment before the environment argument
 {verbatim}
\usepackage{fakeblockwithcomment}
\end{verbatim}
\usepackage{realpackage}
",
        )
        .unwrap();
        let scan = discover_literal_dependencies(temp.path(), Path::new("main.tex")).unwrap();
        let files: Vec<_> = scan
            .dependencies
            .iter()
            .map(|item| item.file.as_str())
            .collect();
        assert_eq!(files, ["article.cls", "afterverb.sty", "realpackage.sty"]);
    }
}
