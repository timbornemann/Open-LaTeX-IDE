use crate::{
    error::{AppError, AppResult},
    workspace::{
        atomic_create, atomic_write, read_bounded, regular_entry, Workspace, MAX_DOCUMENT_BYTES,
    },
};
use latex_services::PdfEngine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

static USER_SETTINGS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TRUST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static RESUME_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const PDF_ENGINE_HEADER_BYTES: usize = 64 * 1024;
const PDF_ENGINE_HEADER_LINES: usize = 64;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PdfEngineMode {
    Auto,
    Manual,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PdfEngineSource {
    Directive,
    Project,
    Default,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct PdfEngineResolution {
    pub engine: PdfEngine,
    pub source: PdfEngineSource,
}

pub fn pdf_engine_name(engine: PdfEngine) -> &'static str {
    match engine {
        PdfEngine::Pdflatex => "pdflatex",
        PdfEngine::Xelatex => "xelatex",
        PdfEngine::Lualatex => "lualatex",
    }
}

fn parse_pdf_engine(name: &str) -> Option<PdfEngine> {
    [PdfEngine::Pdflatex, PdfEngine::Xelatex, PdfEngine::Lualatex]
        .into_iter()
        .find(|engine| name == pdf_engine_name(*engine))
}

fn tex_program_directive(source: &str) -> Option<PdfEngine> {
    for line in source
        .trim_start_matches('\u{feff}')
        .lines()
        .take(PDF_ENGINE_HEADER_LINES)
    {
        let line = line.trim_start();
        if line.is_empty() {
            continue;
        }
        let Some(comment) = line.strip_prefix('%') else {
            break;
        };
        let Some((key, value)) = comment.split_once('=') else {
            continue;
        };
        let mut words = key.split_ascii_whitespace();
        if words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("!tex"))
            && words
                .next()
                .is_some_and(|word| word.eq_ignore_ascii_case("program"))
            && words.next().is_none()
        {
            if let Some(engine) = parse_pdf_engine(&value.trim().to_ascii_lowercase()) {
                return Some(engine);
            }
        }
    }
    None
}

