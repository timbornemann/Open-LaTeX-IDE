use crate::ServiceError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

const ZOTERO_RESPONSE_LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ZoteroSort {
    #[default]
    Recent,
    Title,
    Creator,
    Year,
}

impl ZoteroSort {
    fn parameters(self) -> &'static str {
        match self {
            Self::Recent => "sort=dateModified&direction=desc",
            Self::Title => "sort=title&direction=asc",
            Self::Creator => "sort=creator&direction=asc",
            Self::Year => "sort=date&direction=desc",
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ZoteroSearch {
    pub query: String,
    pub start: usize,
    pub limit: Option<usize>,
    pub collection_key: Option<String>,
    pub item_type: Option<String>,
    pub sort: ZoteroSort,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItem {
    pub key: String,
    pub title: String,
    pub creators: String,
    pub date: String,
    pub year: String,
    pub item_type: String,
    pub publication: String,
    pub doi: String,
    pub r#abstract: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroCollection {
    pub key: String,
    pub name: String,
    pub parent_key: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroPage<T> {
    pub items: Vec<T>,
    pub total: usize,
    pub next_start: Option<usize>,
}

struct ZoteroResponse {
    body: Vec<u8>,
    total: Option<usize>,
    has_next: bool,
}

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
    pub fn search(&self, request: &ZoteroSearch) -> Result<ZoteroPage<ZoteroItem>, ServiceError> {
        let query = request.query.trim();
        if query.chars().count() > 200 {
            return Err(ServiceError::new("ZOTERO_INVALID_QUERY", "query too long"));
        }
        let endpoint = match request.collection_key.as_deref() {
            Some(key) if valid_zotero_key(key) => {
                format!("/api/users/0/collections/{key}/items/top")
            }
            Some(_) => {
                return Err(ServiceError::new(
                    "ZOTERO_INVALID_QUERY",
                    "invalid collection key",
                ))
            }
            None => "/api/users/0/items/top".to_owned(),
        };
        if request
            .item_type
            .as_deref()
            .is_some_and(|kind| !citable_item_type(kind))
        {
            return Err(ServiceError::new(
                "ZOTERO_INVALID_QUERY",
                "invalid item type",
            ));
        }

        // Apply a positive item-type filter server-side so totals and pages exclude standalone
        // attachments and notes as well as children. The catalog follows the installed Zotero.
        let item_types: Vec<Value> = read_zotero_json(&self.get("/api/itemTypes")?.body)?;
        let allowed_types = item_types
            .iter()
            .filter_map(|item| item.get("itemType")?.as_str())
            .filter(|kind| citable_item_type(kind))
            .take(128)
            .collect::<Vec<_>>();
        let item_filter = match request.item_type.as_deref() {
            Some(kind) if allowed_types.contains(&kind) => kind.to_owned(),
            Some(_) => {
                return Err(ServiceError::new(
                    "ZOTERO_INVALID_QUERY",
                    "unknown item type",
                ))
            }
            None if allowed_types.is_empty() => {
                return Err(ServiceError::new(
                    "ZOTERO_INVALID_RESPONSE",
                    "item type catalog",
                ));
            }
            None => allowed_types.join(" || "),
        };
        let start = request.start;
        let limit = request.limit.unwrap_or(30).clamp(1, 100);
        let q = if query.is_empty() {
            String::new()
        } else {
            format!("&q={}&qmode=titleCreatorYear", percent_encode(query))
        };
        let path = format!(
            "{endpoint}?itemType={}&start={start}&limit={limit}&format=json&{}{q}",
            percent_encode(&item_filter),
            request.sort.parameters()
        );
        self.read_page(&path, start, limit, zotero_item)
    }
    pub fn collections(&self, start: usize) -> Result<ZoteroPage<ZoteroCollection>, ServiceError> {
        const LIMIT: usize = 100;
        let path = format!("/api/users/0/collections?start={start}&limit={LIMIT}&format=json&sort=title&direction=asc");
        self.read_page(&path, start, LIMIT, zotero_collection)
    }
    fn read_page<T>(
        &self,
        path: &str,
        start: usize,
        limit: usize,
        map: impl Fn(&Value) -> Option<T>,
    ) -> Result<ZoteroPage<T>, ServiceError> {
        let response = self.get(path)?;
        let raw: Vec<Value> = read_zotero_json(&response.body)?;
        if raw.len() > limit {
            return Err(ServiceError::new(
                "ZOTERO_INVALID_RESPONSE",
                "page exceeds requested limit",
            ));
        }
        let end = start.saturating_add(raw.len());
        let total = response.total.unwrap_or(end);
        let next_start = (!raw.is_empty() && (response.has_next || end < total)).then_some(end);
        Ok(ZoteroPage {
            items: raw.iter().filter_map(map).collect(),
            total,
            next_start,
        })
    }
    pub fn export(&self, item_key: &str, biblatex: bool) -> Result<String, ServiceError> {
        if !valid_zotero_key(item_key) {
            return Err(ServiceError::new("ZOTERO_INVALID_KEY", "Invalid item key"));
        }
        let format = if biblatex { "biblatex" } else { "bibtex" };
        let data = self.get(&format!("/api/users/0/items/{item_key}?format={format}"))?;
        String::from_utf8(data.body)
            .map_err(|e| ServiceError::new("ZOTERO_INVALID_RESPONSE", e.to_string()))
    }
    fn get(&self, path: &str) -> Result<ZoteroResponse, ServiceError> {
        let unavailable =
            |error: std::io::Error| ServiceError::new("ZOTERO_UNAVAILABLE", error.to_string());
        let mut socket = TcpStream::connect_timeout(&self.address, Duration::from_secs(2))
            .map_err(unavailable)?;
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .map_err(unavailable)?;
        socket
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(unavailable)?;
        socket.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost:23119\r\nZotero-API-Version: 3\r\nAccept: application/json, text/plain\r\nConnection: close\r\n\r\n").as_bytes()).map_err(unavailable)?;
        let mut response = Vec::new();
        socket
            .take(ZOTERO_RESPONSE_LIMIT + 1)
            .read_to_end(&mut response)
            .map_err(unavailable)?;
        if response.len() as u64 > ZOTERO_RESPONSE_LIMIT {
            return Err(ServiceError::new(
                "ZOTERO_INVALID_RESPONSE",
                "response exceeds size limit",
            ));
        }
        let split = response
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "No HTTP headers"))?;
        let header = String::from_utf8_lossy(&response[..split]);
        let mut headers = header.lines();
        let status = headers
            .next()
            .and_then(|line| line.split_ascii_whitespace().nth(1))
            .and_then(|status| status.parse::<u16>().ok())
            .ok_or_else(|| ServiceError::new("ZOTERO_INVALID_RESPONSE", "invalid HTTP status"))?;
        match status {
            200 => {}
            403 => {
                return Err(ServiceError::new(
                    "ZOTERO_API_DISABLED",
                    "Local API returned HTTP 403",
                ))
            }
            _ => {
                return Err(ServiceError::new(
                    "ZOTERO_UNAVAILABLE",
                    format!("Local API returned HTTP {status}"),
                ))
            }
        }
        let mut total = None;
        let mut has_next = false;
        let mut chunked = false;
        let mut content_length: Option<usize> = None;
        for line in headers {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            let value = value.trim();
            if name.eq_ignore_ascii_case("Total-Results") {
                total = value.parse().ok();
            } else if name.eq_ignore_ascii_case("Link") {
                has_next |= value
                    .split(';')
                    .any(|part| part.trim_start().starts_with("rel=\"next\""));
            } else if name.eq_ignore_ascii_case("Transfer-Encoding") {
                chunked = value.eq_ignore_ascii_case("chunked");
            } else if name.eq_ignore_ascii_case("Content-Length") {
                content_length = value.parse().ok();
            }
        }
        let body = &response[split + 4..];
        let body = if chunked {
            decode_chunked(body)?
        } else if content_length.is_some_and(|expected| expected != body.len()) {
            return Err(ServiceError::new(
                "ZOTERO_INVALID_RESPONSE",
                "incomplete HTTP body",
            ));
        } else {
            body.to_vec()
        };
        Ok(ZoteroResponse {
            body,
            total,
            has_next,
        })
    }
}

fn read_zotero_json<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, ServiceError> {
    serde_json::from_slice(body)
        .map_err(|error| ServiceError::new("ZOTERO_INVALID_RESPONSE", error.to_string()))
}

fn valid_zotero_key(key: &str) -> bool {
    (1..=32).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn citable_item_type(kind: &str) -> bool {
    (1..=64).contains(&kind.len())
        && kind.bytes().all(|byte| byte.is_ascii_alphanumeric())
        && !matches!(kind, "attachment" | "note" | "annotation")
}

fn metadata<'a>(data: &'a Value, fields: &[&str]) -> &'a str {
    fields
        .iter()
        .filter_map(|field| data.get(field)?.as_str())
        .map(str::trim)
        .find(|value| !value.is_empty())
        .unwrap_or_default()
}

