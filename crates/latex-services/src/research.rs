use crate::ServiceError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

pub struct ZoteroClient {
    address: SocketAddr,
}
impl Default for ZoteroClient {
    fn default() -> Self {
        Self {
            address: "127.0.0.1:23119".parse().unwrap(),
        }
    }
}
impl ZoteroClient {
    /// The address override is intended only for a local test fixture; production uses Default.
    pub fn local_fixture(port: u16) -> Self {
        Self {
            address: SocketAddr::from(([127, 0, 0, 1], port)),
        }
    }
    pub fn search(&self, query: &str, start: usize, limit: usize) -> Result<Value, ServiceError> {
        let path = format!(
            "/api/users/0/items?q={}&start={start}&limit={}&format=json",
            percent_encode(query),
            limit.min(100)
        );
        serde_json::from_slice(&self.get(&path)?)
            .map_err(|e| ServiceError::new("ZOTERO_INVALID_RESPONSE", e.to_string()))
    }
    pub fn export(&self, item_key: &str, biblatex: bool) -> Result<String, ServiceError> {
        if item_key.is_empty() || !item_key.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(ServiceError::new("ZOTERO_INVALID_KEY", "Invalid item key"));
        }
        let format = if biblatex { "biblatex" } else { "bibtex" };
        let data = self.get(&format!("/api/users/0/items/{item_key}?format={format}"))?;
        String::from_utf8(data)
            .map_err(|e| ServiceError::new("ZOTERO_INVALID_RESPONSE", e.to_string()))
    }
    fn get(&self, path: &str) -> Result<Vec<u8>, ServiceError> {
        let mut socket = TcpStream::connect_timeout(&self.address, Duration::from_secs(2))
            .map_err(|e| ServiceError::new("ZOTERO_UNAVAILABLE", e.to_string()))?;
        socket.set_read_timeout(Some(Duration::from_secs(5)))?;
        socket.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost:23119\r\nAccept: application/json, text/plain\r\nConnection: close\r\n\r\n").as_bytes())?;
        let mut response = Vec::new();
        socket.take(8 * 1024 * 1024).read_to_end(&mut response)?;
        let split = response
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "No HTTP headers"))?;
        let header = String::from_utf8_lossy(&response[..split]);
        let status = header.lines().next().unwrap_or_default();
        if !status.contains(" 200 ") {
            return Err(ServiceError::new("ZOTERO_UNAVAILABLE", status.to_owned()));
        }
        if header
            .to_ascii_lowercase()
            .contains("transfer-encoding: chunked")
        {
            return decode_chunked(&response[split + 4..]);
        }
        Ok(response[split + 4..].to_vec())
    }
}
fn percent_encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, ServiceError> {
    let mut output = Vec::new();
    loop {
        let end = input
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "Bad chunk"))?;
        let size_text = std::str::from_utf8(&input[..end])
            .map_err(|e| ServiceError::new("ZOTERO_INVALID_RESPONSE", e.to_string()))?;
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or(""), 16)
            .map_err(|e| ServiceError::new("ZOTERO_INVALID_RESPONSE", e.to_string()))?;
        if size == 0 {
            return Ok(output);
        }
        input = input
            .get(end + 2..)
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "Bad chunk"))?;
        let data = input
            .get(..size)
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "Short chunk"))?;
        output.extend_from_slice(data);
        input = input
            .get(size + 2..)
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "Bad chunk delimiter"))?;
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AssistantKind {
    Index,
    Glossary,
    Nomenclature,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProposedEdit {
    pub relative_path: String,
    pub before: String,
    pub after: String,
    pub reason: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssistantPlan {
    pub edits: Vec<ProposedEdit>,
    pub build_steps: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssistantInput {
    pub kind: AssistantKind,
    pub relative_path: String,
    pub source: String,
    pub entry_key: String,
    pub entry_name: String,
    pub description: String,
    pub latexmkrc: Option<String>,
}

pub fn plan_assistant_with_input(input: AssistantInput) -> Result<AssistantPlan, ServiceError> {
    if input.entry_key.is_empty()
        || !input
            .entry_key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_:-".contains(c))
    {
        return Err(ServiceError::new(
            "ASSISTANT_INVALID_ENTRY",
            "Entry key must use letters, numbers, _, :, or -",
        ));
    }
    if input.entry_name.contains(['{', '}', '\\']) || input.description.contains(['{', '}', '\\']) {
        return Err(ServiceError::new(
            "ASSISTANT_INVALID_ENTRY",
            "Entry text contains TeX control characters; edit the diff manually",
        ));
    }
    let kind = input.kind;
    let replacement = match kind {
        AssistantKind::Index => format!("\\index{{{}}}", input.entry_name),
        AssistantKind::Glossary => format!(
            "\\newglossaryentry{{{}}}{{name={{{}}},description={{{}}}}}\n\\gls{{{}}}",
            input.entry_key, input.entry_name, input.description, input.entry_key
        ),
        AssistantKind::Nomenclature => format!(
            "\\nomenclature{{${}$}}{{{}}}",
            input.entry_name, input.description
        ),
    };
    let mut plan = plan_assistant_entry(kind, &input.relative_path, &input.source, &replacement)?;
    let rc_before = input.latexmkrc.unwrap_or_default();
    let begin = "# BEGIN Open-LaTeX-IDE assistant";
    let mut unmanaged = rc_before.clone();
    while let Some(start) = unmanaged.find(begin) {
        let tail = &unmanaged[start..];
        let Some(end) = tail.find("# END Open-LaTeX-IDE assistant\n") else {
            return Err(ServiceError::new(
                "ASSISTANT_UNSUPPORTED",
                "Incomplete managed latexmk rule requires manual review",
            ));
        };
        unmanaged.replace_range(
            start..start + end + "# END Open-LaTeX-IDE assistant\n".len(),
            "",
        );
    }
    if unmanaged.contains("add_cus_dep") || unmanaged.contains("$makeindex") {
        return Err(ServiceError::new(
            "ASSISTANT_UNSUPPORTED",
            "Existing latexmk custom rules require manual merge",
        ));
    }
    let block = match kind {
        AssistantKind::Index => "# Standard latexmk makeindex rule handles .idx to .ind.\n$makeindex = 'makeindex %O -o %D %S';\n",
        AssistantKind::Glossary => "add_cus_dep('glo', 'gls', 0, 'oli_makeglossaries');\nsub oli_makeglossaries { my ($base_name, $path) = fileparse($_[0]); return system('makeglossaries', '-d', $path, $base_name); }\npush @generated_exts, 'glo', 'gls', 'glg';\n",
        AssistantKind::Nomenclature => "add_cus_dep('nlo', 'nls', 0, 'oli_makenomenclature');\nsub oli_makenomenclature { my $base = $_[0]; return system('makeindex', '-s', 'nomencl.ist', '-t', \"$base.nlg\", '-o', \"$base.nls\", \"$base.nlo\"); }\npush @generated_exts, 'nlo', 'nls', 'nlg';\n",
    };
    let mut rc_after = rc_before.clone();
    if !rc_after.is_empty() && !rc_after.ends_with('\n') {
        rc_after.push('\n');
    }
    if !rc_before.contains(&format!("{begin} ({:?})\n", kind)) {
        rc_after.push_str(&format!(
            "{begin} ({:?})\n{block}# END Open-LaTeX-IDE assistant\n",
            kind
        ));
        plan.edits.push(ProposedEdit {
            relative_path: ".latexmkrc".into(),
            before: rc_before,
            after: rc_after,
            reason: "Review executable build dependency; running this file requires project trust"
                .into(),
        });
        plan.warnings.push("The .latexmkrc edit is executable Perl and requires renewed project trust after application.".into());
    }
    Ok(plan)
}

/// Calculates a reviewable edit. The host applies it transactionally with file-revision checks.
pub fn plan_assistant(
    kind: AssistantKind,
    relative_path: &str,
    source: &str,
) -> Result<AssistantPlan, ServiceError> {
    let entry = match kind {
        AssistantKind::Index => "\\index{term}",
        AssistantKind::Glossary => {
            "\\newglossaryentry{term}{name={term},description={Description}}\n\\gls{term}"
        }
        AssistantKind::Nomenclature => "\\nomenclature{$x$}{Description}",
    };
    plan_assistant_entry(kind, relative_path, source, entry)
}

fn plan_assistant_entry(
    kind: AssistantKind,
    relative_path: &str,
    source: &str,
    entry: &str,
) -> Result<AssistantPlan, ServiceError> {
    let marker = "\\begin{document}";
    let active = uncommented_tex(source);
    let Some(at) = active.find(marker) else {
        return Err(ServiceError::new(
            "ASSISTANT_UNSUPPORTED",
            "No standard document preamble",
        ));
    };
    let (package, setup, print, steps) = match kind {
        AssistantKind::Index => ("makeidx", "\\makeindex", "\\printindex", vec!["makeindex"]),
        AssistantKind::Glossary => (
            "glossaries",
            "\\makeglossaries",
            "\\printglossaries",
            vec!["makeglossaries"],
        ),
        AssistantKind::Nomenclature => (
            "nomencl",
            "\\makenomenclature",
            "\\printnomenclature",
            vec!["makeindex -s nomencl.ist -t <job>.nlg -o <job>.nls <job>.nlo"],
        ),
    };
    let has_package = active.contains(&format!("\\usepackage{{{package}}}"));
    let has_setup = active.contains(setup);
    if has_package != has_setup {
        return Err(ServiceError::new(
            "ASSISTANT_UNSUPPORTED",
            "Partial package setup needs manual review",
        ));
    }
    let mut after = String::new();
    after.push_str(&source[..at]);
    if !has_package {
        after.push_str(&format!("\\usepackage{{{package}}}\n{setup}\n"));
    }
    after.push_str(&source[at..]);
    let end = "\\end{document}";
    let active_after = uncommented_tex(&after);
    let Some(end_at) = active_after.rfind(end) else {
        return Err(ServiceError::new(
            "ASSISTANT_UNSUPPORTED",
            "No standard document end",
        ));
    };
    let existing_print = active_after.find(print);
    let at = existing_print.unwrap_or(end_at);
    let print = if existing_print.is_some() { "" } else { print };
    after.insert_str(
        at,
        &format!("\n% Review and customize this example.\n{entry}\n{print}\n"),
    );
    Ok(AssistantPlan {
        edits: vec![ProposedEdit {
            relative_path: relative_path.into(),
            before: source.into(),
            after,
            reason: format!("Set up {package}"),
        }],
        build_steps: steps.into_iter().map(str::to_owned).collect(),
        warnings: vec!["Review package compatibility and build tooling before applying.".into()],
    })
}

fn uncommented_tex(source: &str) -> String {
    let mut bytes = source.as_bytes().to_vec();
    let mut comment = false;
    let mut slashes = 0usize;
    for byte in &mut bytes {
        if *byte == b'\n' {
            comment = false;
            slashes = 0;
            continue;
        }
        if comment {
            *byte = b' ';
            continue;
        }
        if *byte == b'%' && slashes.is_multiple_of(2) {
            comment = true;
            *byte = b' ';
            slashes = 0;
            continue;
        }
        if *byte == b'\\' {
            slashes += 1;
        } else {
            slashes = 0;
        }
    }
    String::from_utf8(bytes).unwrap_or_default()
}

pub fn citation_key_exists(bibliography: &str, key: &str) -> bool {
    let mut rest = bibliography;
    while let Some(at) = rest.find('@') {
        rest = &rest[at + 1..];
        let kind_len = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_alphabetic())
            .count();
        if kind_len == 0 {
            continue;
        }
        let kind = &rest[..kind_len];
        rest = rest[kind_len..].trim_start();
        if !rest.starts_with(['{', '(']) {
            continue;
        }
        rest = rest[1..].trim_start();
        if kind.eq_ignore_ascii_case("comment")
            || kind.eq_ignore_ascii_case("string")
            || kind.eq_ignore_ascii_case("preamble")
        {
            continue;
        }
        let end = rest.find([',', '\n', '\r', '}', ')']).unwrap_or(rest.len());
        if rest[..end].trim() == key {
            return true;
        }
    }
    false
}