fn read_tex_program_directive(ws: &Workspace, relative: &str) -> Option<PdfEngine> {
    let path = ws.resolve(relative).ok()?;
    if !path.is_file() {
        return None;
    }
    let mut header = Vec::new();
    fs::File::open(path)
        .ok()?
        .take((PDF_ENGINE_HEADER_BYTES + 1) as u64)
        .read_to_end(&mut header)
        .ok()?;
    if header.len() > PDF_ENGINE_HEADER_BYTES {
        let last_line = header[..PDF_ENGINE_HEADER_BYTES]
            .iter()
            .rposition(|byte| *byte == b'\n')?;
        header.truncate(last_line + 1);
    }
    tex_program_directive(&String::from_utf8_lossy(&header))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProfile {
    pub id: String,
    pub target: String,
    pub executable: String,
    pub args: Vec<String>,
    pub working_directory: String,
    pub environment: HashMap<String, String>,
    pub output_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfig {
    pub schema_version: u32,
    pub main_document: Option<String>,
    pub bibliography_file: Option<String>,
    pub document_language: String,
    pub pdf_profile: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_engine_mode: Option<PdfEngineMode>,
    pub html_profile: Value,
    pub custom_profiles: Vec<CustomProfile>,
    pub output_directory: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for ProjectConfig {
    fn default() -> Self {
        Self {
            schema_version: 1,
            main_document: None,
            bibliography_file: None,
            document_language: "auto".into(),
            pdf_profile: serde_json::json!({"kind":"latexmk","engine":"pdflatex"}),
            pdf_engine_mode: Some(PdfEngineMode::Auto),
            html_profile: serde_json::json!({"kind":"make4ht"}),
            custom_profiles: vec![],
            output_directory: None,
            extra: Map::new(),
        }
    }
}

impl ProjectConfig {
    pub fn configured_pdf_engine(&self) -> Option<PdfEngine> {
        if self.pdf_profile.get("kind")?.as_str()? != "latexmk" {
            return None;
        }
        parse_pdf_engine(self.pdf_profile.get("engine")?.as_str()?)
    }

    pub fn resolve_pdf_engine(
        &self,
        ws: &Workspace,
        main_document: Option<&str>,
    ) -> Option<PdfEngineResolution> {
        let engine = self.configured_pdf_engine()?;
        let automatic = match self.pdf_engine_mode {
            Some(PdfEngineMode::Auto) => true,
            Some(PdfEngineMode::Manual) => false,
            // Older projects persisted the generated pdfLaTeX default as a profile.
            None => engine == PdfEngine::Pdflatex,
        };
        if !automatic {
            return Some(PdfEngineResolution {
                engine,
                source: PdfEngineSource::Project,
            });
        }
        if let Some(engine) = main_document.and_then(|path| read_tex_program_directive(ws, path)) {
            return Some(PdfEngineResolution {
                engine,
                source: PdfEngineSource::Directive,
            });
        }
        Some(PdfEngineResolution {
            engine,
            source: PdfEngineSource::Default,
        })
    }

    pub fn validate(&self, ws: &Workspace) -> AppResult<()> {
        if self.schema_version != 1 {
            return Err(AppError::new("CONFIG_INVALID", "unsupported schemaVersion"));
        }
        for path in [
            self.main_document.as_deref(),
            self.bibliography_file.as_deref(),
            self.output_directory.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            ws.resolve(path)
                .map_err(|e| AppError::new("CONFIG_INVALID", e.detail.unwrap_or_default()))?;
        }
        if self.document_language.len() > 32 || self.document_language.is_empty() {
            return Err(AppError::new("CONFIG_INVALID", "documentLanguage"));
        }
        let pdf_kind = self
            .pdf_profile
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !match pdf_kind {
            "latexmk" => self.configured_pdf_engine().is_some(),
            "custom" => self.pdf_profile.get("id").and_then(Value::as_str).is_some(),
            _ => false,
        } {
            return Err(AppError::new("CONFIG_INVALID", "pdfProfile"));
        }
        let html_kind = self
            .html_profile
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !match html_kind {
            "make4ht" => true,
            "custom" => self
                .html_profile
                .get("id")
                .and_then(Value::as_str)
                .is_some(),
            _ => false,
        } {
            return Err(AppError::new("CONFIG_INVALID", "htmlProfile"));
        }
        let mut ids = std::collections::HashSet::new();
        for p in &self.custom_profiles {
            if p.id.is_empty()
                || !ids.insert(&p.id)
                || !["pdf", "html"].contains(&p.target.as_str())
                || p.executable.is_empty()
                || p.args.len() > 64
                || p.environment.len() > 64
            {
                return Err(AppError::new("CONFIG_INVALID", "customProfiles"));
            }
            if p.working_directory != "." {
                ws.resolve(&p.working_directory)?;
            }
            ws.resolve(&p.output_path)?;
        }
        if pdf_kind == "custom"
            && !self.custom_profiles.iter().any(|p| {
                p.target == "pdf"
                    && Some(p.id.as_str()) == self.pdf_profile.get("id").and_then(Value::as_str)
            })
        {
            return Err(AppError::new(
                "CONFIG_INVALID",
                "unknown PDF custom profile",
            ));
        }
        if html_kind == "custom"
            && !self.custom_profiles.iter().any(|p| {
                p.target == "html"
                    && Some(p.id.as_str()) == self.html_profile.get("id").and_then(Value::as_str)
            })
        {
            return Err(AppError::new(
                "CONFIG_INVALID",
                "unknown HTML custom profile",
            ));
        }
        Ok(())
    }
}

pub fn project_path(ws: &Workspace) -> AppResult<PathBuf> {
    ws.resolve(".open-latex-ide/project.json")
}

const PROJECT_README: &str = "\
# Open LaTeX IDE

Write, build, and preview LaTeX documents with Open LaTeX IDE, a free, open-source desktop editor.

[Open LaTeX IDE on GitHub](https://github.com/timbornemann/Open-LaTeX-IDE)
";

pub(crate) fn ensure_project_readme(ws: &Workspace) -> AppResult<()> {
    let directory = ws.resolve(".open-latex-ide")?;
    fs::create_dir_all(&directory)?;
    let metadata = directory.symlink_metadata()?;
    if !metadata.is_dir() || !regular_entry(&metadata) {
        return Err(AppError::new("UNSUPPORTED_ENTRY", ".open-latex-ide"));
    }

    let path = ws.resolve(".open-latex-ide/README.md")?;
    match path.symlink_metadata() {
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    match atomic_create(&path, PROJECT_README.as_bytes()) {
        Err(error) if error.code == "ALREADY_EXISTS" => Ok(()),
        result => result,
    }
}

pub fn get_project(ws: &Workspace) -> AppResult<ProjectConfig> {
    let path = project_path(ws)?;
    if !path.exists() {
        return Ok(ProjectConfig::default());
    }
    let bytes = read_bounded(&path, 1024 * 1024)?;
    let config: ProjectConfig = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::new("CONFIG_INVALID", e.to_string()))?;
    config.validate(ws)?;
    Ok(config)
}

pub fn set_project(ws: &Workspace, mut config: ProjectConfig) -> AppResult<ProjectConfig> {
    config.validate(ws)?;
    let path = project_path(ws)?;
    if path.exists() {
        if let Ok(old) = get_project(ws) {
            for (key, value) in old.extra {
                config.extra.entry(key).or_insert(value);
            }
        } else {
            return Err(AppError::new(
                "CONFIG_INVALID",
                "existing project.json must be repaired",
            ));
        }
    }
    let parent = ws.resolve(".open-latex-ide")?;
    fs::create_dir_all(parent)?;
    let gitignore = ws.resolve(".open-latex-ide/.gitignore")?;
    if !gitignore.exists() {
        atomic_write(&gitignore, b"/build/\n")?;
    }
    let path = project_path(ws)?;
    let encoded = serde_json::to_vec_pretty(&config)
        .map_err(|e| AppError::new("CONFIG_INVALID", e.to_string()))?;
    if encoded.len() > 1024 * 1024 {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            "project config exceeds 1 MiB",
        ));
    }
    atomic_write(&path, &encoded)?;
    Ok(config)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSettings {
    #[serde(default)]
    pub settings_revision: String,
    pub schema_version: u32,
    pub language: String,
    pub appearance: String,
    pub accent: String,
    pub auto_save: bool,
    pub preview_mode: String,
    pub preview_idle_ms: u32,
    pub preview_interval_seconds: u32,
    pub package_install_mode: String,
    pub format_on_save: bool,
    #[serde(default = "default_restore_last_workspace")]
    pub restore_last_workspace: bool,
    pub tex_bin_path: Option<String>,
    pub selected_theme: Option<String>,
    #[serde(default = "default_editor_font_size")]
    pub editor_font_size: u8,
    #[serde(default = "default_editor_line_wrapping")]
    pub editor_line_wrapping: bool,
    #[serde(default = "default_density")]
    pub density: String,
    #[serde(default)]
    pub layout: LayoutSettings,
    #[serde(default)]
    pub keybindings: HashMap<String, String>,
    #[serde(default)]
    pub personal_dictionary: HashMap<String, Vec<String>>,
    #[serde(default)]
    pub workspace_sessions: HashMap<String, WorkspaceSession>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSettings {
    pub sidebar_width: f64,
    #[serde(default)]
    pub sidebar_collapsed: bool,
    pub work_split: f64,
    pub panel_height: f64,
    pub bottom_open: bool,
    pub sidebar: String,
    pub bottom: String,
    pub right_tab: String,
}
fn default_editor_font_size() -> u8 {
    14
}
fn default_editor_line_wrapping() -> bool {
    true
}
fn default_density() -> String {
    "comfortable".into()
}
fn default_restore_last_workspace() -> bool {
    true
}
impl Default for LayoutSettings {
    fn default() -> Self {
        Self {
            sidebar_width: 19.0,
            sidebar_collapsed: false,
            work_split: 55.0,
            panel_height: 72.0,
            bottom_open: false,
            sidebar: "explorer".into(),
            bottom: "problems".into(),
            right_tab: "pdf".into(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSession {
    #[serde(default)]
    pub tabs: Vec<String>,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default)]
    pub split_tabs: Vec<String>,
    #[serde(default)]
    pub split_active: Option<String>,
    #[serde(default)]
    pub groups: Vec<EditorGroup>,
    #[serde(default)]
    pub active_group: String,
    #[serde(default)]
    pub group_sizes: Vec<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub explorer_pins: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorGroup {
    pub id: String,
    pub tabs: Vec<GroupTab>,
    pub active: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupTab {
    pub kind: String,
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
}

impl Default for UserSettings {
    fn default() -> Self {
        Self {
            settings_revision: String::new(),
            schema_version: 1,
            language: "en".into(),
            appearance: "system".into(),
            accent: "#4E5B66".into(),
            auto_save: true,
            preview_mode: "idle".into(),
            preview_idle_ms: 1200,
            preview_interval_seconds: 30,
            package_install_mode: "confirm".into(),
            format_on_save: false,
            restore_last_workspace: true,
            tex_bin_path: None,
            selected_theme: None,
            editor_font_size: default_editor_font_size(),
            editor_line_wrapping: default_editor_line_wrapping(),
            density: default_density(),
            layout: LayoutSettings::default(),
            keybindings: HashMap::new(),
            personal_dictionary: HashMap::new(),
            workspace_sessions: HashMap::new(),
            extra: Map::new(),
        }
    }
}

impl UserSettings {
    pub fn validate(&self) -> AppResult<()> {
        if self.schema_version != 1
            || !["de", "en"].contains(&self.language.as_str())
            || !["system", "light", "dark"].contains(&self.appearance.as_str())
            || !["idle", "save", "interval", "manual"].contains(&self.preview_mode.as_str())
            || !["confirm", "automatic", "never"].contains(&self.package_install_mode.as_str())
            || !(250..=30000).contains(&self.preview_idle_ms)
            || !(5..=3600).contains(&self.preview_interval_seconds)
            || !(11..=24).contains(&self.editor_font_size)
            || !["comfortable", "compact"].contains(&self.density.as_str())
            || !valid_color(&self.accent)
        {
            return Err(AppError::new("SETTINGS_INVALID", "invalid user settings"));
        }
        if !(15.0..=85.0).contains(&self.layout.sidebar_width)
            || !(15.0..=85.0).contains(&self.layout.work_split)
            || !(15.0..=85.0).contains(&self.layout.panel_height)
            || !["explorer", "search", "outline"].contains(&self.layout.sidebar.as_str())
            || !["problems", "log", "terminal"].contains(&self.layout.bottom.as_str())
            || !["pdf", "html"].contains(&self.layout.right_tab.as_str())
            || self.keybindings.len() > 100
            || self.workspace_sessions.len() > 50
        {
            return Err(AppError::new("SETTINGS_INVALID", "layout or keybindings"));
        }
        for (command, chord) in &self.keybindings {
            if command.len() > 100
                || chord.len() > 100
                || !chord
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || " +-_".contains(c))
            {
                return Err(AppError::new("SETTINGS_INVALID", "invalid keybinding"));
            }
        }
        if self
            .personal_dictionary
            .values()
            .map(Vec::len)
            .sum::<usize>()
            > 5000
        {
            return Err(AppError::new("SETTINGS_INVALID", "personal dictionary"));
        }
        for (language, words) in &self.personal_dictionary {
            if !["en-US", "en-GB", "de-DE", "de-AT", "de-CH"].contains(&language.as_str())
                || words.iter().any(|word| {
                    word.is_empty() || word.len() > 128 || word.chars().any(char::is_control)
                })
            {
                return Err(AppError::new("SETTINGS_INVALID", "personal dictionary"));
            }
        }
        for (id, session) in &self.workspace_sessions {
            if id.len() > 128
                || session.tabs.len() > 100
                || session.split_tabs.len() > 100
                || session
                    .tabs
                    .iter()
                    .chain(&session.split_tabs)
                    .any(|tab| tab.len() > 512)
                || session
                    .explorer_pins
                    .iter()
                    .any(|path| path.len() > 512 || !relative_session_path(path))
            {
                return Err(AppError::new("SETTINGS_INVALID", "workspace session"));
            }
            if session.groups.len() > 4
                || session.group_sizes.len() != session.groups.len()
                || session.group_sizes.iter().any(|size| !size.is_finite())
                || (session.groups.len() == 1 && session.group_sizes != [100.0])
                || (session.groups.len() > 1
                    && (session
                        .group_sizes
                        .iter()
                        .any(|size| !(10.0..=90.0).contains(size))
                        || (session.group_sizes.iter().sum::<f64>() - 100.0).abs() > 0.1))
            {
                return Err(AppError::new("SETTINGS_INVALID", "workspace group layout"));
            }
            let mut group_ids = std::collections::HashSet::new();
            for group in &session.groups {
                if group.id.is_empty()
                    || group.id.len() > 64
                    || !group_ids.insert(&group.id)
                    || group.tabs.len() > 100
                    || group
                        .active
                        .as_ref()
                        .is_some_and(|active| active.len() > 512)
                {
                    return Err(AppError::new("SETTINGS_INVALID", "workspace group"));
                }
                for tab in &group.tabs {
                    if !["source", "pdf", "html", "asset"].contains(&tab.kind.as_str())
                        || tab.path.as_ref().is_some_and(|path| path.len() > 512)
                        || (["source", "asset"].contains(&tab.kind.as_str())
                            && tab
                                .path
                                .as_ref()
                                .is_none_or(|path| !relative_session_path(path)))
                    {
                        return Err(AppError::new("SETTINGS_INVALID", "workspace group tab"));
                    }
                }
            }
            if !session.groups.is_empty() && !group_ids.contains(&session.active_group) {
                return Err(AppError::new("SETTINGS_INVALID", "active group"));
            }
        }
        Ok(())
    }
}

fn relative_session_path(path: &str) -> bool {
    !path.contains(['\\', '\0'])
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".." && !part.contains(':'))
}

pub fn app_data() -> AppResult<PathBuf> {
    let base = dirs::data_local_dir()
        .ok_or_else(|| AppError::new("IO_ERROR", "local app data unavailable"))?;
    Ok(base.join("Open-LaTeX-IDE"))
}

pub fn recent_workspaces() -> AppResult<Vec<String>> {
    let file = app_data()?.join("recent.json");
    if !file.exists() {
        return Ok(vec![]);
    }
    serde_json::from_slice(&fs::read(file)?)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))
}
pub fn record_recent(root: &std::path::Path) -> AppResult<()> {
    let path = root.canonicalize()?.to_string_lossy().into_owned();
    let mut recent = recent_workspaces().unwrap_or_default();
    recent.retain(|old| old != &path);
    recent.insert(0, path);
    recent.truncate(30);
    let file = app_data()?.join("recent.json");
    fs::create_dir_all(file.parent().unwrap())?;
    atomic_write(
        &file,
        serde_json::to_string_pretty(&recent)
            .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))?
            .as_bytes(),
    )
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResumeState {
    schema_version: u32,
    last_workspace: Option<String>,
}

fn read_resume_at(
    path: &std::path::Path,
    recent_path: &std::path::Path,
) -> AppResult<Option<String>> {
    let _guard = RESUME_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "resume lock"))?;
    if !path.exists() {
        let recent: Vec<String> = if recent_path.exists() {
            serde_json::from_slice(&read_bounded(recent_path, 64 * 1024)?)
                .map_err(|e| AppError::new("RESUME_INVALID", e.to_string()))?
        } else {
            Vec::new()
        };
        let selected = recent.into_iter().next();
        validate_resume_target(selected.as_deref())?;
        write_resume_unlocked(path, selected.as_deref())?;
        return Ok(selected);
    }
    let data = read_bounded(path, 64 * 1024)?;
    let state: ResumeState = serde_json::from_slice(&data)
        .map_err(|e| AppError::new("RESUME_INVALID", e.to_string()))?;
    if state.schema_version != 1 {
        return Err(AppError::new("RESUME_INVALID", "unsupported schemaVersion"));
    }
    validate_resume_target(state.last_workspace.as_deref())?;
    Ok(state.last_workspace)
}

fn validate_resume_target(root: Option<&str>) -> AppResult<()> {
    if root.is_some_and(|root| {
        root.is_empty() || root.contains('\0') || !std::path::Path::new(root).is_absolute()
    }) {
        return Err(AppError::new(
            "RESUME_INVALID",
            "resume target must be an absolute folder",
        ));
    }
    Ok(())
}

fn write_resume_unlocked(path: &std::path::Path, root: Option<&str>) -> AppResult<()> {
    fs::create_dir_all(
        path.parent()
            .ok_or_else(|| AppError::new("IO_ERROR", "resume parent"))?,
    )?;
    let state = ResumeState {
        schema_version: 1,
        last_workspace: root.map(str::to_owned),
    };
    atomic_write(
        path,
        &serde_json::to_vec_pretty(&state)
            .map_err(|e| AppError::new("RESUME_INVALID", e.to_string()))?,
    )
}

fn startup_resume_target_at(
    settings: &UserSettings,
    explicit_open: bool,
    resume_path: &std::path::Path,
    recent_path: &std::path::Path,
) -> AppResult<Option<PathBuf>> {
    if !settings.restore_last_workspace || explicit_open {
        return Ok(None);
    }
    let Some(root) = read_resume_at(resume_path, recent_path)? else {
        return Ok(None);
    };
    let path = PathBuf::from(root);
    let canonical = path
        .canonicalize()
        .map_err(|e| AppError::new("RESUME_UNAVAILABLE", e.to_string()))?;
    if !canonical.is_dir() {
        return Err(AppError::new(
            "RESUME_UNAVAILABLE",
            canonical.display().to_string(),
        ));
    }
    fs::read_dir(&canonical).map_err(|e| AppError::new("RESUME_UNAVAILABLE", e.to_string()))?;
    Ok(Some(canonical))
}

pub fn startup_resume_target(
    settings: &UserSettings,
    explicit_open: bool,
) -> AppResult<Option<PathBuf>> {
    let data = app_data()?;
    startup_resume_target_at(
        settings,
        explicit_open,
        &data.join("resume.json"),
        &data.join("recent.json"),
    )
}

pub fn record_resume(root: Option<&std::path::Path>) -> AppResult<()> {
    let _guard = RESUME_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "resume lock"))?;
    let data = app_data()?;
    let canonical = root
        .map(|root| {
            root.canonicalize()
                .map(|path| path.to_string_lossy().into_owned())
        })
        .transpose()?;
    write_resume_unlocked(&data.join("resume.json"), canonical.as_deref())
}