fn zotero_item(item: &Value) -> Option<ZoteroItem> {
    let data = item.get("data").unwrap_or(item);
    let item_type = data.get("itemType")?.as_str()?;
    if !citable_item_type(item_type) || !metadata(data, &["parentItem"]).is_empty() {
        return None;
    }
    let key = item.get("key").or_else(|| data.get("key"))?.as_str()?;
    if !valid_zotero_key(key) {
        return None;
    }
    let creators = data
        .get("creators")
        .and_then(Value::as_array)
        .map(|people| {
            people
                .iter()
                .filter_map(|person| {
                    let name = metadata(person, &["name"]);
                    if !name.is_empty() {
                        return Some(name.to_owned());
                    }
                    let first = metadata(person, &["firstName"]);
                    let last = metadata(person, &["lastName"]);
                    match (first.is_empty(), last.is_empty()) {
                        (true, true) => None,
                        (false, false) => Some(format!("{first} {last}")),
                        (true, false) => Some(last.to_owned()),
                        (false, true) => Some(first.to_owned()),
                    }
                })
                .take(64)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let date = metadata(data, &["date"]);
    let parsed_date = item
        .pointer("/meta/parsedDate")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let year = [parsed_date, date]
        .into_iter()
        .flat_map(|value| value.split(|character: char| !character.is_ascii_digit()))
        .find(|value| value.len() == 4 && *value != "0000")
        .unwrap_or_default();
    Some(ZoteroItem {
        key: key.to_owned(),
        title: metadata(data, &["title", "shortTitle"]).to_owned(),
        creators,
        date: date.to_owned(),
        year: year.to_owned(),
        item_type: item_type.to_owned(),
        publication: metadata(
            data,
            &[
                "publicationTitle",
                "proceedingsTitle",
                "bookTitle",
                "conferenceName",
                "publisher",
                "university",
                "institution",
                "websiteTitle",
                "repository",
                "blogTitle",
                "forumTitle",
                "programTitle",
                "seriesTitle",
            ],
        )
        .to_owned(),
        doi: metadata(data, &["DOI"]).to_owned(),
        r#abstract: metadata(data, &["abstractNote"])
            .chars()
            .take(8000)
            .collect(),
    })
}

fn zotero_collection(item: &Value) -> Option<ZoteroCollection> {
    let data = item.get("data").unwrap_or(item);
    let key = item.get("key").or_else(|| data.get("key"))?.as_str()?;
    if !valid_zotero_key(key) {
        return None;
    }
    let name = metadata(data, &["name"]);
    let parent_key = data
        .get("parentCollection")
        .and_then(Value::as_str)
        .filter(|parent| valid_zotero_key(parent) && *parent != key)
        .map(str::to_owned);
    Some(ZoteroCollection {
        key: key.to_owned(),
        name: name.to_owned(),
        parent_key,
    })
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
        if input.get(size..size + 2) != Some(b"\r\n") {
            return Err(ServiceError::new(
                "ZOTERO_INVALID_RESPONSE",
                "Bad chunk delimiter",
            ));
        }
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