pub fn read_user() -> AppResult<UserSettings> {
    read_user_at(&app_data()?.join("settings.json"))
}

fn read_user_at(path: &std::path::Path) -> AppResult<UserSettings> {
    if !path.exists() {
        return Ok(UserSettings {
            settings_revision: "absent".into(),
            ..Default::default()
        });
    }
    let bytes = read_bounded(path, 1024 * 1024)?;
    let mut settings: UserSettings = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))?;
    settings.validate()?;
    settings.settings_revision = blake3::hash(&bytes).to_hex().to_string();
    Ok(settings)
}

pub fn write_user(mut settings: UserSettings) -> AppResult<UserSettings> {
    write_user_at(&app_data()?.join("settings.json"), &mut settings)
}

fn write_user_at(path: &std::path::Path, settings: &mut UserSettings) -> AppResult<UserSettings> {
    let _guard = USER_SETTINGS_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "settings lock"))?;
    settings.validate()?;
    let old = read_user_at(path)?;
    ensure_settings_revision(settings, &old)?;
    for (key, value) in old.extra {
        settings.extra.entry(key).or_insert(value);
    }
    let dir = path
        .parent()
        .ok_or_else(|| AppError::new("IO_ERROR", "settings path has no parent"))?;
    fs::create_dir_all(dir)?;
    let mut stored = serde_json::to_value(&settings)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))?;
    stored.as_object_mut().unwrap().remove("settingsRevision");
    let encoded = serde_json::to_vec_pretty(&stored)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))?;
    if encoded.len() > 1024 * 1024 {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            "user settings exceeds 1 MiB",
        ));
    }
    atomic_write(path, &encoded)?;
    settings.settings_revision = blake3::hash(&encoded).to_hex().to_string();
    Ok(settings.clone())
}

fn ensure_settings_revision(incoming: &UserSettings, current: &UserSettings) -> AppResult<()> {
    if incoming.settings_revision != current.settings_revision {
        Err(AppError::new(
            "SETTINGS_CONFLICT",
            "settings changed in another window",
        ))
    } else {
        Ok(())
    }
}

#[derive(Default, Serialize, Deserialize)]
struct TrustData {
    #[serde(default, deserialize_with = "deserialize_trust_grants")]
    grants: HashMap<String, Vec<String>>,
}

fn deserialize_trust_grants<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<HashMap<String, Vec<String>>, D::Error> {
    let raw = HashMap::<String, Value>::deserialize(deserializer)?;
    let mut grants = HashMap::new();
    for (workspace, value) in raw {
        let values = match value {
            Value::String(one) => vec![one],
            Value::Array(many) => many
                .into_iter()
                .map(|item| {
                    item.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| serde::de::Error::custom("invalid trust fingerprint"))
                })
                .collect::<Result<Vec<_>, D::Error>>()?,
            _ => return Err(serde::de::Error::custom("invalid trust data")),
        };
        if values.len() > 32
            || values.iter().any(|fingerprint| {
                fingerprint.len() != 64 || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(serde::de::Error::custom("invalid trust fingerprint"));
        }
        grants.insert(workspace, values);
    }
    if grants.len() > 1000 {
        return Err(serde::de::Error::custom("too many trusted workspaces"));
    }
    Ok(grants)
}

fn trust_path() -> AppResult<PathBuf> {
    Ok(app_data()?.join("trust.json"))
}
fn read_trust() -> AppResult<TrustData> {
    let path = trust_path()?;
    if !path.exists() {
        return Ok(TrustData::default());
    }
    serde_json::from_slice(&read_bounded(&path, 1024 * 1024)?)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))
}
pub fn project_trusted(ws: &Workspace, fingerprint: &str) -> AppResult<bool> {
    Ok(read_trust()?
        .grants
        .get(&ws.id)
        .is_some_and(|saved| saved.iter().any(|entry| entry == fingerprint)))
}
pub fn grant_trust(ws: &Workspace, fingerprint: &str) -> AppResult<()> {
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::new(
            "PROJECT_UNTRUSTED",
            "invalid recipe fingerprint",
        ));
    }
    let _guard = TRUST_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "trust lock"))?;
    let mut data = read_trust()?;
    let entries = data.grants.entry(ws.id.clone()).or_default();
    if !entries.iter().any(|entry| entry == fingerprint) {
        if entries.len() >= 32 {
            return Err(AppError::new(
                "PROJECT_UNTRUSTED",
                "too many approved recipes",
            ));
        }
        entries.push(fingerprint.into());
    }
    write_trust(&data)
}
pub fn revoke_trust(ws: &Workspace) -> AppResult<()> {
    let _guard = TRUST_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "trust lock"))?;
    let mut data = read_trust()?;
    data.grants.remove(&ws.id);
    write_trust(&data)
}
fn write_trust(data: &TrustData) -> AppResult<()> {
    let path = trust_path()?;
    fs::create_dir_all(path.parent().unwrap())?;
    let encoded = serde_json::to_vec_pretty(data)
        .map_err(|e| AppError::new("SETTINGS_INVALID", e.to_string()))?;
    if encoded.len() > 1024 * 1024 {
        return Err(AppError::new("FILE_TOO_LARGE", "trust data exceeds 1 MiB"));
    }
    atomic_write(&path, &encoded)
}

pub fn valid_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
}

pub fn validate_theme(theme: &Value) -> AppResult<()> {
    if theme.get("schemaVersion").and_then(Value::as_u64) != Some(1)
        || theme
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || theme
            .get("name")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return Err(AppError::new("THEME_INVALID", "theme header"));
    }
    for variant in ["light", "dark"] {
        let v = theme
            .get("variants")
            .and_then(|variants| variants.get(variant))
            .ok_or_else(|| AppError::new("THEME_INVALID", variant))?;
        let ui = v
            .get("colors")
            .ok_or_else(|| AppError::new("THEME_INVALID", "colors"))?;
        for key in [
            "canvas",
            "surface",
            "surfaceRaised",
            "text",
            "textMuted",
            "border",
            "accent",
            "onAccent",
            "error",
            "warning",
            "success",
            "selection",
            "searchMatch",
            "errorSurface",
            "warningSurface",
            "successSurface",
        ] {
            if !ui.get(key).and_then(Value::as_str).is_some_and(valid_color) {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("{variant}.colors.{key}"),
                ));
            }
        }
        let syntax = v
            .get("syntax")
            .ok_or_else(|| AppError::new("THEME_INVALID", "syntax"))?;
        for key in ["command", "environment", "math", "comment", "path"] {
            if !syntax
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(valid_color)
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("{variant}.syntax.{key}"),
                ));
            }
        }
        for (foreground, background, min_ratio) in [
            ("text", "surface", 4.5),
            ("textMuted", "surface", 4.5),
            ("error", "surface", 4.5),
            ("warning", "surface", 4.5),
            ("success", "surface", 4.5),
            ("onAccent", "accent", 4.5),
            ("accent", "surface", 3.0),
        ] {
            if contrast(
                ui.get(foreground).and_then(Value::as_str).unwrap(),
                ui.get(background).and_then(Value::as_str).unwrap(),
            ) < min_ratio
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("insufficient contrast {variant}.{foreground}"),
                ));
            }
        }
        for background in [
            "canvas",
            "surfaceRaised",
            "selection",
            "searchMatch",
            "errorSurface",
            "warningSurface",
            "successSurface",
        ] {
            if contrast(
                ui.get("text").and_then(Value::as_str).unwrap(),
                ui.get(background).and_then(Value::as_str).unwrap(),
            ) < 4.5
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("insufficient contrast {variant}.text.{background}"),
                ));
            }
        }
        for background in ["canvas", "surfaceRaised"] {
            if contrast(
                ui.get("textMuted").and_then(Value::as_str).unwrap(),
                ui.get(background).and_then(Value::as_str).unwrap(),
            ) < 4.5
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("insufficient contrast {variant}.textMuted.{background}"),
                ));
            }
        }
        for (foreground, background) in [
            ("error", "errorSurface"),
            ("warning", "warningSurface"),
            ("success", "successSurface"),
        ] {
            if contrast(
                ui.get(foreground).and_then(Value::as_str).unwrap(),
                ui.get(background).and_then(Value::as_str).unwrap(),
            ) < 4.5
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("insufficient contrast {variant}.{foreground}.{background}"),
                ));
            }
        }
        for key in ["command", "environment", "math", "comment", "path"] {
            if contrast(
                syntax.get(key).and_then(Value::as_str).unwrap(),
                ui.get("surface").and_then(Value::as_str).unwrap(),
            ) < 4.5
            {
                return Err(AppError::new(
                    "THEME_INVALID",
                    format!("insufficient contrast {variant}.syntax.{key}"),
                ));
            }
        }
    }
    Ok(())
}

fn contrast(a: &str, b: &str) -> f64 {
    fn luminance(hex: &str) -> f64 {
        let channels = (0..3)
            .map(|i| u8::from_str_radix(&hex[1 + i * 2..3 + i * 2], 16).unwrap() as f64 / 255.0)
            .map(|c| {
                if c <= 0.04045 {
                    c / 12.92
                } else {
                    ((c + 0.055) / 1.055).powf(2.4)
                }
            })
            .collect::<Vec<_>>();
        channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
    }
    let x = luminance(a);
    let y = luminance(b);
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

pub fn write_recovery(ws: &Workspace, path: &str, content: &str) -> AppResult<()> {
    if content.len() > MAX_DOCUMENT_BYTES {
        return Err(AppError::new("FILE_TOO_LARGE", "recovery exceeds 4 MiB"));
    }
    ws.resolve(path)?;
    let dir = app_data()?.join("recovery").join(&ws.id);
    fs::create_dir_all(&dir)?;
    atomic_write(&dir.join(format!("{}.json", blake3::hash(path.as_bytes()).to_hex())), serde_json::json!({"path":path,"content":content,"savedAt":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()}).to_string().as_bytes())
}
pub fn list_recovery(ws: &Workspace) -> AppResult<Vec<Value>> {
    let dir = app_data()?.join("recovery").join(&ws.id);
    if !dir.exists() {
        return Ok(vec![]);
    }
    Ok(fs::read_dir(dir)?
        .take(100)
        .filter_map(Result::ok)
        .filter_map(|e| read_bounded(&e.path(), MAX_DOCUMENT_BYTES + 1024).ok())
        .filter_map(|bytes| serde_json::from_slice(&bytes).ok())
        .collect())
}
pub fn clear_recovery(ws: &Workspace, path: &str) -> AppResult<()> {
    ws.resolve(path)?;
    let file = app_data()?
        .join("recovery")
        .join(&ws.id)
        .join(format!("{}.json", blake3::hash(path.as_bytes()).to_hex()));
    if file.exists() {
        fs::remove_file(file)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tex_program_directive_requires_a_supported_program_in_the_header() {
        assert_eq!(
            tex_program_directive("\u{feff}\r\n %!tEx PROGRAM = LuaLaTeX\r\n% !TeX program = xelatex\r\n\\documentclass{article}"),
            Some(PdfEngine::Lualatex)
        );
        assert_eq!(
            tex_program_directive("% !TeX program = unknown\n% !TeX program = xelatex\n"),
            Some(PdfEngine::Xelatex)
        );
        for source in [
            "% !TeX program = lualatex --shell-escape\n",
            "% example: !TeX program = pdflatex\n",
            "\\documentclass{article}\n% !TeX program = lualatex\n",
        ] {
            assert_eq!(tex_program_directive(source), None);
        }
        let beyond_header = format!("{}% !TeX program = lualatex\n", "% heading\n".repeat(64));
        assert_eq!(tex_program_directive(&beyond_header), None);
    }

    #[test]
    fn pdf_engine_resolution_preserves_legacy_and_explicit_choices() {
        let temp = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(temp.path()).unwrap();
        let main = temp.path().join("main.tex");
        fs::write(&main, "% !TeX program = lualatex\n").unwrap();
        let mut project = ProjectConfig {
            main_document: Some("main.tex".into()),
            pdf_engine_mode: None,
            ..Default::default()
        };
        let legacy = serde_json::to_vec(&project).unwrap();
        let path = project_path(&ws).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, &legacy).unwrap();
        let loaded = get_project(&ws).unwrap();
        assert_eq!(loaded.pdf_engine_mode, None);
        assert_eq!(
            loaded.resolve_pdf_engine(&ws, loaded.main_document.as_deref()),
            Some(PdfEngineResolution {
                engine: PdfEngine::Lualatex,
                source: PdfEngineSource::Directive
            })
        );
        assert_eq!(fs::read(path).unwrap(), legacy);

        project.pdf_profile["engine"] = serde_json::json!("xelatex");
        assert_eq!(
            project.resolve_pdf_engine(&ws, project.main_document.as_deref()),
            Some(PdfEngineResolution {
                engine: PdfEngine::Xelatex,
                source: PdfEngineSource::Project
            })
        );
        project.pdf_profile["engine"] = serde_json::json!("pdflatex");
        project.pdf_engine_mode = Some(PdfEngineMode::Manual);
        assert_eq!(
            project.resolve_pdf_engine(&ws, project.main_document.as_deref()),
            Some(PdfEngineResolution {
                engine: PdfEngine::Pdflatex,
                source: PdfEngineSource::Project
            })
        );
        project.pdf_engine_mode = Some(PdfEngineMode::Auto);
        fs::write(
            &main,
            format!(
                "%{}\n% !TeX program = lualatex\n",
                " ".repeat(PDF_ENGINE_HEADER_BYTES)
            ),
        )
        .unwrap();
        assert_eq!(
            project.resolve_pdf_engine(&ws, project.main_document.as_deref()),
            Some(PdfEngineResolution {
                engine: PdfEngine::Pdflatex,
                source: PdfEngineSource::Default
            })
        );
        project.pdf_profile = serde_json::json!({"kind":"custom","id":"thesis"});
        assert_eq!(
            project.resolve_pdf_engine(&ws, project.main_document.as_deref()),
            None
        );
    }

    #[test]
    fn resume_migrates_once_and_explicit_empty_does_not_fall_back() {
        let temp = tempfile::tempdir().unwrap();
        let resume = temp.path().join("resume.json");
        let recent = temp.path().join("recent.json");
        let newest = temp.path().join("Recent");
        let older = temp.path().join("Older");
        fs::write(&recent, serde_json::to_vec(&[&newest, &older]).unwrap()).unwrap();
        assert_eq!(
            read_resume_at(&resume, &recent).unwrap(),
            Some(newest.to_string_lossy().into_owned())
        );
        write_resume_unlocked(&resume, None).unwrap();
        assert_eq!(read_resume_at(&resume, &recent).unwrap(), None);
        fs::write(&resume, b"{broken").unwrap();
        assert_eq!(
            read_resume_at(&resume, &recent).unwrap_err().code,
            "RESUME_INVALID"
        );
    }

    #[test]
    fn legacy_settings_enable_restoration_by_default() {
        let mut value = serde_json::to_value(UserSettings::default()).unwrap();
        value
            .as_object_mut()
            .unwrap()
            .remove("restoreLastWorkspace");
        assert!(
            serde_json::from_value::<UserSettings>(value.clone())
                .unwrap()
                .restore_last_workspace
        );
        value["restoreLastWorkspace"] = Value::Bool(false);
        assert!(
            !serde_json::from_value::<UserSettings>(value)
                .unwrap()
                .restore_last_workspace
        );
    }
    #[test]
    fn editor_line_wrapping_defaults_on_and_persists_off() {
        let mut value = serde_json::to_value(UserSettings::default()).unwrap();
        assert_eq!(value["editorLineWrapping"], Value::Bool(true));
        value.as_object_mut().unwrap().remove("editorLineWrapping");
        let mut settings: UserSettings = serde_json::from_value(value).unwrap();
        assert!(settings.editor_line_wrapping);
        settings.editor_line_wrapping = false;
        let saved = serde_json::to_value(settings).unwrap();
        assert_eq!(saved["editorLineWrapping"], Value::Bool(false));
        assert!(
            !serde_json::from_value::<UserSettings>(saved)
                .unwrap()
                .editor_line_wrapping
        );
    }

    #[test]
    fn startup_resume_handles_disabled_explicit_missing_and_corrupt_targets() {
        let temp = tempfile::tempdir().unwrap();
        let resume = temp.path().join("resume.json");
        let recent = temp.path().join("recent.json");
        let settings = UserSettings::default();
        write_resume_unlocked(
            &resume,
            Some(temp.path().join("missing").to_string_lossy().as_ref()),
        )
        .unwrap();
        assert_eq!(
            startup_resume_target_at(&settings, false, &resume, &recent)
                .unwrap_err()
                .code,
            "RESUME_UNAVAILABLE"
        );
        let disabled = UserSettings {
            restore_last_workspace: false,
            ..settings.clone()
        };
        assert_eq!(
            startup_resume_target_at(&disabled, false, &resume, &recent).unwrap(),
            None
        );
        assert_eq!(
            startup_resume_target_at(&settings, true, &resume, &recent).unwrap(),
            None
        );
        write_resume_unlocked(&resume, Some(temp.path().to_string_lossy().as_ref())).unwrap();
        assert_eq!(
            startup_resume_target_at(&settings, false, &resume, &recent).unwrap(),
            Some(temp.path().canonicalize().unwrap())
        );
        fs::write(&resume, b"{broken").unwrap();
        assert_eq!(
            startup_resume_target_at(&settings, false, &resume, &recent)
                .unwrap_err()
                .code,
            "RESUME_INVALID"
        );
        write_resume_unlocked(&resume, Some("relative/path")).unwrap();
        assert_eq!(
            startup_resume_target_at(&settings, false, &resume, &recent)
                .unwrap_err()
                .code,
            "RESUME_INVALID"
        );
    }
    use crate::workspace::Workspaces;
    #[test]
    fn project_validation_preserves_invalid_file() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(dir.path()).unwrap();
        let path = project_path(&ws).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{bad json").unwrap();
        assert_eq!(get_project(&ws).unwrap_err().code, "CONFIG_INVALID");
        assert!(set_project(&ws, ProjectConfig::default()).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{bad json");
    }
    #[test]
    fn invalid_settings_rejected() {
        let value = UserSettings {
            preview_idle_ms: 0,
            ..Default::default()
        };
        assert_eq!(value.validate().unwrap_err().code, "SETTINGS_INVALID");
    }
    #[test]
    fn theme_rejects_low_contrast_semantic_surfaces() {
        let variant = serde_json::json!({
            "colors": {
                "canvas":"#FFFFFF","surface":"#FFFFFF","surfaceRaised":"#FFFFFF",
                "text":"#000000","textMuted":"#333333","border":"#D5D9DC",
                "accent":"#000000","onAccent":"#FFFFFF",
                "error":"#000000","warning":"#000000","success":"#000000",
                "selection":"#FFFFFF","searchMatch":"#FFFFFF",
                "errorSurface":"#FFFFFF","warningSurface":"#FFFFFF","successSurface":"#FFFFFF"
            },
            "syntax":{"command":"#000000","environment":"#000000","math":"#000000","comment":"#000000","path":"#000000"}
        });
        let mut theme = serde_json::json!({"schemaVersion":1,"id":"example","name":"Example","variants":{"light":variant,"dark":variant}});
        validate_theme(&theme).unwrap();
        theme["variants"]["light"]["colors"]["selection"] = Value::String("#000000".into());
        assert_eq!(validate_theme(&theme).unwrap_err().code, "THEME_INVALID");
    }
    #[test]
    fn sidebar_collapse_persists_and_legacy_layout_defaults_open() {
        let mut settings = UserSettings::default();
        settings.layout.sidebar_collapsed = true;
        settings.validate().unwrap();
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(saved["layout"]["sidebarCollapsed"], true);
        let restored: UserSettings = serde_json::from_value(saved.clone()).unwrap();
        assert!(restored.layout.sidebar_collapsed);
        let mut legacy = saved;
        legacy["layout"]
            .as_object_mut()
            .unwrap()
            .remove("sidebarCollapsed");
        let restored: UserSettings = serde_json::from_value(legacy).unwrap();
        assert!(!restored.layout.sidebar_collapsed);
    }
    #[test]
    fn stale_window_settings_are_rejected_and_one_group_fills_view() {
        let mut first = UserSettings {
            settings_revision: "revision-a".into(),
            ..Default::default()
        };
        let stale = first.clone();
        first.settings_revision = "revision-b".into();
        assert_eq!(
            ensure_settings_revision(&stale, &first).unwrap_err().code,
            "SETTINGS_CONFLICT"
        );
        let mut layout = UserSettings::default();
        layout.workspace_sessions.insert(
            "workspace".into(),
            WorkspaceSession {
                groups: vec![EditorGroup {
                    id: "one".into(),
                    tabs: vec![],
                    active: None,
                }],
                active_group: "one".into(),
                group_sizes: vec![100.0],
                ..Default::default()
            },
        );
        layout.validate().unwrap();
    }
    #[test]
    fn asset_group_tab_requires_workspace_relative_path() {
        let mut settings = UserSettings::default();
        settings.workspace_sessions.insert(
            "workspace".into(),
            WorkspaceSession {
                groups: vec![EditorGroup {
                    id: "one".into(),
                    tabs: vec![GroupTab {
                        kind: "asset".into(),
                        path: Some("figures/plot.png".into()),
                        pinned: false,
                    }],
                    active: None,
                }],
                active_group: "one".into(),
                group_sizes: vec![100.0],
                ..Default::default()
            },
        );
        settings.validate().unwrap();
        settings
            .workspace_sessions
            .get_mut("workspace")
            .unwrap()
            .groups[0]
            .tabs[0]
            .path = Some("../outside.pdf".into());
        assert_eq!(settings.validate().unwrap_err().code, "SETTINGS_INVALID");
    }
    #[test]
    fn workspace_tab_pins_round_trip_and_legacy_tabs_default_to_unpinned() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        let mut settings = read_user_at(&path).unwrap();
        let session: WorkspaceSession = serde_json::from_value(serde_json::json!({
            "groups": [{
                "id": "editor",
                "tabs": [
                    {"kind": "source", "path": "main.tex", "pinned": true},
                    {"kind": "pdf"},
                    {"kind": "asset", "path": "figure.png", "pinned": false}
                ],
                "active": "source:main.tex"
            }],
            "activeGroup": "editor",
            "groupSizes": [100.0]
        }))
        .unwrap();
        assert!(!session.groups[0].tabs[1].pinned);
        settings
            .workspace_sessions
            .insert("workspace".into(), session);
        write_user_at(&path, &mut settings).unwrap();
        let restored = read_user_at(&path).unwrap();
        let tabs = &restored.workspace_sessions["workspace"].groups[0].tabs;
        assert!(tabs[0].pinned);
        assert_eq!(tabs[0].path.as_deref(), Some("main.tex"));
        assert_eq!(tabs[1].kind, "pdf");
        assert!(!tabs[2].pinned);
        let stored = serde_json::to_value(tabs).unwrap();
        assert!(stored[1].get("pinned").is_none());
        assert!(stored[2].get("pinned").is_none());
    }
    #[test]
    fn explorer_pins_round_trip_with_legacy_workspace_sessions() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        let mut settings = read_user_at(&path).unwrap();
        let legacy: WorkspaceSession =
            serde_json::from_value(serde_json::json!({"tabs": ["main.tex"]})).unwrap();
        assert!(legacy.explorer_pins.is_empty());
        settings.workspace_sessions.insert("legacy".into(), legacy);
        settings.workspace_sessions.insert(
            "pinned".into(),
            WorkspaceSession {
                explorer_pins: vec!["main.tex".into(), "chapters/Überblick.tex".into()],
                ..Default::default()
            },
        );
        write_user_at(&path, &mut settings).unwrap();
        let mut restored = read_user_at(&path).unwrap();
        assert_eq!(
            restored.workspace_sessions["pinned"].explorer_pins,
            ["main.tex", "chapters/Überblick.tex"]
        );
        assert!(restored.workspace_sessions["legacy"]
            .explorer_pins
            .is_empty());

        restored
            .workspace_sessions
            .get_mut("pinned")
            .unwrap()
            .explorer_pins
            .clear();
        write_user_at(&path, &mut restored).unwrap();
        let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert!(stored["workspaceSessions"]["pinned"]
            .get("explorerPins")
            .is_none());
    }

    #[test]
    fn explorer_pins_require_bounded_workspace_relative_paths() {
        let mut settings = UserSettings::default();
        for invalid_path in [
            String::new(),
            "/main.tex".into(),
            "C:/main.tex".into(),
            "chapters\\main.tex".into(),
            "chapters//main.tex".into(),
            "chapters/./main.tex".into(),
            "chapters/../main.tex".into(),
            "main\0.tex".into(),
            "x".repeat(513),
        ] {
            settings.workspace_sessions.insert(
                "workspace".into(),
                WorkspaceSession {
                    explorer_pins: vec![invalid_path],
                    ..Default::default()
                },
            );
            assert_eq!(settings.validate().unwrap_err().code, "SETTINGS_INVALID");
        }
    }

    #[test]
    fn two_window_settings_snapshots_cannot_clobber_disk() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        let mut first = read_user_at(&path).unwrap();
        let mut second = read_user_at(&path).unwrap();
        first.language = "de".into();
        write_user_at(&path, &mut first).unwrap();
        second.appearance = "dark".into();
        assert_eq!(
            write_user_at(&path, &mut second).unwrap_err().code,
            "SETTINGS_CONFLICT"
        );
        let current = read_user_at(&path).unwrap();
        assert_eq!(current.language, "de");
        assert_eq!(current.appearance, "system");
        second.settings_revision = current.settings_revision;
        second.language = current.language;
        write_user_at(&path, &mut second).unwrap();
        let merged = read_user_at(&path).unwrap();
        assert_eq!(merged.language, "de");
        assert_eq!(merged.appearance, "dark");
    }
    #[test]
    fn legacy_single_recipe_trust_migrates_to_bounded_multi_recipe_store() {
        let first = "a".repeat(64);
        let second = "b".repeat(64);
        let legacy = serde_json::json!({"grants":{"workspace":first}});
        let mut data: TrustData = serde_json::from_value(legacy).unwrap();
        data.grants
            .get_mut("workspace")
            .unwrap()
            .push(second.clone());
        let persisted = serde_json::to_value(&data).unwrap();
        assert_eq!(
            persisted["grants"]["workspace"].as_array().unwrap().len(),
            2
        );
        let restored: TrustData = serde_json::from_value(persisted).unwrap();
        assert_eq!(restored.grants["workspace"][1], second);
    }
    #[test]
    fn project_readme_is_created_in_a_fresh_workspace() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();

        ensure_project_readme(&ws).unwrap();
        let readme = fs::read_to_string(root.path().join(".open-latex-ide/README.md")).unwrap();
        assert!(readme.starts_with("# Open LaTeX IDE\n"));
        assert!(readme.contains("](https://github.com/timbornemann/Open-LaTeX-IDE)"));
    }

    #[test]
    fn project_readme_backfills_legacy_metadata_and_keeps_user_edits() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        set_project(&ws, ProjectConfig::default()).unwrap();
        let directory = root.path().join(".open-latex-ide");
        let config_path = directory.join("project.json");
        let original_config = fs::read(&config_path).unwrap();
        let ignore = directory.join(".gitignore");
        fs::write(&ignore, "/build/\n/custom/\n").unwrap();

        ensure_project_readme(&ws).unwrap();
        let readme = directory.join("README.md");
        assert_eq!(fs::read_to_string(&readme).unwrap(), PROJECT_README);
        fs::write(&readme, "# Local project notes\n").unwrap();
        ensure_project_readme(&ws).unwrap();

        assert_eq!(
            fs::read_to_string(&readme).unwrap(),
            "# Local project notes\n"
        );
        assert_eq!(fs::read(config_path).unwrap(), original_config);
        assert_eq!(fs::read_to_string(ignore).unwrap(), "/build/\n/custom/\n");
    }

    #[cfg(windows)]
    #[test]
    fn project_config_rejects_junction_escape() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = root.path().join(".open-latex-ide");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "junction creation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let ws = Workspaces::default().open(root.path()).unwrap();
        assert_eq!(get_project(&ws).unwrap_err().code, "PATH_OUTSIDE_WORKSPACE");
        assert_eq!(
            set_project(&ws, ProjectConfig::default()).unwrap_err().code,
            "PATH_OUTSIDE_WORKSPACE"
        );
        assert!(!outside.path().join("project.json").exists());
        assert_eq!(
            ensure_project_readme(&ws).unwrap_err().code,
            "PATH_OUTSIDE_WORKSPACE"
        );
        assert!(!outside.path().join("README.md").exists());
    }
}
