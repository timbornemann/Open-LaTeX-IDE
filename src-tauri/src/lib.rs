mod build_progress;
mod config;
mod error;
mod export;
mod figure_image;
mod main_document;
mod pdf_restore;
mod workspace;
mod zotero_import;

use crate::{
    build_progress::{LatexmkProgress, LatexmkStage},
    error::{AppError, AppResult},
    figure_image::{FigureImage, FigureImageSource},
    workspace::{Document, EntryKind, ReviewedChange, TreePage, Workspace, Workspaces},
};
use base64::Engine as _;
use notify::Watcher;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

#[derive(Default)]
struct AppState {
    workspaces: Workspaces,
    open_lock: Mutex<()>,
    selected_roots: Mutex<HashSet<PathBuf>>,
    pending_opens: Mutex<HashMap<String, PendingWorkspaceOpen>>,
    requested_files: Mutex<HashMap<String, (String, RequestedFile)>>,
    manual_open_epoch: std::sync::atomic::AtomicU64,
    restore_started: AtomicBool,
    active_order: Mutex<Vec<String>>,
    activity_sequence: std::sync::atomic::AtomicU64,
    resume_event_lock: Mutex<()>,
    build_coordinator: Arc<latex_services::BuildCoordinator>,
    builds: Arc<Mutex<HashMap<String, Value>>>,
    package_actions: Mutex<HashMap<String, PendingPackageAction>>,
    package_installs: Mutex<HashMap<String, ActivePackageInstall>>,
    package_settings_lock: Mutex<()>,
    pending_trust: Mutex<HashMap<String, BuildWireRequest>>,
    watchers: Mutex<HashMap<String, notify::RecommendedWatcher>>,
    own_writes: Arc<Mutex<HashMap<PathBuf, String>>>,
    terminals: Mutex<HashMap<String, TerminalSession>>,
    lsp_sessions: Mutex<LanguageSessions>,
    update_lsp_handoff: AtomicBool,
    completion_indexes: Mutex<HashMap<String, Arc<Mutex<latex_services::ProjectCompletionIndex>>>>,
    approved_closes: Mutex<HashSet<String>>,
    update_installing: AtomicBool,
    update_check_cache: tokio::sync::Mutex<Option<UpdateCheckCache>>,
    pending_update: Mutex<Option<PendingUpdate>>,
    searches: Mutex<HashMap<String, (String, Arc<AtomicBool>)>>,
}

struct UpdateCheckCache {
    checked_at: std::time::Instant,
    result: Value,
}

struct PendingUpdate {
    owner_label: String,
    token: String,
    prepared_at: std::time::Instant,
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
}

type LanguageSessions = HashMap<(String, String), latex_services::LspSession>;

fn lock_language_sessions(state: &AppState) -> AppResult<MutexGuard<'_, LanguageSessions>> {
    let check_handoff = || {
        if state.update_lsp_handoff.load(Ordering::SeqCst) {
            return Err(AppError::new(
                "UPDATE_IN_PROGRESS",
                "language services are stopped for the Windows installer",
            ));
        }
        Ok(())
    };
    check_handoff()?;
    let sessions = state
        .lsp_sessions
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "lsp lock"))?;
    check_handoff()?;
    Ok(sessions)
}

#[cfg(windows)]
fn install_after_language_shutdown(
    state: &AppState,
    install: impl FnOnce() -> AppResult<()>,
) -> AppResult<()> {
    struct ResumeOnReturn<'a>(&'a AtomicBool);
    impl Drop for ResumeOnReturn<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }

    // The updater starts NSIS and exits the process without a window-destroyed event.
    state.update_lsp_handoff.store(true, Ordering::SeqCst);
    let _handoff = ResumeOnReturn(&state.update_lsp_handoff);
    {
        let mut sessions = state
            .lsp_sessions
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "lsp lock"))?;
        for ((_, server), session) in sessions.iter_mut() {
            session.shutdown_checked().map_err(|error| {
                AppError::new(
                    "UPDATE_RESOURCES_BUSY",
                    format!("{server}: {}", error.detail),
                )
            })?;
        }
    }
    install()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PackageContext {
    policy: String,
    tex_bin_path: Option<String>,
    distribution_kind: latex_services::DistributionKind,
    distribution_bin_dir: PathBuf,
}

#[derive(Debug)]
struct PendingPackageAction {
    workspace_id: String,
    main_document: String,
    initial_missing_file: String,
    workspace_revision: u64,
    scan: latex_services::DependencyScan,
    actions: Vec<latex_services::PackageAction>,
    context: PackageContext,
}

fn take_pending_package_action(
    actions: &mut HashMap<String, PendingPackageAction>,
    workspace_id: &str,
    token: &str,
) -> AppResult<PendingPackageAction> {
    let pending = actions
        .get(token)
        .ok_or_else(|| AppError::new("PACKAGE_INSTALL_DENIED", "action expired"))?;
    if pending.workspace_id != workspace_id {
        return Err(AppError::new("PACKAGE_INSTALL_DENIED", "wrong workspace"));
    }
    actions
        .remove(token)
        .ok_or_else(|| AppError::new("PACKAGE_INSTALL_DENIED", "action expired"))
}

fn cancel_pending_package_action(
    actions: &mut HashMap<String, PendingPackageAction>,
    workspace_id: &str,
    token: &str,
) -> AppResult<bool> {
    let Some(pending) = actions.get(token) else {
        return Ok(false);
    };
    if pending.workspace_id != workspace_id {
        return Err(AppError::new("PACKAGE_INSTALL_DENIED", "wrong workspace"));
    }
    actions.remove(token);
    Ok(true)
}

fn replace_pending_package_action(
    actions: &mut HashMap<String, PendingPackageAction>,
    token: String,
    pending: PendingPackageAction,
) {
    actions.retain(|_, previous| previous.workspace_id != pending.workspace_id);
    actions.insert(token, pending);
}

struct ActivePackageInstall {
    workspace_id: String,
    distribution_bin_dir: PathBuf,
    cancellation: latex_services::PackageInstallCancellation,
}

fn register_active_package_install(
    active: &mut HashMap<String, ActivePackageInstall>,
    token: String,
    install: ActivePackageInstall,
) -> AppResult<()> {
    if active
        .values()
        .any(|running| running.distribution_bin_dir == install.distribution_bin_dir)
    {
        return Err(AppError::new(
            "PACKAGE_INSTALL_IN_PROGRESS",
            "another package installation is using this TeX distribution",
        ));
    }
    active.insert(token, install);
    Ok(())
}

struct ActivePackageInstallGuard<'a> {
    active: &'a Mutex<HashMap<String, ActivePackageInstall>>,
    token: String,
}

impl Drop for ActivePackageInstallGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.token);
        }
    }
}

fn package_context(
    settings: &config::UserSettings,
    distribution: &latex_services::Distribution,
) -> PackageContext {
    PackageContext {
        policy: settings.package_install_mode.clone(),
        tex_bin_path: settings.tex_bin_path.clone(),
        distribution_kind: distribution.kind.clone(),
        distribution_bin_dir: distribution.bin_dir.clone(),
    }
}

fn ensure_package_context_current(
    prepared: &PackageContext,
    current: &PackageContext,
) -> AppResult<()> {
    if prepared != current {
        return Err(AppError::new(
            "PACKAGE_ACTION_STALE",
            "TeX distribution or package policy changed; review the installation again",
        ));
    }
    Ok(())
}

struct TerminalSession {
    workspace_id: String,
    master: Box<dyn portable_pty::MasterPty + Send>,
    writer: Box<dyn std::io::Write + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    #[cfg(windows)]
    _job: WindowsJob,
}

#[cfg(windows)]
struct WindowsJob(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for WindowsJob {}
#[cfg(windows)]
impl WindowsJob {
    fn attach(process_id: u32) -> AppResult<Self> {
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::{
                JobObjects::{
                    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                },
                Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
            },
        };
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(AppError::new(
                    "TERMINAL_FAILED",
                    std::io::Error::last_os_error().to_string(),
                ));
            }
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
            {
                let error = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(AppError::new("TERMINAL_FAILED", error.to_string()));
            }
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, process_id);
            if process.is_null() {
                let error = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(AppError::new("TERMINAL_FAILED", error.to_string()));
            }
            let attached = AssignProcessToJobObject(job, process);
            let error = std::io::Error::last_os_error();
            CloseHandle(process);
            if attached == 0 {
                CloseHandle(job);
                return Err(AppError::new("TERMINAL_FAILED", error.to_string()));
            }
            Ok(Self(job))
        }
    }
}
#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathRequest {
    workspace_id: String,
    path: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenRequest {
    path: String,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OpenMode {
    Current,
    New,
}
fn target_label_for_mode(window_label: &str, workspace_id: &str, mode: OpenMode) -> String {
    if mode == OpenMode::Current {
        window_label.to_owned()
    } else {
        format!("workspace-{}", &workspace_id[..12])
    }
}

#[derive(Debug)]
struct PendingWorkspaceOpen {
    caller: String,
    current_workspace_id: Option<String>,
    root: PathBuf,
    requested_file: Option<String>,
    mode: OpenMode,
    target_owner: Option<String>,
}
fn take_pending_workspace_open(
    opens: &mut HashMap<String, PendingWorkspaceOpen>,
    token: &str,
    caller: &str,
) -> AppResult<PendingWorkspaceOpen> {
    if opens
        .get(token)
        .is_some_and(|pending| pending.caller != caller)
    {
        return Err(AppError::new("OPEN_STALE", "wrong window"));
    }
    opens
        .remove(token)
        .ok_or_else(|| AppError::new("OPEN_STALE", "open token expired"))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateWorkspaceRequest {
    parent_path: String,
    name: String,
    template: String,
    #[serde(default)]
    expected_current_workspace_id: Option<String>,
    #[serde(default)]
    mode: Option<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestedFile {
    request_id: String,
    path: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceInfo {
    workspace_id: String,
    root_name: String,
    root_path: String,
    workspace_revision: u64,
    project_config: config::ProjectConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pdf_engine_resolution: Option<config::PdfEngineResolution>,
    project_config_error: Option<Value>,
    main_document_resolution: Option<main_document::MainDocumentResolution>,
    detected_main_document: Option<String>,
    main_document_choices: Vec<String>,
    main_document_choices_partial: bool,
    candidates: Vec<String>,
    focused_elsewhere: bool,
    window_label: String,
    requested_file: Option<RequestedFile>,
    session_warning: Option<AppError>,
}

fn owned(
    state: &AppState,
    window: &WebviewWindow,
    id: &str,
) -> AppResult<Arc<workspace::Workspace>> {
    state.workspaces.get_for(id, window.label())
}

fn info(
    ws: &workspace::Workspace,
    focused_elsewhere: bool,
    window_label: &str,
) -> AppResult<WorkspaceInfo> {
    let workspace_revision = ws.revision();
    let (project_config, project_config_error) = match config::get_project(ws) {
        Ok(config) => (config, None),
        Err(error) if error.code == "CONFIG_INVALID" => (
            config::ProjectConfig::default(),
            Some(json!({"code":error.code,"detail":error.detail})),
        ),
        Err(error) => return Err(error),
    };
    let discovery = ws.main_documents(project_config.output_directory.as_deref());
    let detected = discovery.detected();
    let main_document_resolution = if project_config_error.is_none() {
        main_document::resolve(ws, project_config.main_document.as_deref(), detected)
    } else {
        None
    };
    Ok(WorkspaceInfo {
        workspace_id: ws.id.clone(),
        root_name: ws
            .root
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        root_path: ws.root.to_string_lossy().into_owned(),
        workspace_revision,
        pdf_engine_resolution: project_config.resolve_pdf_engine(
            ws,
            main_document_resolution
                .as_ref()
                .map(|main| main.path.as_str()),
        ),
        project_config,
        project_config_error,
        main_document_resolution,
        detected_main_document: detected.map(str::to_owned),
        main_document_choices: discovery.choices.clone(),
        main_document_choices_partial: discovery.partial,
        candidates: discovery.candidates.clone(),
        focused_elsewhere,
        window_label: window_label.into(),
        requested_file: None,
        session_warning: None,
    })
}

fn resolve_project_main_document(
    ws: &workspace::Workspace,
    project: &config::ProjectConfig,
) -> Option<main_document::MainDocumentResolution> {
    let configured = project.main_document.as_deref();
    let discovery = configured
        .is_none()
        .then(|| ws.main_documents(project.output_directory.as_deref()));
    let detected = discovery
        .as_ref()
        .and_then(|discovery| discovery.detected());
    main_document::resolve(ws, configured, detected)
}

#[derive(Default)]
struct OpenPreconditions<'a> {
    expected_current: Option<Option<&'a str>>,
    expected_epoch: Option<u64>,
    required_target_owner: Option<&'a str>,
}

fn open_root(
    app: &AppHandle,
    window: &WebviewWindow,
    state: &AppState,
    path: &Path,
) -> AppResult<WorkspaceInfo> {
    open_root_mode(
        app,
        window,
        state,
        path,
        OpenMode::Current,
        None,
        OpenPreconditions::default(),
    )
}

fn open_root_mode(
    app: &AppHandle,
    window: &WebviewWindow,
    state: &AppState,
    path: &Path,
    mode: OpenMode,
    requested_file: Option<&str>,
    preconditions: OpenPreconditions<'_>,
) -> AppResult<WorkspaceInfo> {
    // Owner lookup, window creation, and binding must be one process-wide operation.
    let _open_guard = state
        .open_lock
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "workspace open lock"))?;
    if state.update_installing.load(Ordering::SeqCst) {
        return Err(AppError::new(
            "UPDATE_IN_PROGRESS",
            "an update is being installed",
        ));
    }
    if preconditions
        .expected_epoch
        .is_some_and(|epoch| state.manual_open_epoch.load(Ordering::SeqCst) != epoch)
    {
        return Err(AppError::new(
            "OPEN_STALE",
            "a newer workspace choice was made",
        ));
    }
    if let Some(expected) = preconditions.expected_current {
        let actual = state.workspaces.for_window(window.label())?;
        if actual.as_ref().map(|ws| ws.id.as_str()) != expected {
            return Err(AppError::new("OPEN_STALE", "window workspace changed"));
        }
    }
    let ws = state.workspaces.open(path)?;
    if let Some(expected_owner) = preconditions.required_target_owner {
        if state.workspaces.owner(&ws.id)?.as_deref() != Some(expected_owner) {
            return Err(AppError::new("OPEN_STALE", "target owner changed"));
        }
    }
    if let Some(owner) = state.workspaces.owner(&ws.id)? {
        let mut result = info(&ws, owner != window.label(), &owner)?;
        if let Some(existing) = app.get_webview_window(&owner) {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
        }
        if let Some(file) = requested_file {
            queue_requested_file(app, state, &owner, &ws.id, file)?;
        }
        let _ = config::ensure_project_readme(&ws);
        let recent_error = config::record_recent(&ws.root)
            .err()
            .map(|error| AppError::new("RESUME_SAVE_FAILED", error.detail.unwrap_or_default()));
        let resume_error = mark_active(state, &ws.id)
            .ok()
            .and_then(|sequence| persist_active(state, sequence, Some(&ws.root)));
        result.session_warning = recent_error.or(resume_error);
        result.requested_file = pending_requested_file(state, &owner, &ws.id).ok().flatten();
        return Ok(result);
    }
    let old = state.workspaces.for_window(window.label())?;
    let replacing = mode == OpenMode::Current && old.is_some();
    let target_label = target_label_for_mode(window.label(), &ws.id, mode);
    // Resolve config and scanner errors before touching the current owner.
    let mut result = match info(&ws, target_label != window.label(), &target_label) {
        Ok(info) => info,
        Err(error) => {
            let _ = state.workspaces.close(&ws.id);
            return Err(error);
        }
    };
    let label = if mode == OpenMode::Current {
        if let Err(error) = start_watcher(app, state, &ws, window.label()) {
            let _ = state.workspaces.close(&ws.id);
            return Err(error);
        }
        window
            .set_title(
                ws.root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .as_ref(),
            )
            .map_err(|e| {
                let _ = state
                    .watchers
                    .lock()
                    .map(|mut watchers| watchers.remove(&ws.id));
                let _ = state.workspaces.close(&ws.id);
                AppError::new("WINDOW_ERROR", e.to_string())
            })?;
        let label = window.label().to_owned();
        if let Err(error) = state.workspaces.replace_binding(
            &ws.id,
            &label,
            if replacing {
                old.as_ref().map(|ws| ws.id.as_str())
            } else {
                None
            },
        ) {
            let _ = state
                .watchers
                .lock()
                .map(|mut watchers| watchers.remove(&ws.id));
            let _ = state.workspaces.close(&ws.id);
            if let Some(old) = old.as_ref() {
                let _ = window.set_title(
                    old.root
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .as_ref(),
                );
            }
            return Err(error);
        }
        label
    } else {
        let label = target_label;
        let created = tauri::WebviewWindowBuilder::new(
            app,
            &label,
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title(
            ws.root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .as_ref(),
        )
        .inner_size(1440.0, 900.0)
        .min_inner_size(1024.0, 680.0)
        .disable_drag_drop_handler()
        .visible(false)
        .build();
        if let Err(error) = created {
            state.workspaces.close(&ws.id)?;
            return Err(AppError::new("WINDOW_ERROR", error.to_string()));
        }
        if let Err(error) = start_watcher(app, state, &ws, &label) {
            state.workspaces.close(&ws.id)?;
            if let Some(created) = app.get_webview_window(&label) {
                let _ = created.destroy();
            }
            return Err(error);
        }
        if let Err(error) = state.workspaces.replace_binding(&ws.id, &label, None) {
            let _ = state
                .watchers
                .lock()
                .map(|mut watchers| watchers.remove(&ws.id));
            let _ = state.workspaces.close(&ws.id);
            if let Some(created) = app.get_webview_window(&label) {
                let _ = created.destroy();
            }
            return Err(error);
        }
        label
    };
    if label != window.label() {
        let created = app
            .get_webview_window(&label)
            .ok_or_else(|| AppError::new("WINDOW_ERROR", "created workspace window is missing"))?;
        if let Err(error) = created.show() {
            let _ = close_workspace_state(state, &ws.id);
            let _ = created.destroy();
            return Err(AppError::new("WINDOW_ERROR", error.to_string()));
        }
    }
    if let Some(old) = old.filter(|_| replacing) {
        let _ = close_workspace_state(state, &old.id);
    }
    if let Some(file) = requested_file {
        queue_requested_file(app, state, &label, &ws.id, file)?;
    }
    let _ = config::ensure_project_readme(&ws);
    let recent_error = config::record_recent(&ws.root)
        .err()
        .map(|error| AppError::new("RESUME_SAVE_FAILED", error.detail.unwrap_or_default()));
    let resume_error = mark_active(state, &ws.id)
        .ok()
        .and_then(|sequence| persist_active(state, sequence, Some(&ws.root)));
    result.session_warning = recent_error.or(resume_error);
    result.requested_file = pending_requested_file(state, &label, &ws.id).ok().flatten();
    Ok(result)
}

fn pending_requested_file(
    state: &AppState,
    label: &str,
    workspace_id: &str,
) -> AppResult<Option<RequestedFile>> {
    Ok(state
        .requested_files
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "requested file lock"))?
        .get(label)
        .filter(|(id, _)| id == workspace_id)
        .map(|(_, request)| request.clone()))
}

fn acknowledge_file_intent(
    files: &mut HashMap<String, (String, RequestedFile)>,
    label: &str,
    workspace_id: &str,
    request_id: &str,
) -> bool {
    let matched = files
        .get(label)
        .is_some_and(|(id, pending)| id == workspace_id && pending.request_id == request_id);
    if matched {
        files.remove(label);
    }
    matched
}

fn queue_requested_file(
    app: &AppHandle,
    state: &AppState,
    label: &str,
    workspace_id: &str,
    path: &str,
) -> AppResult<()> {
    let request = RequestedFile {
        request_id: uuid::Uuid::new_v4().to_string(),
        path: path.to_owned(),
    };
    state
        .requested_files
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "requested file lock"))?
        .insert(label.to_owned(), (workspace_id.to_owned(), request.clone()));
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.emit_to(tauri::EventTarget::webview_window(label), "workspaceFileRequested",
            json!({"workspaceId": workspace_id, "requestId": request.request_id, "path": request.path}));
    }
    Ok(())
}

fn mark_active(state: &AppState, workspace_id: &str) -> AppResult<u64> {
    let mut order = state
        .active_order
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "active order lock"))?;
    order.retain(|id| id != workspace_id);
    order.push(workspace_id.to_owned());
    Ok(state.activity_sequence.fetch_add(1, Ordering::SeqCst) + 1)
}

fn persist_active(state: &AppState, sequence: u64, root: Option<&Path>) -> Option<AppError> {
    if let Ok(_guard) = state.resume_event_lock.lock() {
        if state.activity_sequence.load(Ordering::SeqCst) == sequence {
            return config::record_resume(root).err().map(|error| {
                AppError::new("RESUME_SAVE_FAILED", error.detail.unwrap_or_default())
            });
        }
    }
    None
}

fn resume_after_explicit_close(
    workspaces: &Workspaces,
    order: &mut Vec<String>,
    closed_id: &str,
) -> Option<PathBuf> {
    order.retain(|id| id != closed_id);
    order
        .iter()
        .rev()
        .find_map(|id| workspaces.get(id).ok().map(|ws| ws.root.clone()))
}

fn start_watcher(
    app: &AppHandle,
    state: &AppState,
    ws: &Arc<workspace::Workspace>,
    label: &str,
) -> AppResult<()> {
    let mut watchers = state
        .watchers
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "watcher lock"))?;
    if watchers.contains_key(&ws.id) {
        return Ok(());
    }
    let app = app.clone();
    let ws = ws.clone();
    let watch_root = ws.root.clone();
    let watch_id = ws.id.clone();
    let label = label.to_owned();
    let own_writes = state.own_writes.clone();
    let coordinator = state.build_coordinator.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        if !matches!(event.kind, notify::EventKind::Create(_) | notify::EventKind::Modify(_) | notify::EventKind::Remove(_)) { return; }
        for changed in event.paths {
            let normalized = changed.canonicalize().unwrap_or_else(|_|changed.clone());
            let Ok(relative) = normalized.strip_prefix(&ws.root) else { continue };
            #[cfg(windows)]
            if watcher_ignores_directory_update(&event.kind, &normalized) { continue; }
            if workspace::is_copy_staging_path(relative) { continue; }
            let relative = relative.to_string_lossy().replace('\\', "/");
            if normalized.file_name().is_some_and(|name|name.to_string_lossy().to_ascii_lowercase().starts_with(".oli-t")) { continue; }
            if relative.is_empty() || ignore_watched_path(&ws, &changed) { continue; }
            if ws.resolve(&relative).is_err() { continue; }
            let bytes = workspace::read_bounded(&normalized, workspace::MAX_DOCUMENT_BYTES).ok();
            let fingerprint = bytes.as_ref().map(|b| workspace::fingerprint(b));
            if let Ok(mut own) = own_writes.lock() {
                if watcher_is_own_write(&mut own, &normalized, fingerprint.as_deref()) {
                    continue;
                }
            }
            let revision = ws.external_changed();
            coordinator.invalidate(&ws.root, revision);
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "treeChanged", json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[relative]}));
                if let Some(bytes) = bytes.filter(|bytes| bytes.len() <= 4 * 1024 * 1024) {
                    if let Ok(content) = String::from_utf8(bytes) {
                        let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "externalDocumentChanged", json!({"workspaceId":ws.id,"path":relative,"diskRevision":workspace::fingerprint(content.as_bytes()),"content":content}));
                    }
                }
            }
        }
    }).map_err(|e| AppError::new("WATCHER_FAILED", e.to_string()))?;
    watcher
        .watch(&watch_root, notify::RecursiveMode::Recursive)
        .map_err(|e| AppError::new("WATCHER_FAILED", e.to_string()))?;
    watchers.insert(watch_id, watcher);
    Ok(())
}

#[cfg(windows)]
fn watcher_ignores_directory_update(kind: &notify::EventKind, path: &Path) -> bool {
    // ReadDirectoryChangesW reports parent timestamp updates during atomic child writes.
    // The child has its own event. Directory creation, removal and renaming have distinct kinds.
    matches!(
        kind,
        notify::EventKind::Modify(notify::event::ModifyKind::Any)
    ) && path.is_dir()
}

fn existing_canonical_ancestor(path: &Path) -> Option<PathBuf> {
    let mut ancestor = path;
    while !ancestor.exists() {
        ancestor = ancestor.parent()?;
    }
    ancestor.canonicalize().ok()
}

fn ignore_watched_path(ws: &workspace::Workspace, changed: &Path) -> bool {
    let Some(actual) = existing_canonical_ancestor(changed) else {
        return true;
    };
    if let Ok(internal) = ws.root.join(".open-latex-ide").canonicalize() {
        if actual.starts_with(&internal) {
            let project_config = ws
                .root
                .join(".open-latex-ide/project.json")
                .canonicalize()
                .ok();
            return project_config.as_ref() != Some(&actual);
        }
    }
    if let Ok(project) = config::get_project(ws) {
        if let Some(output) = project.output_directory {
            if let Ok(output_path) = ws.resolve(&output) {
                if let Ok(output_canonical) = output_path.canonicalize() {
                    if actual.starts_with(output_canonical) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn remember_own_write(state: &AppState, path: &Path, bytes: &[u8]) -> AppResult<PathBuf> {
    let key = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    state
        .own_writes
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "write map lock"))?
        .insert(key.clone(), workspace::fingerprint(bytes));
    Ok(key)
}

fn watcher_is_own_write(
    own: &mut HashMap<PathBuf, String>,
    path: &Path,
    fingerprint: Option<&str>,
) -> bool {
    if fingerprint.is_some_and(|value| own.get(path).is_some_and(|saved| saved == value)) {
        return true;
    }
    own.remove(path);
    false
}

fn forget_own_write(state: &AppState, path: &Path) -> AppResult<()> {
    state
        .own_writes
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "write map lock"))?
        .remove(path);
    Ok(())
}

#[tauri::command]
async fn pick_workspace(app: AppHandle, window: WebviewWindow) -> AppResult<Option<WorkspaceInfo>> {
    let Some(selection) = app
        .dialog()
        .file()
        .set_parent(&window)
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = selection
        .into_path()
        .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?;
    let opened = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        open_root(&app, &window, &state, &path)
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))??;
    Ok(Some(opened))
}

#[tauri::command]
async fn pick_parent_directory(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Option<Value>> {
    let Some(selection) = app
        .dialog()
        .file()
        .set_parent(&window)
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let path = selection
        .into_path()
        .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?
        .canonicalize()?;
    state
        .selected_roots
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "selected roots lock"))?
        .insert(path.clone());
    Ok(Some(json!({"path":path.to_string_lossy()})))
}

#[tauri::command]
async fn open_workspace(
    request: OpenRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<WorkspaceInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let path = PathBuf::from(request.path).canonicalize()?;
        if state
            .selected_roots
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "selected roots lock"))?
            .remove(&path)
            || config::recent_workspaces()?
                .iter()
                .any(|recent| Path::new(recent) == path)
        {
            open_root(&app, &window, &state, &path)
        } else {
            Err(AppError::new(
                "PATH_NOT_SELECTED",
                "Open a folder through the native picker",
            ))
        }
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareWorkspaceOpenRequest {
    kind: String,
    mode: String,
    path: Option<String>,
}
#[derive(Deserialize)]
struct OpenTokenRequest {
    token: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcknowledgeRequestedFileRequest {
    workspace_id: String,
    request_id: String,
}

fn validated_open_target(
    selection: &Path,
    kind: &str,
    current: Option<&workspace::Workspace>,
) -> AppResult<(PathBuf, Option<String>)> {
    let canonical = selection.canonicalize()?;
    let (root, requested) = if kind == "file" {
        if !canonical.is_file() {
            return Err(AppError::new("NOT_FILE", canonical.display().to_string()));
        }
        let root = current
            .filter(|ws| canonical.starts_with(&ws.root))
            .map(|ws| ws.root.clone())
            .or_else(|| canonical.parent().map(Path::to_path_buf))
            .ok_or_else(|| AppError::new("NOT_DIRECTORY", canonical.display().to_string()))?;
        let relative = canonical
            .strip_prefix(&root)
            .map_err(|_| AppError::new("PATH_OUTSIDE_WORKSPACE", canonical.display().to_string()))?
            .to_string_lossy()
            .replace('\\', "/");
        (root, Some(relative))
    } else {
        (canonical, None)
    };
    if !root.is_dir() {
        return Err(AppError::new("NOT_DIRECTORY", root.display().to_string()));
    }
    fs::read_dir(&root).map_err(|e| AppError::new("WORKSPACE_UNREADABLE", e.to_string()))?;
    Ok((root, requested))
}

#[tauri::command]
async fn prepare_workspace_open(
    request: PrepareWorkspaceOpenRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<Option<Value>> {
    let mode = match request.mode.as_str() {
        "current" => OpenMode::Current,
        "new" => OpenMode::New,
        _ => return Err(AppError::new("INVALID_ARGUMENT", "mode")),
    };
    if !["folder", "file", "recent"].contains(&request.kind.as_str()) {
        return Err(AppError::new("INVALID_ARGUMENT", "kind"));
    }
    let selected = match request.kind.as_str() {
        "folder" => {
            if request.path.is_some() {
                return Err(AppError::new(
                    "PATH_NOT_SELECTED",
                    "folder path cannot be supplied",
                ));
            }
            app.dialog()
                .file()
                .set_parent(&window)
                .blocking_pick_folder()
        }
        "file" => {
            if request.path.is_some() {
                return Err(AppError::new(
                    "PATH_NOT_SELECTED",
                    "file path cannot be supplied",
                ));
            }
            app.dialog().file().set_parent(&window).blocking_pick_file()
        }
        _ => None,
    };
    let path = if request.kind == "recent" {
        let supplied = request
            .path
            .ok_or_else(|| AppError::new("PATH_NOT_SELECTED", "recent path missing"))?;
        PathBuf::from(supplied)
    } else {
        let Some(selected) = selected else {
            return Ok(None);
        };
        selected
            .into_path()
            .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?
    };
    let kind = request.kind;
    tauri::async_runtime::spawn_blocking(move || {
        if kind == "recent" && !config::recent_workspaces()?.iter().any(|recent| Path::new(recent) == path) {
            return Err(AppError::new("PATH_NOT_SELECTED", "path is not a recent workspace"));
        }
        let state = app.state::<AppState>();
        state.manual_open_epoch.fetch_add(1, Ordering::SeqCst);
        let current = state.workspaces.for_window(window.label())?;
        let (root, requested_file) = validated_open_target(&path, &kind, current.as_deref())?;
        let id = workspace::fingerprint(root.to_string_lossy().to_lowercase().as_bytes());
        let owner = state.workspaces.owner(&id)?;
        let token = uuid::Uuid::new_v4().to_string();
        let current_workspace_id = current.as_ref().map(|ws| ws.id.clone());
        {
            let mut opens = state.pending_opens.lock().map_err(|_| AppError::new("INTERNAL", "pending open lock"))?;
            opens.retain(|_, pending| pending.caller != window.label());
            opens.insert(token.clone(), PendingWorkspaceOpen {
                caller: window.label().into(), current_workspace_id: current_workspace_id.clone(), root: root.clone(),
                requested_file: requested_file.clone(), mode, target_owner: owner.clone(),
            });
        }
        Ok(Some(json!({"token":token,"target":{"rootName":root.file_name().unwrap_or_default().to_string_lossy(),"rootPath":root.to_string_lossy(),"requestedFile":requested_file},
            "replacesCurrent": mode == OpenMode::Current && current_workspace_id.is_some() && owner.is_none(),
            "currentWorkspaceId":current_workspace_id,"focusedElsewhere":owner.as_deref().is_some_and(|owner|owner != window.label()),"windowLabel":owner})))
    }).await.map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
async fn complete_workspace_open(
    request: OpenTokenRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<WorkspaceInfo> {
    let state = app.state::<AppState>();
    let pending = {
        let mut opens = state
            .pending_opens
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "pending open lock"))?;
        take_pending_workspace_open(&mut opens, &request.token, window.label())?
    };
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_clone.state::<AppState>();
        let kind = if pending.requested_file.is_some() {
            "file"
        } else {
            "folder"
        };
        let selected = pending
            .requested_file
            .as_ref()
            .map_or_else(|| pending.root.clone(), |file| pending.root.join(file));
        let current = state.workspaces.for_window(window.label())?;
        let (root, requested) = validated_open_target(&selected, kind, current.as_deref())?;
        if root != pending.root || requested != pending.requested_file {
            return Err(AppError::new("OPEN_STALE", "selected path changed"));
        }
        open_root_mode(
            &app_clone,
            &window,
            &state,
            &pending.root,
            pending.mode,
            pending.requested_file.as_deref(),
            OpenPreconditions {
                expected_current: Some(pending.current_workspace_id.as_deref()),
                required_target_owner: pending.target_owner.as_deref(),
                ..Default::default()
            },
        )
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
fn cancel_workspace_open(
    request: OpenTokenRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let mut pending = state
        .pending_opens
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "pending open lock"))?;
    if pending
        .get(&request.token)
        .is_some_and(|pending| pending.caller != window.label())
    {
        return Err(AppError::new("OPEN_STALE", "wrong window"));
    }
    Ok(json!({"canceled":pending.remove(&request.token).is_some()}))
}

#[tauri::command]
fn acknowledge_requested_file(
    request: AcknowledgeRequestedFileRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let mut files = state
        .requested_files
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "requested file lock"))?;
    let matched = acknowledge_file_intent(
        &mut files,
        window.label(),
        &request.workspace_id,
        &request.request_id,
    );
    Ok(json!({"acknowledged":matched}))
}

#[tauri::command]
async fn restore_last_workspace(
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<Option<WorkspaceInfo>> {
    if window.label() != "main" {
        return Ok(None);
    }
    let state = app.state::<AppState>();
    if state.restore_started.swap(true, Ordering::SeqCst) {
        return Ok(None);
    }
    if state.workspaces.for_window(window.label())?.is_some() {
        return Ok(None);
    }
    let epoch = state.manual_open_epoch.load(Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let settings = config::read_user()?;
        let Some(path) = config::startup_resume_target(&settings, epoch != 0)? else {
            return Ok(None);
        };
        validated_open_target(&path, "folder", None)
            .map_err(|e| AppError::new("RESUME_UNAVAILABLE", e.detail.unwrap_or_default()))?;
        match open_root_mode(
            &app,
            &window,
            &state,
            &path,
            OpenMode::Current,
            None,
            OpenPreconditions {
                expected_current: Some(None),
                expected_epoch: Some(epoch),
                ..Default::default()
            },
        ) {
            Ok(info) => Ok(Some(info)),
            Err(error) if error.code == "OPEN_STALE" => Ok(None),
            Err(error) => Err(AppError::new(
                "RESUME_UNAVAILABLE",
                error.detail.unwrap_or_default(),
            )),
        }
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
async fn list_recent_workspaces() -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(|| {
        Ok(json!({"workspaces":config::recent_workspaces()?.into_iter().filter_map(|path| { let root = PathBuf::from(&path); if !root.is_dir() { return None; } Some(json!({"path":path,"rootName":root.file_name()?.to_string_lossy()})) }).collect::<Vec<_>>() }))
    }).await.map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
async fn current_workspace(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Option<WorkspaceInfo>> {
    let ws = state.workspaces.for_window(window.label())?;
    let label = window.label().to_owned();
    let requested = ws
        .as_ref()
        .map(|ws| pending_requested_file(&state, &label, &ws.id))
        .transpose()?
        .flatten();
    tauri::async_runtime::spawn_blocking(move || {
        ws.map(|ws| {
            let mut value = info(&ws, false, &label)?;
            value.requested_file = requested;
            Ok(value)
        })
        .transpose()
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

fn create_workspace_inner(
    request: CreateWorkspaceRequest,
    app: &AppHandle,
    window: &WebviewWindow,
    state: &AppState,
) -> AppResult<WorkspaceInfo> {
    if !["empty", "article", "report", "thesis"].contains(&request.template.as_str()) {
        return Err(AppError::new("INVALID_TEMPLATE", request.template));
    }
    validate_workspace_name(&request.name)?;
    let actual = state.workspaces.for_window(window.label())?;
    if actual.as_ref().map(|ws| ws.id.as_str()) != request.expected_current_workspace_id.as_deref()
    {
        return Err(AppError::new("OPEN_STALE", "window workspace changed"));
    }
    let mode = match request.mode.as_deref().unwrap_or("current") {
        "current" => OpenMode::Current,
        "new" => OpenMode::New,
        _ => return Err(AppError::new("INVALID_ARGUMENT", "mode")),
    };
    let parent = PathBuf::from(request.parent_path).canonicalize()?;
    let (root, main) =
        create_authorized_project_files(state, &parent, &request.name, &request.template)?;
    let ws = state.workspaces.open(&root)?;
    if main {
        let project = config::ProjectConfig {
            main_document: Some("main.tex".into()),
            ..Default::default()
        };
        config::set_project(&ws, project)?;
    }
    open_root_mode(
        app,
        window,
        state,
        &root,
        mode,
        None,
        OpenPreconditions {
            expected_current: Some(request.expected_current_workspace_id.as_deref()),
            ..Default::default()
        },
    )
}

fn create_authorized_project_files(
    state: &AppState,
    parent: &Path,
    name: &str,
    template: &str,
) -> AppResult<(PathBuf, bool)> {
    let mut selected_roots = state
        .selected_roots
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "selected roots lock"))?;
    if !selected_roots.contains(parent) {
        return Err(AppError::new(
            "PATH_NOT_SELECTED",
            "Choose the parent folder through the native picker",
        ));
    }
    let created = create_project_files(parent, name, template)?;
    selected_roots.remove(parent);
    Ok(created)
}

fn create_project_files(parent: &Path, name: &str, template: &str) -> AppResult<(PathBuf, bool)> {
    if !["empty", "article", "report", "thesis"].contains(&template) {
        return Err(AppError::new("INVALID_TEMPLATE", template));
    }
    validate_workspace_name(name)?;
    let root = parent.join(name);
    fs::create_dir(&root)?;
    let main = match template {
        "empty" => false,
        "article" | "report" | "thesis" => {
            let class = if template == "article" {
                "article"
            } else {
                "report"
            };
            let title = if template == "thesis" {
                "Thesis"
            } else {
                "Untitled"
            };
            workspace::atomic_create(&root.join("main.tex"), format!("\\documentclass{{{class}}}\n\\title{{{title}}}\n\\author{{}}\n\\begin{{document}}\n\\maketitle\n\n\\end{{document}}\n").as_bytes())?;
            true
        }
        _ => return Err(AppError::new("INVALID_TEMPLATE", template)),
    };
    Ok((root, main))
}

fn validate_workspace_name(name: &str) -> AppResult<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\'])
        || workspace::invalid_windows_name(name)
    {
        Err(AppError::new("INVALID_NAME", name))
    } else {
        Ok(())
    }
}

#[tauri::command]
async fn create_workspace(
    request: CreateWorkspaceRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<WorkspaceInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        create_workspace_inner(request, &app, &window, &state)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

fn service_error(error: latex_services::ServiceError) -> AppError {
    AppError::new(&error.code, error.detail)
}

fn selected_distribution() -> AppResult<latex_services::Distribution> {
    let settings = config::read_user()?;
    selected_distribution_for_settings(&settings)
}

fn selected_distribution_for_settings(
    settings: &config::UserSettings,
) -> AppResult<latex_services::Distribution> {
    let distributions =
        latex_services::detect_distributions(settings.tex_bin_path.as_deref().map(Path::new));
    distributions.into_iter().next().ok_or_else(|| {
        AppError::new(
            "NO_TEX_DISTRIBUTION",
            "Install MiKTeX or TeX Live, or select its bin directory in settings",
        )
    })
}

#[tauri::command]
fn detect_tex() -> AppResult<Value> {
    let settings = config::read_user()?;
    let installations = latex_services::detect_distributions(settings.tex_bin_path.as_deref().map(Path::new)).into_iter().map(|d| json!({"kind":d.kind,"binPath":d.bin_dir,"latexmk":d.programs.contains_key("latexmk"),"make4ht":d.programs.contains_key("make4ht"),"synctex":d.programs.contains_key("synctex")})).collect::<Vec<_>>();
    Ok(json!({"installations":installations,"selected":settings.tex_bin_path}))
}
#[tauri::command]
fn get_support_diagnostics(app: AppHandle) -> AppResult<Value> {
    let settings = config::read_user()?;
    let distributions = latex_services::detect_distributions(settings.tex_bin_path.as_deref().map(Path::new)).into_iter().map(|distribution|json!({"kind":distribution.kind,"latexmk":distribution.programs.contains_key("latexmk"),"make4ht":distribution.programs.contains_key("make4ht"),"synctex":distribution.programs.contains_key("synctex")})).collect::<Vec<_>>();
    Ok(
        json!({"appVersion":app.package_info().version.to_string(),"tauriVersion":tauri::VERSION,"os":std::env::consts::OS,"architecture":std::env::consts::ARCH,"distributions":distributions,"texlabAvailable":lsp_sidecar(&app, "texlab").is_ok(),"ltexAvailable":lsp_sidecar(&app, "ltex").is_ok(),"updateConfigured":release_updater(&app).is_ok(),"documentDataIncluded":false}),
    )
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildWireRequest {
    workspace_id: String,
    main_document: String,
    target: String,
    profile_id: String,
    reason: String,
    workspace_revision: u64,
}

struct PreparedServiceBuild {
    request: latex_services::BuildRequest,
    profile_id: String,
    pdf_engine_resolution: Option<config::PdfEngineResolution>,
}

fn with_pdf_engine_resolution(
    mut payload: Value,
    resolution: Option<config::PdfEngineResolution>,
) -> Value {
    if let Some(resolution) = resolution {
        payload["pdfEngineResolution"] = json!(resolution);
    }
    payload
}

fn resolve_pdf_build_engine(
    ws: &workspace::Workspace,
    project: &config::ProjectConfig,
    wire: &BuildWireRequest,
) -> AppResult<config::PdfEngineResolution> {
    if wire.target != "pdf"
        || !project.configured_pdf_engine().is_some_and(|engine| {
            wire.profile_id.strip_prefix("latexmk:") == Some(config::pdf_engine_name(engine))
        })
        || project.main_document.as_deref() != Some(wire.main_document.as_str())
    {
        return Err(AppError::new(
            "STALE_BUILD",
            "The selected main document or PDF profile changed",
        ));
    }
    project
        .resolve_pdf_engine(ws, project.main_document.as_deref())
        .ok_or_else(|| AppError::new("BUILD_FAILED", "PDF engine not configured"))
}

fn service_build_request(
    ws: &workspace::Workspace,
    wire: &BuildWireRequest,
) -> AppResult<PreparedServiceBuild> {
    let revision = wire.workspace_revision;
    if !ws.accepts_revision(revision) {
        return Err(AppError::new("STALE_BUILD", "Workspace revision changed"));
    }
    ws.resolve(&wire.main_document)?;
    if !["idle", "save", "interval", "manual"].contains(&wire.reason.as_str()) {
        return Err(AppError::new("BUILD_FAILED", "invalid build reason"));
    }
    let mut project = config::get_project(ws)?;
    let main = resolve_project_main_document(ws, &project)
        .ok_or_else(|| AppError::new("STALE_BUILD", "The main document is no longer available"))?;
    if main.path != wire.main_document {
        return Err(AppError::new("STALE_BUILD", "The main document changed"));
    }
    project.main_document = Some(main.path);
    let target = match wire.target.as_str() {
        "pdf" => latex_services::BuildTarget::Pdf,
        "html" => latex_services::BuildTarget::Html,
        _ => return Err(AppError::new("BUILD_FAILED", "invalid target")),
    };
    let (profile, pdf_engine_resolution) = match wire.profile_id.as_str() {
        "latexmk:pdflatex" | "latexmk:xelatex" | "latexmk:lualatex" => {
            let resolution = resolve_pdf_build_engine(ws, &project, wire)?;
            (
                latex_services::BuildProfile::Latexmk {
                    engine: resolution.engine,
                    shell_escape: false,
                    use_project_rc: ws.root.join(".latexmkrc").is_file(),
                },
                Some(resolution),
            )
        }
        "make4ht" => (
            latex_services::BuildProfile::Make4ht {
                use_project_mk4: ws
                    .root
                    .join(Path::new(&wire.main_document).with_extension("mk4"))
                    .is_file(),
            },
            None,
        ),
        id => {
            let custom = project
                .custom_profiles
                .iter()
                .find(|p| p.id == id && p.target == wire.target)
                .ok_or_else(|| AppError::new("BUILD_FAILED", "profile not found"))?;
            let executable = PathBuf::from(&custom.executable);
            (
                latex_services::BuildProfile::Custom {
                    executable,
                    args: custom.args.clone(),
                    working_directory: PathBuf::from(&custom.working_directory),
                    environment: custom.environment.clone(),
                    output_path: PathBuf::from(&custom.output_path),
                },
                None,
            )
        }
    };
    let settings = config::read_user()?;
    let package_mode = match settings.package_install_mode.as_str() {
        "automatic" => latex_services::PackageMode::Automatic,
        "never" => latex_services::PackageMode::Never,
        _ => latex_services::PackageMode::Confirm,
    };
    let mut request = latex_services::BuildRequest {
        workspace: ws.root.clone(),
        main_document: PathBuf::from(&wire.main_document),
        target,
        profile,
        revision,
        package_mode,
        trusted_fingerprint: None,
        output_directory: project.output_directory.map(PathBuf::from),
    };
    if let Some(fingerprint) = latex_services::trust_fingerprint(&request).map_err(service_error)? {
        if config::project_trusted(ws, &fingerprint)? {
            request.trusted_fingerprint = Some(fingerprint);
        }
    }
    if !ws.accepts_revision(revision) {
        return Err(AppError::new("STALE_BUILD", "Workspace revision changed"));
    }
    let profile_id = pdf_engine_resolution.map_or_else(
        || wire.profile_id.clone(),
        |resolution| format!("latexmk:{}", config::pdf_engine_name(resolution.engine)),
    );
    Ok(PreparedServiceBuild {
        request,
        profile_id,
        pdf_engine_resolution,
    })
}

#[tauri::command]
fn get_build_trust_fingerprint(
    request: BuildWireRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let PreparedServiceBuild {
        request: build,
        profile_id,
        pdf_engine_resolution,
    } = service_build_request(&ws, &request)?;
    let fingerprint = latex_services::trust_fingerprint(&build).map_err(service_error)?;
    if let Some(ref fingerprint) = fingerprint {
        state
            .pending_trust
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "trust lock"))?
            .insert(fingerprint.clone(), request.clone());
    }
    let mut review_text = format!(
        "Profile: {}\nTarget: {}\nMain document: {}\n",
        profile_id, request.target, request.main_document
    );
    if let latex_services::BuildProfile::Custom {
        executable,
        args,
        working_directory,
        environment,
        output_path,
    } = &build.profile
    {
        review_text.push_str(&format!("Executable: {}\nArguments: {:?}\nWorking directory: {}\nEnvironment: {:?}\nOutput: {}\n", executable.display(), args, working_directory.display(), environment, output_path.display()));
    }
    for script in [
        ws.root.join(".latexmkrc"),
        ws.root
            .join(Path::new(&request.main_document).with_extension("mk4")),
        ws.root.join(".make4ht"),
    ] {
        if script.is_file()
            && script.canonicalize()?.starts_with(&ws.root)
            && fs::metadata(&script)?.len() <= 256 * 1024
        {
            review_text.push_str(&format!(
                "\n--- {} ---\n{}\n",
                script.display(),
                fs::read_to_string(&script).unwrap_or_else(|_| "[non-text script]".into())
            ));
        }
    }
    Ok(with_pdf_engine_resolution(
        json!({"recipeFingerprint":fingerprint,"trusted":fingerprint.as_deref().is_some_and(|f| config::project_trusted(&ws,f).unwrap_or(false)),"reviewText":review_text,"profileId":profile_id}),
        pdf_engine_resolution,
    ))
}

fn wire_diagnostic(diagnostic: &latex_services::Diagnostic, workspace_root: &Path) -> Value {
    let file = diagnostic.file.as_deref();
    let uri = file.and_then(|file| {
        let path = Path::new(file);
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            workspace_root.join(file.replace('\\', "/"))
        };
        let absolute = candidate.canonicalize().ok()?;
        let relative = absolute.strip_prefix(workspace_root).ok()?;
        (!relative.as_os_str().is_empty()).then(|| relative.to_string_lossy().replace('\\', "/"))
    });
    let source = match diagnostic.source.as_str() {
        "texlab" => "texlab",
        "ltex" => "ltex",
        "make4ht" => "make4ht",
        _ => "latexmk",
    };
    let severity = match diagnostic.severity.to_ascii_lowercase().as_str() {
        "error" => "error",
        "warning" | "warn" => "warning",
        _ => "information",
    };
    let line = diagnostic.line.filter(|line| *line > 0);
    let range = uri
        .as_ref()
        .and(line)
        .map(|line| json!({"startLine":line - 1,"startColumn":0,"endLine":line - 1,"endColumn":1}));
    let mut value = json!({"source":source,"uri":uri,"range":range,"severity":severity,"message":diagnostic.message});
    if let Some(file) = file.filter(|_| uri.is_none()) {
        value["externalLocation"] = match line {
            Some(line) => json!({"path":file,"line":line}),
            None => json!({"path":file}),
        };
    }
    value
}

const MAX_STORED_BUILD_LOG_BYTES: usize = 1024 * 1024;

fn bounded_build_log(log: &str) -> (&str, bool) {
    if log.len() <= MAX_STORED_BUILD_LOG_BYTES {
        return (log, false);
    }
    let mut end = MAX_STORED_BUILD_LOG_BYTES;
    while !log.is_char_boundary(end) {
        end -= 1;
    }
    (&log[..end], true)
}

fn record_build_started(
    builds: &mut HashMap<String, Value>,
    build_id: &str,
    revision: u64,
) -> Option<Value> {
    let build = builds.get_mut(build_id)?;
    if build.get("state").and_then(Value::as_str) != Some("queued") {
        return None;
    }
    build["state"] = json!("running");
    build["workspaceRevision"] = json!(revision);
    Some(build.clone())
}

fn record_build_log(
    builds: &mut HashMap<String, Value>,
    build_id: &str,
    text: &str,
    stage: Option<LatexmkStage>,
) -> Option<(Option<Value>, u64)> {
    let build = builds.get_mut(build_id)?.as_object_mut()?;
    let state = build.get("state").and_then(Value::as_str);
    if !matches!(state, Some("queued" | "running")) {
        return None;
    }
    let mut report_progress = state == Some("queued");
    if report_progress {
        build.insert("state".into(), json!("running"));
    }
    let sequence = build
        .get("logSequence")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1);
    build.insert("logSequence".into(), json!(sequence));
    let current = build.get("log").and_then(Value::as_str).unwrap_or("");
    let remaining = MAX_STORED_BUILD_LOG_BYTES.saturating_sub(current.len());
    let mut append_end = text.len().min(remaining);
    while !text.is_char_boundary(append_end) {
        append_end -= 1;
    }
    if append_end > 0 {
        let mut next = String::with_capacity(current.len() + append_end);
        next.push_str(current);
        next.push_str(&text[..append_end]);
        build.insert("log".into(), json!(next));
    }
    if append_end < text.len() {
        build.insert("logTruncated".into(), json!(true));
    }
    if let Some(stage) = stage {
        let stage = json!(stage);
        if build.get("stage") != Some(&stage) {
            build.insert("stage".into(), stage);
            report_progress = true;
        }
    }
    // The full log remains available in get_build and streams separately as buildLog.
    let progress = report_progress.then(|| {
        Value::Object(
            build
                .iter()
                .filter(|(key, _)| key.as_str() != "log")
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        )
    });
    Some((progress, sequence))
}

fn finished_build_payload(
    result: latex_services::BuildResult,
    workspace_id: &str,
    build_id: &str,
    target: &str,
    profile_id: &str,
    workspace_root: &Path,
    main_document: &str,
) -> Value {
    let mut payload = json!({"workspaceId":workspace_id,"buildId":build_id,"workspaceRevision":result.revision,"mainDocument":main_document,"target":target,"profileId":profile_id,"state":format!("{:?}",result.state).to_lowercase(),"artifactId":result.artifact.as_ref().map(|a|a.id.clone()),"message":result.error,"missingPackage":latex_services::missing_package(&result.log),"log":result.log,"diagnostics":result.diagnostics.iter().map(|diagnostic|wire_diagnostic(diagnostic,workspace_root)).collect::<Vec<_>>() });
    if let Some(code) = result.error_code {
        payload["errorCode"] = json!(code);
    }
    payload
}

#[tauri::command]
async fn start_build(
    request: BuildWireRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let task_ws = ws.clone();
    let task_request = request.clone();
    let (prepared, distribution) = tauri::async_runtime::spawn_blocking(move || {
        let mut prepared = service_build_request(&task_ws, &task_request)?;
        let build = &mut prepared.request;
        if build.trusted_fingerprint.is_none() {
            match &mut build.profile {
                latex_services::BuildProfile::Latexmk { use_project_rc, .. } => {
                    *use_project_rc = false
                }
                latex_services::BuildProfile::Make4ht { use_project_mk4 } => {
                    *use_project_mk4 = false
                }
                latex_services::BuildProfile::Custom { .. } => {
                    return Err(AppError::new(
                        "PROJECT_UNTRUSTED",
                        latex_services::trust_fingerprint(build)
                            .map_err(service_error)?
                            .unwrap_or_default(),
                    ));
                }
            }
        }
        Ok((prepared, selected_distribution()?))
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))??;
    let PreparedServiceBuild {
        request: build,
        profile_id,
        pdf_engine_resolution,
    } = prepared;
    let mut latexmk_progress = (build.target == latex_services::BuildTarget::Pdf
        && matches!(&build.profile, latex_services::BuildProfile::Latexmk { .. }))
    .then(LatexmkProgress::default);
    let build_id = uuid::Uuid::new_v4().to_string();
    let revision = build.revision;
    if !ws.accepts_revision(revision) {
        return Err(AppError::new("STALE_BUILD", "Workspace revision changed"));
    }
    let event = with_pdf_engine_resolution(
        json!({"workspaceId":ws.id,"buildId":build_id,"workspaceRevision":revision,"mainDocument":request.main_document,"target":request.target,"profileId":profile_id,"state":"queued","log":"","logSequence":0,"diagnostics":[]}),
        pdf_engine_resolution,
    );
    let response = with_pdf_engine_resolution(
        json!({"buildId":build_id,"state":"queued","profileId":profile_id}),
        pdf_engine_resolution,
    );
    state
        .builds
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "build lock"))?
        .insert(build_id.clone(), event.clone());
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "buildProgress",
        event,
    );
    let results = state.builds.clone();
    let coordinator = state.build_coordinator.clone();
    let window_label = window.label().to_owned();
    let workspace_id = ws.id.clone();
    let main_document = request.main_document.clone();
    let workspace_root = ws.root.clone();
    let target = request.target.clone();
    let id_for_task = build_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let progress_app = app.clone();
        let progress_label = window_label.clone();
        let progress_workspace_id = workspace_id.clone();
        let progress_build_id = id_for_task.clone();
        let progress_results = results.clone();
        let started_app = app.clone();
        let started_label = window_label.clone();
        let started_results = results.clone();
        let started_build_id = id_for_task.clone();
        let result = coordinator.build_with_progress_and_start(
            build,
            &distribution,
            move |started| {
                let running = started_results.lock().ok().and_then(|mut builds| {
                    record_build_started(&mut builds, &started_build_id, started.revision)
                });
                if let Some(running) = running {
                    if let Some(window) = started_app.get_webview_window(&started_label) {
                        let _ = window.emit_to(
                            tauri::EventTarget::webview_window(window.label()),
                            "buildProgress",
                            running,
                        );
                    }
                }
            },
            move |chunk| {
                let stage = if chunk.stream == "stdout" && !chunk.truncated {
                    latexmk_progress
                        .as_mut()
                        .and_then(|progress| progress.observe_stdout(&chunk.text))
                } else {
                    None
                };
                let recorded = progress_results.lock().ok().and_then(|mut builds| {
                    record_build_log(&mut builds, &progress_build_id, &chunk.text, stage)
                });
                if let (Some((progress, sequence)), Some(window)) =
                    (recorded, progress_app.get_webview_window(&progress_label))
                {
                    if let Some(progress) = progress {
                        let _ = window.emit_to(
                            tauri::EventTarget::webview_window(window.label()),
                            "buildProgress",
                            progress,
                        );
                    }
                    let _ = window.emit_to(
                        tauri::EventTarget::webview_window(window.label()),
                        "buildLog",
                        json!({
                            "workspaceId":progress_workspace_id,
                            "buildId":progress_build_id,
                            "workspaceRevision":chunk.revision,
                            "stream":chunk.stream,
                            "text":chunk.text,
                            "truncated":chunk.truncated,
                            "sequence":sequence,
                        }),
                    );
                }
            },
        );
        let successful_pdf = result
            .as_ref()
            .ok()
            .filter(|result| result.state == latex_services::BuildState::Succeeded)
            .and_then(|result| result.artifact.as_ref())
            .filter(|artifact| artifact.target == latex_services::BuildTarget::Pdf)
            .cloned();
        let finished = match result {
            Ok(result) => finished_build_payload(
                result,
                &workspace_id,
                &id_for_task,
                &target,
                &profile_id,
                &workspace_root,
                &main_document,
            ),
            Err(error) => {
                json!({"workspaceId":workspace_id,"buildId":id_for_task,"workspaceRevision":revision,"mainDocument":main_document,"target":target,"profileId":profile_id,"state":"failed","errorCode":error.code,"message":error.detail,"log":"","diagnostics":[]})
            }
        };
        let mut finished = with_pdf_engine_resolution(finished, pdf_engine_resolution);
        if let Some(log) = finished
            .get("log")
            .and_then(Value::as_str)
            .map(str::to_owned)
        {
            let (bounded, truncated) = bounded_build_log(&log);
            if truncated {
                finished["logTruncated"] = json!(true);
            }
            finished["log"] = json!(bounded);
        }
        if let Ok(mut map) = results.lock() {
            if let Some(pdf) = successful_pdf.filter(|artifact| {
                ws.accepts_revision(artifact.revision)
                    && coordinator
                        .last_good(&ws.root, artifact.target)
                        .is_some_and(|latest| latest.id == artifact.id)
            }) {
                let _ = pdf_restore::remember(&ws, &main_document, &pdf);
            }
            finished["logSequence"] = map
                .get(&id_for_task)
                .and_then(|previous| previous.get("logSequence"))
                .cloned()
                .unwrap_or_else(|| json!(0));
            if finished
                .get("log")
                .and_then(Value::as_str)
                .is_some_and(str::is_empty)
            {
                if let Some(previous) = map.get(&id_for_task) {
                    finished["log"] = previous.get("log").cloned().unwrap_or_else(|| json!(""));
                    if previous.get("logTruncated") == Some(&json!(true)) {
                        finished["logTruncated"] = json!(true);
                    }
                }
            }
            map.insert(id_for_task.clone(), finished.clone());
        }
        if let Some(w) = app.get_webview_window(&window_label) {
            let _ = w.emit_to(
                tauri::EventTarget::webview_window(w.label()),
                "buildFinished",
                finished,
            );
        }
    });
    Ok(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildIdRequest {
    workspace_id: String,
    build_id: String,
}
#[tauri::command]
fn cancel_build(
    request: BuildIdRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let builds = state
        .builds
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "build lock"))?;
    if builds
        .get(&request.build_id)
        .and_then(|build| build.get("workspaceId"))
        .and_then(Value::as_str)
        != Some(&request.workspace_id)
    {
        return Err(AppError::new("BUILD_NOT_FOUND", request.build_id));
    }
    drop(builds);
    state.build_coordinator.cancel(&ws.root);
    Ok(json!({"canceled":true}))
}
#[tauri::command]
fn get_build(
    request: BuildIdRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    state
        .builds
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "build lock"))?
        .get(&request.build_id)
        .filter(|build| {
            build.get("workspaceId").and_then(Value::as_str) == Some(&request.workspace_id)
        })
        .cloned()
        .ok_or_else(|| AppError::new("BUILD_NOT_FOUND", request.build_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactRequest {
    workspace_id: String,
    target: String,
}
fn last_artifact(
    state: &AppState,
    window: &WebviewWindow,
    request: &ArtifactRequest,
) -> AppResult<Option<latex_services::Artifact>> {
    let ws = owned(state, window, &request.workspace_id)?;
    let target = match request.target.as_str() {
        "pdf" => latex_services::BuildTarget::Pdf,
        "html" => latex_services::BuildTarget::Html,
        _ => return Err(AppError::new("ARTIFACT_INVALID", "target")),
    };
    Ok(state.build_coordinator.last_good(&ws.root, target))
}
fn host_build_id_for_artifact(
    builds: &HashMap<String, Value>,
    workspace_id: &str,
    artifact_id: &str,
) -> Option<String> {
    builds.values().find_map(|build| {
        if build.get("workspaceId")?.as_str()? == workspace_id
            && build.get("artifactId")?.as_str()? == artifact_id
            && build.get("state")?.as_str()? == "succeeded"
        {
            build.get("buildId")?.as_str().map(str::to_owned)
        } else {
            None
        }
    })
}
#[tauri::command]
async fn get_artifact(
    request: ArtifactRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Option<Value>> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let artifact = match last_artifact(&state, &window, &request)? {
        None if request.target == "pdf" => {
            let ws = ws.clone();
            let coordinator = state.build_coordinator.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let restored = pdf_restore::restore(&ws)?;
                Ok::<_, AppError>(restored.and_then(|artifact| {
                    coordinator.register_restored_artifact(&ws.root, artifact)
                }))
            })
            .await
            .map_err(|error| AppError::new("INTERNAL", error.to_string()))??
        }
        artifact => artifact,
    };
    let Some(artifact) = artifact else {
        return Ok(None);
    };
    let host_build_id = {
        let builds = state
            .builds
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "build lock"))?;
        host_build_id_for_artifact(&builds, &ws.id, &artifact.id)
            .unwrap_or_else(|| artifact.id.clone())
    };
    let path = artifact.path.canonicalize()?;
    if !path.starts_with(&ws.root) {
        return Err(AppError::new("ARTIFACT_INVALID", "outside workspace"));
    }
    let byte_length = fs::metadata(&path)?.len();
    if byte_length > 512 * 1024 * 1024 {
        return Err(AppError::new(
            "ARTIFACT_TOO_LARGE",
            "512 MiB artifact limit",
        ));
    }
    let inline = byte_length <= 8 * 1024 * 1024;
    let bytes = if inline {
        workspace::read_bounded(&path, 8 * 1024 * 1024)?
    } else {
        Vec::new()
    };
    let mut assets = serde_json::Map::new();
    if request.target == "html" {
        let parent = path.parent().unwrap();
        let mut asset_budget = 16 * 1024 * 1024usize;
        for entry in fs::read_dir(parent)?.flatten().take(200) {
            let asset_path = entry.path();
            if asset_path == path || !asset_path.is_file() || asset_path.is_symlink() {
                continue;
            }
            let size = fs::metadata(&asset_path)?.len() as usize;
            if size > 4 * 1024 * 1024 || size > asset_budget {
                continue;
            }
            let data = workspace::read_bounded(&asset_path, size)?;
            asset_budget -= data.len();
            let name = entry.file_name().to_string_lossy().into_owned();
            assets.insert(name, json!({"mimeType":mime_for(&asset_path),"dataBase64":base64::engine::general_purpose::STANDARD.encode(data)}));
        }
    }
    let stale = artifact.restored_from_disk || artifact.revision < ws.revision();
    Ok(Some(
        json!({"artifactId":artifact.id,"target":request.target,"mimeType":mime_for(&path),"dataBase64":if inline { base64::engine::general_purpose::STANDARD.encode(&bytes) } else { String::new() },"byteLength":byte_length,"assets":assets,"stale":stale,"buildId":host_build_id,"workspaceRevision":artifact.revision}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactChunkRequest {
    workspace_id: String,
    target: String,
    artifact_id: String,
    offset: u64,
    length: usize,
}
#[tauri::command]
fn read_artifact_chunk(
    request: ArtifactChunkRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.length == 0 || request.length > 1024 * 1024 {
        return Err(AppError::new("ARTIFACT_INVALID", "chunk length"));
    }
    let artifact_request = ArtifactRequest {
        workspace_id: request.workspace_id,
        target: request.target,
    };
    let artifact = last_artifact(&state, &window, &artifact_request)?
        .ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", "no last good artifact"))?;
    if artifact.id != request.artifact_id {
        return Err(AppError::new("STALE_BUILD", "artifact changed"));
    }
    let path = artifact.path.canonicalize()?;
    if !path.starts_with(&ws.root) {
        return Err(AppError::new("ARTIFACT_INVALID", "outside workspace"));
    }
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path)?;
    let total = file.metadata()?.len();
    if total > 512 * 1024 * 1024 {
        return Err(AppError::new(
            "ARTIFACT_TOO_LARGE",
            "512 MiB artifact limit",
        ));
    }
    if request.offset > total {
        return Err(AppError::new("ARTIFACT_INVALID", "offset"));
    }
    file.seek(SeekFrom::Start(request.offset))?;
    let mut data = vec![0; request.length.min((total - request.offset) as usize)];
    file.read_exact(&mut data)?;
    Ok(
        json!({"artifactId":artifact.id,"offset":request.offset,"dataBase64":base64::engine::general_purpose::STANDARD.encode(&data),"done":request.offset + data.len() as u64 >= total}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreparePackageRequest {
    workspace_id: String,
    package: String,
    main_document: String,
    workspace_revision: u64,
}

fn ensure_matching_failed_build(
    builds: &HashMap<String, Value>,
    request: &PreparePackageRequest,
) -> AppResult<()> {
    if builds.values().any(|build| {
        build["workspaceId"] == request.workspace_id
            && build["workspaceRevision"] == request.workspace_revision
            && build["mainDocument"] == request.main_document
            && build["state"] == "failed"
            && build["missingPackage"] == request.package
    }) {
        Ok(())
    } else {
        Err(AppError::new(
            "PACKAGE_ACTION_STALE",
            "No matching failed build contains this missing TeX file",
        ))
    }
}

fn validate_package_scan_paths(
    ws: &workspace::Workspace,
    scan: &latex_services::DependencyScan,
) -> AppResult<()> {
    for file in &scan.sources {
        let relative = file.relative_path.to_str().ok_or_else(|| {
            AppError::new("PATH_OUTSIDE_WORKSPACE", "non-Unicode TeX source path")
        })?;
        ws.resolve(&relative.replace('\\', "/"))?;
    }
    for dependency in &scan.dependencies {
        let relative = dependency.source.to_str().ok_or_else(|| {
            AppError::new("PATH_OUTSIDE_WORKSPACE", "non-Unicode TeX source path")
        })?;
        ws.resolve(&relative.replace('\\', "/"))?;
    }
    Ok(())
}

fn ensure_package_scan_current(
    ws: &workspace::Workspace,
    main_document: &str,
    workspace_revision: u64,
    prepared: &latex_services::DependencyScan,
) -> AppResult<()> {
    if ws.revision() != workspace_revision {
        return Err(AppError::new(
            "PACKAGE_ACTION_STALE",
            "Workspace revision changed",
        ));
    }
    ws.resolve(main_document)?;
    let fresh = latex_services::discover_literal_dependencies(&ws.root, Path::new(main_document))
        .map_err(service_error)?;
    validate_package_scan_paths(ws, &fresh)?;
    if &fresh != prepared || ws.revision() != workspace_revision {
        return Err(AppError::new(
            "PACKAGE_ACTION_STALE",
            "TeX sources changed; review the package list again",
        ));
    }
    Ok(())
}

fn package_mode(settings: &config::UserSettings) -> latex_services::PackageMode {
    match settings.package_install_mode.as_str() {
        "automatic" => latex_services::PackageMode::Automatic,
        "never" => latex_services::PackageMode::Never,
        _ => latex_services::PackageMode::Confirm,
    }
}

fn finished_package_install_payload(
    actions: &[latex_services::PackageAction],
    installed: Vec<String>,
    log: String,
) -> AppResult<Value> {
    let expected: Vec<_> = actions
        .iter()
        .map(|action| action.package.clone())
        .collect();
    if installed != expected {
        return Err(AppError::new(
            "PACKAGE_INSTALL_FAILED",
            "Package manager did not complete the reviewed batch",
        ));
    }
    Ok(json!({"installed":true,"packages":installed,"log":log}))
}

struct PackagePlan {
    missing_files: Vec<String>,
    unresolved_files: Vec<String>,
    actions: Vec<latex_services::PackageAction>,
}

const MAX_REVIEWED_PACKAGE_ACTIONS: usize = 32;

fn plan_package_actions(
    files: impl IntoIterator<Item = String>,
    mode: latex_services::PackageMode,
    mut available: impl FnMut(&str) -> Result<bool, latex_services::ServiceError>,
    mut action_for: impl FnMut(
        &str,
        latex_services::PackageMode,
    )
        -> Result<latex_services::PackageAction, latex_services::ServiceError>,
) -> AppResult<PackagePlan> {
    let mut plan = PackagePlan {
        missing_files: Vec::new(),
        unresolved_files: Vec::new(),
        actions: Vec::new(),
    };
    let mut seen_files = HashSet::new();
    let mut seen_owners = HashSet::new();
    for (index, file) in files.into_iter().enumerate() {
        if !seen_files.insert(file.clone()) {
            continue;
        }
        match available(&file) {
            Ok(true) if index == 0 => {
                plan.missing_files.push(file.clone());
                plan.unresolved_files.push(file);
                continue;
            }
            Ok(true) => continue,
            Ok(false) => {}
            Err(error) if error.code == "PACKAGE_PROBE_FAILED" && index == 0 => {}
            Err(error)
                if [
                    "PACKAGE_PROBE_FAILED",
                    "PACKAGE_OWNER_UNKNOWN",
                    "PACKAGE_INVALID",
                ]
                .contains(&error.code.as_str()) =>
            {
                plan.missing_files.push(file.clone());
                plan.unresolved_files.push(file);
                continue;
            }
            Err(error) => return Err(service_error(error)),
        }
        plan.missing_files.push(file.clone());
        if mode == latex_services::PackageMode::Never {
            plan.unresolved_files.push(file);
            continue;
        }
        match action_for(&file, mode) {
            Ok(action) if seen_owners.insert(action.package.clone()) => {
                if plan.actions.len() < MAX_REVIEWED_PACKAGE_ACTIONS {
                    plan.actions.push(action);
                } else {
                    plan.unresolved_files.push(file);
                }
            }
            Ok(_) => {}
            Err(error)
                if ["PACKAGE_OWNER_UNKNOWN", "TOOL_MISSING", "PACKAGE_INVALID"]
                    .contains(&error.code.as_str()) =>
            {
                plan.unresolved_files.push(file)
            }
            Err(error) => return Err(service_error(error)),
        }
    }
    Ok(plan)
}

#[tauri::command]
async fn prepare_package_install(
    request: PreparePackageRequest,
    window: WebviewWindow,
    app: AppHandle,
) -> AppResult<Value> {
    let ws = owned(&app.state::<AppState>(), &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if request.workspace_revision != ws.revision() {
            return Err(AppError::new("PACKAGE_ACTION_STALE", "Workspace revision changed"));
        }
        ws.resolve(&request.main_document)?;
        {
            let builds = state.builds.lock()
                .map_err(|_| AppError::new("INTERNAL", "build lock"))?;
            ensure_matching_failed_build(&builds, &request)?;
        }
        let settings = config::read_user()?;
        let distribution = selected_distribution_for_settings(&settings)?;
        let mode = package_mode(&settings);
        let scan = latex_services::discover_literal_dependencies(
            &ws.root,
            Path::new(&request.main_document),
        )
        .map_err(service_error)?;
        validate_package_scan_paths(&ws, &scan)?;
        let plan = plan_package_actions(
            std::iter::once(request.package.clone())
                .chain(scan.dependencies.iter().map(|dependency| dependency.file.clone())),
            mode,
            |file| latex_services::tex_file_available(&distribution, file),
            |file, mode| latex_services::package_action(&distribution, file, mode),
        )?;
        if ws.revision() != request.workspace_revision {
            return Err(AppError::new("PACKAGE_ACTION_STALE", "Workspace revision changed"));
        }
        let can_install = mode != latex_services::PackageMode::Never && !plan.actions.is_empty();
        let packages: Vec<String> = plan.actions.iter().map(|action| action.package.clone()).collect();
        let manual_instruction = if settings.language == "de" {
            match distribution.kind {
                latex_services::DistributionKind::Miktex => "Installieren Sie nicht auflösbare TeX-Dateien mit der MiKTeX Console und starten Sie den Build erneut.",
                _ => "Installieren Sie nicht auflösbare TeX-Dateien mit tlmgr und den Rechten Ihrer TeX-Installation. Starten Sie danach den Build erneut.",
            }
        } else {
            match distribution.kind {
                latex_services::DistributionKind::Miktex => "Install unresolved TeX files with MiKTeX Console, then retry the build.",
                _ => "Install unresolved TeX files with tlmgr using your TeX installation's permissions, then retry the build.",
            }
        };
        let token = uuid::Uuid::new_v4().to_string();
        let response = json!({"token":token,"packages":packages,"missingFiles":plan.missing_files,"unresolvedFiles":plan.unresolved_files,"canInstall":can_install,"requiresConfirmation":mode == latex_services::PackageMode::Confirm && can_install,"manualInstruction":manual_instruction,"dynamicReferencesSkipped":scan.dynamic_references_skipped});
        {
            let mut pending_actions = state.package_actions.lock()
                .map_err(|_| AppError::new("INTERNAL", "package lock"))?;
            replace_pending_package_action(&mut pending_actions, token, PendingPackageAction {
                workspace_id: request.workspace_id,
                main_document: request.main_document,
                initial_missing_file: request.package,
                workspace_revision: request.workspace_revision,
                scan,
                actions: plan.actions,
                context: package_context(&settings, &distribution),
            });
        }
        Ok(response)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallPackageRequest {
    workspace_id: String,
    token: String,
    approved: bool,
}
#[tauri::command]
async fn install_package(
    request: InstallPackageRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<Value> {
    let ws = owned(&app.state::<AppState>(), &window, &request.workspace_id)?;
    let progress_label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let token = request.token;
        let cancellation = latex_services::PackageInstallCancellation::default();
        let pending = {
            let mut actions = state
                .package_actions
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "package lock"))?;
            let pending = take_pending_package_action(&mut actions, &request.workspace_id, &token)?;
            if !request.approved || pending.actions.is_empty() {
                return Err(AppError::new(
                    "PACKAGE_INSTALL_DENIED",
                    "installation was not approved or is unavailable",
                ));
            }
            let mut active = state
                .package_installs
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "package install lock"))?;
            register_active_package_install(
                &mut active,
                token.clone(),
                ActivePackageInstall {
                    workspace_id: pending.workspace_id.clone(),
                    distribution_bin_dir: pending.context.distribution_bin_dir.clone(),
                    cancellation: cancellation.clone(),
                },
            )?;
            pending
        };
        let _active_guard = ActivePackageInstallGuard {
            active: &state.package_installs,
            token: token.clone(),
        };
        let current_settings = config::read_user()?;
        let current_distribution = selected_distribution_for_settings(&current_settings)?;
        ensure_package_scan_current(
            &ws,
            &pending.main_document,
            pending.workspace_revision,
            &pending.scan,
        )?;
        {
            let builds = state
                .builds
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "build lock"))?;
            ensure_matching_failed_build(
                &builds,
                &PreparePackageRequest {
                    workspace_id: pending.workspace_id.clone(),
                    package: pending.initial_missing_file.clone(),
                    main_document: pending.main_document.clone(),
                    workspace_revision: pending.workspace_revision,
                },
            )?;
        }
        {
            let _settings_guard = state
                .package_settings_lock
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "package settings lock"))?;
            let current_settings = config::read_user()?;
            ensure_package_context_current(
                &pending.context,
                &package_context(&current_settings, &current_distribution),
            )?;
        }
        if cancellation.is_cancelled() {
            return Err(AppError::new(
                "PACKAGE_INSTALL_CANCELED",
                "Package installation canceled",
            ));
        }
        let mut log = String::new();
        let install_result = latex_services::install_package_batch_with_progress(
            &pending.actions,
            true,
            &cancellation,
            |chunk| {
                if log.len() < 1024 * 1024 {
                    let remaining = (1024 * 1024) - log.len();
                    let keep = chunk
                        .text
                        .char_indices()
                        .take_while(|(index, character)| index + character.len_utf8() <= remaining)
                        .last()
                        .map(|(index, character)| index + character.len_utf8())
                        .unwrap_or(0);
                    log.push_str(&chunk.text[..keep]);
                }
                if let Some(owner) = app.get_webview_window(&progress_label) {
                    let _ = owner.emit_to(
                        tauri::EventTarget::webview_window(owner.label()),
                        "packageInstallProgress",
                        json!({
                            "workspaceId":pending.workspace_id,
                            "token":token,
                            "package":chunk.package,
                            "packageIndex":chunk.package_index,
                            "packageCount":chunk.package_count,
                            "stream":chunk.stream,
                            "text":chunk.text,
                            "truncated":chunk.truncated,
                        }),
                    );
                }
            },
        );
        let packages = install_result.map_err(service_error)?;
        finished_package_install_payload(&pending.actions, packages, log)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelPackageInstallRequest {
    workspace_id: String,
    token: String,
}
fn cancel_active_package_install(
    active: &HashMap<String, ActivePackageInstall>,
    workspace_id: &str,
    token: &str,
) -> AppResult<bool> {
    if let Some(install) = active.get(token) {
        if install.workspace_id != workspace_id {
            return Err(AppError::new("PACKAGE_INSTALL_DENIED", "wrong workspace"));
        }
        install.cancellation.cancel();
        Ok(true)
    } else {
        Ok(false)
    }
}
#[tauri::command]
fn cancel_package_install(
    request: CancelPackageInstallRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let mut pending = state
        .package_actions
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "package lock"))?;
    if cancel_pending_package_action(&mut pending, &request.workspace_id, &request.token)? {
        return Ok(json!({"canceled":true}));
    }
    let active = state
        .package_installs
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "package install lock"))?;
    drop(pending);
    let canceled = cancel_active_package_install(&active, &request.workspace_id, &request.token)?;
    Ok(json!({"canceled":canceled}))
}
fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "pdf" => "application/pdf",
        "html" => "text/html",
        "css" => "text/css",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
async fn zotero_search(
    request: latex_services::ZoteroSearch,
) -> AppResult<latex_services::ZoteroPage<latex_services::ZoteroItem>> {
    tauri::async_runtime::spawn_blocking(move || {
        latex_services::ZoteroClient::default()
            .search(&request)
            .map_err(service_error)
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[derive(Deserialize)]
struct ZoteroCollectionsRequest {
    #[serde(default)]
    start: usize,
}

#[tauri::command]
async fn zotero_collections(request: ZoteroCollectionsRequest) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let page = latex_services::ZoteroClient::default()
            .collections(request.start)
            .map_err(service_error)?;
        Ok(json!({"collections": page.items, "total": page.total, "nextStart": page.next_start}))
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

fn lsp_sidecar(app: &AppHandle, server: &str) -> AppResult<PathBuf> {
    let sidecars_cache = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("sidecars-cache");
    let (resource, cache) = match (std::env::consts::OS, server) {
        ("windows", "texlab") => ("sidecars-v2/texlab.exe", "prepared/TexLab/texlab.exe"),
        ("windows", "ltex") => (
            "sidecars-v2/ltex/bin/ltex-ls-plus.bat",
            "curated/LTeX--LS/ltex-ls-plus-18.7.0/bin/ltex-ls-plus.bat",
        ),
        ("linux", "texlab") => ("sidecars/texlab", "linux-x64/prepared/texlab"),
        ("linux", "ltex") => (
            "sidecars/ltex/bin/ltex-ls-plus",
            "linux-x64/prepared/ltex/bin/ltex-ls-plus",
        ),
        _ => {
            return Err(AppError::new(
                "LSP_UNAVAILABLE",
                "unsupported language service",
            ));
        }
    };
    // Keep the bundled JDK outside linuxdeploy's native library scan.
    #[cfg(target_os = "linux")]
    let resource_dir = app
        .env()
        .appdir
        .map(|directory| PathBuf::from(directory).join("usr/share/open-latex-ide"));
    #[cfg(not(target_os = "linux"))]
    let resource_dir = app.path().resource_dir().ok();
    resource_dir
        .into_iter()
        .map(|directory| directory.join(resource))
        .chain(std::iter::once(sidecars_cache.join(cache)))
        .find(|path| path.is_file())
        .ok_or_else(|| AppError::new("LSP_UNAVAILABLE", format!("{server} sidecar missing")))
}
fn lsp_kind(server: &str) -> AppResult<latex_services::LanguageServer> {
    match server {
        "texlab" => Ok(latex_services::LanguageServer::Texlab),
        "ltex" => Ok(latex_services::LanguageServer::LtexPlus),
        _ => Err(AppError::new("LSP_UNAVAILABLE", "unknown server")),
    }
}
fn ensure_lsp<'a>(
    app: &AppHandle,
    ws: &workspace::Workspace,
    server: &str,
    sessions: &'a mut HashMap<(String, String), latex_services::LspSession>,
) -> AppResult<&'a mut latex_services::LspSession> {
    let key = (ws.id.clone(), server.to_owned());
    if !sessions.contains_key(&key) {
        let executable = lsp_sidecar(app, server)?;
        let mut session = latex_services::LspSession::new(lsp_kind(server)?, executable, &ws.root)
            .map_err(service_error)?;
        session.start().map_err(service_error)?;
        if server == "ltex" {
            session
                .set_dictionary(config::read_user()?.personal_dictionary)
                .map_err(service_error)?;
        }
        sessions.insert(key.clone(), session);
    }
    Ok(sessions.get_mut(&key).unwrap())
}
fn lsp_relative_uri(ws: &workspace::Workspace, uri: &str) -> Option<String> {
    let path = tauri::Url::parse(uri)
        .ok()?
        .to_file_path()
        .ok()?
        .canonicalize()
        .ok()?;
    let relative = path
        .strip_prefix(&ws.root)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    ws.resolve(&relative).ok()?;
    Some(relative)
}
fn lsp_location(ws: &workspace::Workspace, location: &Value) -> Option<Value> {
    let uri = location
        .get("uri")
        .or_else(|| location.get("targetUri"))?
        .as_str()?;
    let range = location
        .get("range")
        .or_else(|| location.get("targetSelectionRange"))
        .or_else(|| location.get("targetRange"))?;
    Some(json!({"path":lsp_relative_uri(ws,uri)?,"range":range}))
}
fn normalized_lsp_result(ws: &workspace::Workspace, method: &str, result: &Value) -> Value {
    if method == "textDocument/definition" || method == "textDocument/references" {
        if let Some(locations) = result.as_array() {
            return Value::Array(
                locations
                    .iter()
                    .filter_map(|location| lsp_location(ws, location))
                    .collect(),
            );
        }
        return lsp_location(ws, result).unwrap_or(Value::Null);
    }
    if method == "textDocument/documentSymbol" {
        let Some(symbols) = result.as_array() else {
            return Value::Array(vec![]);
        };
        return Value::Array(
            symbols
                .iter()
                .filter_map(|symbol| {
                    if let Some(location) = symbol.get("location") {
                        let mut normalized = symbol.clone();
                        normalized
                            .as_object_mut()?
                            .insert("location".into(), lsp_location(ws, location)?);
                        Some(normalized)
                    } else {
                        Some(symbol.clone())
                    }
                })
                .collect(),
        );
    }
    if method == "textDocument/codeAction" {
        let Some(actions) = result.as_array() else {
            return Value::Array(vec![]);
        };
        return Value::Array(actions.iter().filter_map(|action| {
            if action.get("disabled").is_some_and(|value| !value.is_null()) {
                return None;
            }
            let title = action.get("title")?.as_str()?;
            let edit = action.get("edit")?;
            let mut edits = Vec::new();
            if let Some(changes) = edit.get("changes").and_then(Value::as_object) {
                for (uri, items) in changes {
                    let path = lsp_relative_uri(ws,uri)?;
                    for item in items.as_array()? { edits.push(json!({"path":path,"range":item.get("range")?,"newText":item.get("newText")?.as_str()?})); }
                }
            }
            if let Some(changes) = edit.get("documentChanges").and_then(Value::as_array) {
                for change in changes {
                    let path = lsp_relative_uri(ws,change.get("textDocument")?.get("uri")?.as_str()?)?;
                    let expected_version = match change.get("textDocument")?.get("version")? {
                        Value::Null => None,
                        version => Some(version.as_u64()?),
                    };
                    for item in change.get("edits")?.as_array()? { edits.push(json!({"path":path,"range":item.get("range")?,"newText":item.get("newText")?.as_str()?,"expectedVersion":expected_version})); }
                }
            }
            if edits.is_empty() || edits.len() > 100 { return None; }
            Some(json!({"title":title,"kind":action.get("kind"),"isPreferred":action.get("isPreferred"),"edits":edits}))
        }).collect());
    }
    result.clone()
}
fn emit_lsp_events(
    window: &WebviewWindow,
    ws: &workspace::Workspace,
    server: &str,
    events: &[latex_services::LspEvent],
) {
    for event in events {
        match event {
            latex_services::LspEvent::Ready => {
                let _ = window.emit_to(
                    tauri::EventTarget::webview_window(window.label()),
                    "languageServiceState",
                    json!({"workspaceId":ws.id,"server":server,"state":"ready"}),
                );
            }
            latex_services::LspEvent::Restarted => {
                let _ = window.emit_to(
                    tauri::EventTarget::webview_window(window.label()),
                    "languageServiceState",
                    json!({"workspaceId":ws.id,"server":server,"state":"restarted"}),
                );
            }
            latex_services::LspEvent::Diagnostics { uri, diagnostics } => {
                if let Some(path) = lsp_relative_uri(ws, uri) {
                    let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "diagnosticsChanged", json!({"workspaceId":ws.id,"server":server,"uri":path,"diagnostics":diagnostics}));
                }
            }
            latex_services::LspEvent::Response {
                id,
                method,
                result,
                error,
            } => {
                let normalized = result
                    .as_ref()
                    .map(|value| normalized_lsp_result(ws, method, value))
                    .unwrap_or(Value::Null);
                let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "lspResponse", json!({"workspaceId":ws.id,"server":server,"requestId":id,"method":method,"result":normalized,"error":error}));
            }
            latex_services::LspEvent::ServerNotification { .. } => {}
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspDocumentRequest {
    workspace_id: String,
    path: String,
    language_id: Option<String>,
    text: Option<String>,
    version: Option<i64>,
}
#[tauri::command]
fn lsp_open_document(
    request: LspDocumentRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    ws.resolve(&request.path)?;
    let text = request
        .text
        .ok_or_else(|| AppError::new("LSP_DOCUMENT_INVALID", "missing text"))?;
    let language = request.language_id.unwrap_or_else(|| "latex".into());
    let version = request.version.unwrap_or(1);
    let mut sessions = lock_language_sessions(&state)?;
    for server in ["texlab", "ltex"] {
        match ensure_lsp(window.app_handle(), &ws, server, &mut sessions) {
            Ok(session) => session
                .did_open(Path::new(&request.path), &language, &text, version)
                .map_err(service_error)?,
            Err(error) => {
                let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "languageServiceState", json!({"workspaceId":ws.id,"server":server,"state":"unavailable","message":error.detail}));
            }
        }
    }
    Ok(json!({"opened":true}))
}
#[tauri::command]
fn lsp_change_document(
    request: LspDocumentRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    ws.resolve(&request.path)?;
    let text = request
        .text
        .ok_or_else(|| AppError::new("LSP_DOCUMENT_INVALID", "missing text"))?;
    let version = request
        .version
        .ok_or_else(|| AppError::new("LSP_DOCUMENT_INVALID", "missing version"))?;
    let mut sessions = lock_language_sessions(&state)?;
    for server in ["texlab", "ltex"] {
        if let Some(session) = sessions.get_mut(&(ws.id.clone(), server.into())) {
            session
                .did_change(Path::new(&request.path), &text, version)
                .map_err(service_error)?;
        }
    }
    Ok(json!({"changed":true}))
}
#[tauri::command]
fn lsp_close_document(
    request: LspDocumentRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let mut sessions = lock_language_sessions(&state)?;
    for server in ["texlab", "ltex"] {
        if let Some(session) = sessions.get_mut(&(ws.id.clone(), server.into())) {
            session
                .did_close(Path::new(&request.path))
                .map_err(service_error)?;
        }
    }
    Ok(json!({"closed":true}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspRequest {
    workspace_id: String,
    server: String,
    method: String,
    path: Option<String>,
    params: Value,
    document_version: Option<i64>,
    #[serde(default)]
    document_versions: Vec<LspDocumentVersion>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspDocumentVersion {
    path: String,
    version: i64,
}
#[tauri::command]
fn lsp_request(
    request: LspRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let mut params = request.params;
    let document_path = if request.method.starts_with("textDocument/") {
        let path = request
            .path
            .as_deref()
            .ok_or_else(|| AppError::new("LSP_DOCUMENT_INVALID", "path required"))?;
        ws.resolve(path)?;
        if !params.is_object() {
            return Err(AppError::new("LSP_DOCUMENT_INVALID", "params object"));
        }
        Some(Path::new(path))
    } else {
        None
    };
    let mut sessions = lock_language_sessions(&state)?;
    let session = ensure_lsp(window.app_handle(), &ws, &request.server, &mut sessions)?;
    if let Some(path) = document_path {
        params["textDocument"] = json!({"uri":session.document_uri(path).map_err(service_error)?});
    }
    if serde_json::to_vec(&params).is_ok_and(|v| v.len() > 1024 * 1024) {
        return Err(AppError::new("LSP_MESSAGE_TOO_LARGE", "1 MiB params limit"));
    }
    let events = session.poll().map_err(service_error)?;
    emit_lsp_events(&window, &ws, &request.server, &events);
    if !request.document_versions.is_empty() {
        if request.method != "textDocument/completion" || request.document_versions.len() > 128 {
            return Err(AppError::new(
                "LSP_DOCUMENT_INVALID",
                "invalid completion document versions",
            ));
        }
        for document in &request.document_versions {
            if document.version < 1 {
                return Err(AppError::new(
                    "LSP_DOCUMENT_INVALID",
                    "invalid completion document version",
                ));
            }
            ws.resolve(&document.path)?;
            session
                .ensure_document_version(Path::new(&document.path), document.version)
                .map_err(service_error)?;
        }
    }
    if let Some(version) = request.document_version {
        if !matches!(
            request.method.as_str(),
            "textDocument/documentSymbol" | "textDocument/completion" | "textDocument/codeAction"
        ) || version < 1
        {
            return Err(AppError::new(
                "LSP_DOCUMENT_INVALID",
                "invalid document version",
            ));
        }
        let path = request
            .path
            .as_deref()
            .ok_or_else(|| AppError::new("LSP_DOCUMENT_INVALID", "path required"))?;
        session
            .ensure_document_version(Path::new(path), version)
            .map_err(service_error)?;
    }
    let id = session
        .request(&request.method, params)
        .map_err(service_error)?;
    Ok(json!({"requestId":id}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectCompletionRequest {
    workspace_id: String,
    active_path: String,
    buffers: Vec<latex_services::CompletionBuffer>,
    #[serde(default)]
    excluded_paths: Vec<String>,
    #[serde(default)]
    partial: bool,
    command_name: Option<String>,
}

#[tauri::command]
async fn project_completion_symbols(
    request: ProjectCompletionRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<latex_services::ProjectCompletionResult> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.buffers.len() > 128
        || request.excluded_paths.len() > 512
        || request
            .buffers
            .iter()
            .any(|buffer| buffer.text.len() > 1024 * 1024)
        || request
            .buffers
            .iter()
            .fold(0usize, |sum, buffer| sum.saturating_add(buffer.text.len()))
            > 8 * 1024 * 1024
    {
        return Err(AppError::new(
            "COMPLETION_LIMIT",
            "Open completion buffers exceed scan limits",
        ));
    }
    ws.resolve(&request.active_path)?;
    for buffer in &request.buffers {
        ws.resolve(&buffer.path)?;
    }
    for path in &request.excluded_paths {
        ws.resolve(path)?;
    }
    let revision = ws.revision();
    let index = state
        .completion_indexes
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "completion cache lock"))?
        .entry(ws.id.clone())
        .or_default()
        .clone();
    let task_ws = ws.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let main = config::get_project(&task_ws)
            .ok()
            .and_then(|config| resolve_project_main_document(&task_ws, &config));
        let mut index = index.try_lock().map_err(|_| {
            AppError::new(
                "COMPLETION_BUSY",
                "Project completion scan is already running",
            )
        })?;
        index
            .scan_query(
                &task_ws.root,
                main.as_ref().map(|main| main.path.as_str()),
                &request.active_path,
                &request.buffers,
                &request.excluded_paths,
                latex_services::ProjectIndexQuery {
                    command_name: request.command_name.as_deref(),
                    partial: request.partial,
                },
            )
            .map_err(service_error)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))??;
    let current = owned(&state, &window, &ws.id)?;
    if !Arc::ptr_eq(&current, &ws) || !current.accepts_revision(revision) {
        return Err(AppError::new(
            "COMPLETION_STALE",
            "Workspace changed during completion scan",
        ));
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOutlineRequest {
    workspace_id: String,
    main_path: String,
    buffers: Vec<latex_services::CompletionBuffer>,
    #[serde(default)]
    excluded_paths: Vec<String>,
    #[serde(default)]
    partial: bool,
}

#[tauri::command]
async fn project_outline(
    request: ProjectOutlineRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<latex_services::ProjectOutlineResult> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let revision = ws.revision();
    let task_ws = ws.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let project = config::get_project(&task_ws)?;
        if resolve_project_main_document(&task_ws, &project)
            .as_ref()
            .map(|main| main.path.as_str())
            != Some(request.main_path.as_str())
        {
            return Err(AppError::new(
                "OUTLINE_STALE",
                "The effective main document changed",
            ));
        }
        latex_services::project_outline(
            &task_ws.root,
            &request.main_path,
            &request.buffers,
            &request.excluded_paths,
            request.partial,
        )
        .map_err(service_error)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))??;
    let current = owned(&state, &window, &ws.id)?;
    if !Arc::ptr_eq(&current, &ws) || !current.accepts_revision(revision) {
        return Err(AppError::new(
            "OUTLINE_STALE",
            "Workspace changed during the outline scan",
        ));
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspPollRequest {
    workspace_id: String,
    server: String,
}
#[tauri::command]
fn lsp_poll(
    request: LspPollRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let mut sessions = lock_language_sessions(&state)?;
    let session = ensure_lsp(window.app_handle(), &ws, &request.server, &mut sessions)?;
    let events = session.poll().map_err(service_error)?;
    emit_lsp_events(&window, &ws, &request.server, &events);
    Ok(json!({"events":events,"ready":session.is_ready()}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LspLanguageRequest {
    workspace_id: String,
    language: String,
}
#[tauri::command]
fn lsp_set_language(
    request: LspLanguageRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let mut sessions = lock_language_sessions(&state)?;
    ensure_lsp(window.app_handle(), &ws, "ltex", &mut sessions)?
        .set_language(&request.language)
        .map_err(service_error)?;
    Ok(json!({"language":request.language}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestartLanguageRequest {
    workspace_id: String,
    server: String,
}
#[tauri::command]
fn restart_language_service(
    request: RestartLanguageRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    lsp_kind(&request.server)?;
    let mut sessions = lock_language_sessions(&state)?;
    ensure_lsp(window.app_handle(), &ws, &request.server, &mut sessions)?
        .start()
        .map_err(service_error)?;
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "languageServiceState",
        json!({"workspaceId":ws.id,"server":request.server,"state":"starting"}),
    );
    Ok(json!({"state":"starting","server":request.server}))
}

const UPDATE_ENDPOINT: &str =
    "https://github.com/timbornemann/Open-LaTeX-IDE/releases/latest/download/latest.json";

fn release_updater(app: &AppHandle) -> AppResult<tauri_plugin_updater::Updater> {
    if option_env!("OLI_UPDATE_PUBKEY").is_none_or(str::is_empty) {
        return Err(AppError::new(
            "UPDATE_NOT_CONFIGURED",
            "release public key is not embedded",
        ));
    }
    #[cfg(target_os = "linux")]
    if app.env().appimage.is_none_or(|path| path.is_empty()) {
        return Err(AppError::new(
            "UPDATE_NOT_CONFIGURED",
            "the Linux updater requires a running AppImage",
        ));
    }
    let endpoint = tauri::Url::parse(UPDATE_ENDPOINT)
        .map_err(|error| AppError::new("UPDATE_NOT_CONFIGURED", error.to_string()))?;
    app.updater_builder()
        .endpoints(vec![endpoint])
        .and_then(|builder| builder.build())
        .map_err(|error| AppError::new("UPDATE_FAILED", error.to_string()))
}

fn update_error(error: tauri_plugin_updater::Error) -> AppError {
    let code = if matches!(
        error,
        tauri_plugin_updater::Error::Minisign(_)
            | tauri_plugin_updater::Error::Base64(_)
            | tauri_plugin_updater::Error::SignatureUtf8(_)
            | tauri_plugin_updater::Error::SignedVersionMismatch { .. }
            | tauri_plugin_updater::Error::MissingSignedVersion
    ) {
        "UPDATE_SIGNATURE_INVALID"
    } else {
        "UPDATE_INSTALL_FAILED"
    };
    AppError::new(code, error.to_string())
}

#[tauri::command]
async fn check_update(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let mut cache = state.update_check_cache.lock().await;
    let result = if let Some(cached) = cache
        .as_ref()
        .filter(|cached| cached.checked_at.elapsed() < std::time::Duration::from_secs(5 * 60))
    {
        cached.result.clone()
    } else {
        let update = release_updater(&app)?
            .check()
            .await
            .map_err(|e| AppError::new("UPDATE_FAILED", e.to_string()))?;
        let result = if let Some(update) = update {
            json!({"available":true,"version":update.version,"notes":update.body})
        } else {
            json!({"available":false})
        };
        *cache = Some(UpdateCheckCache {
            checked_at: std::time::Instant::now(),
            result: result.clone(),
        });
        result
    };
    drop(cache);
    if result.get("available").and_then(Value::as_bool) == Some(true) {
        let _ = window.emit_to(
            tauri::EventTarget::webview_window(window.label()),
            "updateAvailable",
            result.clone(),
        );
    }
    Ok(result)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallUpdateRequest {
    version: String,
}
#[tauri::command]
async fn install_update(
    request: InstallUpdateRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    if state.update_installing.load(Ordering::SeqCst) {
        return Err(AppError::new(
            "UPDATE_IN_PROGRESS",
            "an update is already preparing",
        ));
    }
    let updater = release_updater(&app)?;
    if app.webview_windows().len() > 1 {
        return Err(AppError::new("UPDATE_WINDOWS_OPEN", "Close other project windows after saving or preserving recovery before installing the update"));
    }
    let update = updater
        .check()
        .await
        .map_err(|e| AppError::new("UPDATE_FAILED", e.to_string()))?
        .ok_or_else(|| AppError::new("UPDATE_FAILED", "no update available"))?;
    if update.version != request.version {
        return Err(AppError::new("UPDATE_FAILED", "available version changed"));
    }
    let language = config::read_user()?.language;
    let confirmation = if language == "de" {
        format!("Signiertes Open LaTeX IDE-Update {} installieren? Bitte speichern Sie zuerst Ihre Dokumente.", update.version)
    } else {
        format!(
            "Install signed Open LaTeX IDE update {}? Save your documents first.",
            update.version
        )
    };
    if !app
        .dialog()
        .message(confirmation)
        .title("Open LaTeX IDE")
        .parent(&window)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel)
        .blocking_show()
    {
        return Ok(json!({"installed":false}));
    }
    if state.update_installing.swap(true, Ordering::SeqCst) {
        return Err(AppError::new(
            "UPDATE_IN_PROGRESS",
            "an update is already installing",
        ));
    }
    if app.webview_windows().len() > 1 {
        state.update_installing.store(false, Ordering::SeqCst);
        return Err(AppError::new("UPDATE_WINDOWS_OPEN", "Close other project windows after saving or preserving recovery before installing the update"));
    }
    let progress_window = window.clone();
    let finish_window = window.clone();
    let downloaded = update
        .download(
            move |chunk, total| {
                let _ = progress_window.emit_to(
                    tauri::EventTarget::webview_window(progress_window.label()),
                    "updateProgress",
                    json!({"chunkBytes":chunk,"totalBytes":total}),
                );
            },
            move || {
                let _ = finish_window.emit_to(
                    tauri::EventTarget::webview_window(finish_window.label()),
                    "updateProgress",
                    json!({"downloaded":true}),
                );
            },
        )
        .await;
    match downloaded {
        Ok(bytes) if app.webview_windows().len() == 1 => {
            let token = uuid::Uuid::new_v4().to_string();
            let mut pending = state
                .pending_update
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "pending update lock"))?;
            *pending = Some(PendingUpdate {
                owner_label: window.label().into(),
                token: token.clone(),
                prepared_at: std::time::Instant::now(),
                update,
                bytes,
            });
            let _ = window.emit_to(
                tauri::EventTarget::webview_window(window.label()),
                "updateReadyToInstall",
                json!({"token":token}),
            );
            Ok(json!({"installed":false,"readyToInstall":true,"token":token}))
        }
        Ok(_) => {
            state.update_installing.store(false, Ordering::SeqCst);
            Err(AppError::new(
                "UPDATE_WINDOWS_OPEN",
                "another project window opened during download",
            ))
        }
        Err(error) => {
            state.update_installing.store(false, Ordering::SeqCst);
            Err(update_error(error))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompleteUpdateInstallRequest {
    token: String,
    action: String,
}

#[tauri::command]
async fn complete_update_install(
    request: CompleteUpdateInstallRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    if !matches!(request.action.as_str(), "install" | "cancel") {
        return Err(AppError::new("UPDATE_FAILED", "invalid update action"));
    }
    let prepared = {
        let mut pending = state
            .pending_update
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "pending update lock"))?;
        let Some(current) = pending.as_ref() else {
            return Err(AppError::new("UPDATE_FAILED", "no prepared update"));
        };
        if current.owner_label != window.label() || current.token != request.token {
            return Err(AppError::new("UPDATE_FAILED", "update token mismatch"));
        }
        pending.take().unwrap()
    };
    if request.action == "cancel" {
        state.update_installing.store(false, Ordering::SeqCst);
        return Ok(json!({"installed":false}));
    }
    if prepared.prepared_at.elapsed() > std::time::Duration::from_secs(15 * 60) {
        state.update_installing.store(false, Ordering::SeqCst);
        return Err(AppError::new("UPDATE_FAILED", "prepared update expired"));
    }
    if app.webview_windows().len() != 1 {
        state.update_installing.store(false, Ordering::SeqCst);
        return Err(AppError::new(
            "UPDATE_WINDOWS_OPEN",
            "another project window opened",
        ));
    }
    #[cfg(windows)]
    let result = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            install_after_language_shutdown(&app.state::<AppState>(), || {
                prepared
                    .update
                    .install(prepared.bytes)
                    .map_err(update_error)
            })
        })
        .await
        .unwrap_or_else(|error| Err(AppError::new("UPDATE_INSTALL_FAILED", error.to_string())))
    };
    #[cfg(not(windows))]
    let result = prepared
        .update
        .install(prepared.bytes)
        .map_err(update_error);
    #[cfg(target_os = "linux")]
    if result.is_ok() {
        app.request_restart();
        return Ok(json!({"installed":true}));
    }
    state.update_installing.store(false, Ordering::SeqCst);
    result?;
    Ok(json!({"installed":true}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssistantRequest {
    workspace_id: String,
    kind: String,
    main_document: String,
    entry_key: Option<String>,
    entry_name: Option<String>,
    description: Option<String>,
}
#[tauri::command]
fn assistant_preview(
    request: AssistantRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let source = ws.read(&request.main_document)?;
    let kind = match request.kind.as_str() {
        "index" => latex_services::AssistantKind::Index,
        "glossary" => latex_services::AssistantKind::Glossary,
        "nomenclature" => latex_services::AssistantKind::Nomenclature,
        _ => return Err(AppError::new("ASSISTANT_INVALID", request.kind)),
    };
    let entry_key = request
        .entry_key
        .filter(|key| !key.trim().is_empty())
        .ok_or_else(|| AppError::new("ASSISTANT_INVALID", "entry key required"))?;
    let entry_name = request
        .entry_name
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| AppError::new("ASSISTANT_INVALID", "entry name required"))?;
    let rc = match ws.read(".latexmkrc") {
        Ok(doc) => Some(doc),
        Err(e) if e.code == "FILE_NOT_FOUND" => None,
        Err(e) => return Err(e),
    };
    let plan = latex_services::plan_assistant_with_input(latex_services::AssistantInput {
        kind,
        relative_path: request.main_document,
        source: source.content.clone(),
        entry_key,
        entry_name,
        description: request.description.unwrap_or_default(),
        latexmkrc: rc.as_ref().map(|d| d.content.clone()),
    })
    .map_err(service_error)?;
    let changes = plan
        .edits
        .into_iter()
        .map(|edit| ReviewedChange {
            expected_revision: if edit.relative_path == ".latexmkrc" {
                rc.as_ref()
                    .map(|d| d.revision.clone())
                    .unwrap_or_else(|| "absent".into())
            } else {
                source.revision.clone()
            },
            path: edit.relative_path,
            before: edit.before,
            after: edit.after,
        })
        .collect::<Vec<_>>();
    let mut notes = plan.warnings;
    notes.extend(
        plan.build_steps
            .into_iter()
            .map(|step| format!("Build step: {step}")),
    );
    Ok(json!({"changes":changes,"notes":notes}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncForwardRequest {
    workspace_id: String,
    path: String,
    line: u32,
    column: u32,
    expected_artifact_id: Option<String>,
    #[serde(default)]
    include_candidates: bool,
}
fn ensure_synctex_artifact(expected: Option<&str>, actual: Option<&str>) -> AppResult<()> {
    if expected.is_some() && expected != actual {
        Err(AppError::new("ARTIFACT_STALE", "PDF artifact changed"))
    } else {
        Ok(())
    }
}
fn synctex_forward_value(
    points: &[latex_services::SyncPoint],
    include_candidates: bool,
) -> Option<Value> {
    if include_candidates {
        let candidates: Vec<_> = points
            .iter()
            .filter(|p| p.page > 0 && p.x.is_finite() && p.y.is_finite())
            .take(64)
            .map(|p| json!({"page":p.page,"x":p.x,"y":p.y}))
            .collect();
        (!candidates.is_empty()).then(|| json!({"candidates":candidates}))
    } else {
        points
            .first()
            .map(|p| json!({"page":p.page,"x":p.x,"y":p.y}))
    }
}
#[tauri::command]
async fn synctex_forward(
    request: SyncForwardRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Option<Value>> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let source = ws.resolve(&request.path)?;
    let artifact = state
        .build_coordinator
        .last_good(&ws.root, latex_services::BuildTarget::Pdf)
        .ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", "PDF"))?;
    ensure_synctex_artifact(request.expected_artifact_id.as_deref(), Some(&artifact.id))?;
    let expected_artifact_id = request.expected_artifact_id;
    let include_candidates = request.include_candidates;
    let workspace_root = ws.root.clone();
    let distribution = selected_distribution()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let points = latex_services::synctex_forward(
            &distribution,
            &artifact.path,
            &source,
            request.line,
            request.column,
        )
        .map_err(service_error)?;
        Ok::<Option<Value>, AppError>(synctex_forward_value(&points, include_candidates))
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?;
    let current_artifact = state
        .build_coordinator
        .last_good(&workspace_root, latex_services::BuildTarget::Pdf);
    ensure_synctex_artifact(
        expected_artifact_id.as_deref(),
        current_artifact
            .as_ref()
            .map(|artifact| artifact.id.as_str()),
    )?;
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncInverseRequest {
    workspace_id: String,
    page: u32,
    x: f64,
    y: f64,
    expected_artifact_id: Option<String>,
}
#[tauri::command]
async fn synctex_inverse(
    request: SyncInverseRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Option<Value>> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.page == 0 || !request.x.is_finite() || !request.y.is_finite() {
        return Err(AppError::new("SYNCTEX_FAILED", "invalid coordinates"));
    }
    let artifact = state
        .build_coordinator
        .last_good(&ws.root, latex_services::BuildTarget::Pdf);
    let expected_artifact_id = request.expected_artifact_id;
    ensure_synctex_artifact(
        expected_artifact_id.as_deref(),
        artifact.as_ref().map(|artifact| artifact.id.as_str()),
    )?;
    let artifact = artifact.ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", "PDF"))?;
    let workspace_root = ws.root.clone();
    let distribution = selected_distribution()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let points = latex_services::synctex_inverse(
            &distribution,
            &artifact.path,
            request.page,
            request.x,
            request.y,
        )
        .map_err(service_error)?;
        let Some(point) = points.first() else {
            return Ok(None);
        };
        let source = PathBuf::from(&point.file);
        let relative = source.canonicalize().ok().and_then(|p| {
            p.strip_prefix(&ws.root)
                .ok()
                .map(|s| s.to_string_lossy().replace('\\', "/"))
        });
        Ok(relative.map(|path| json!({"path":path,"line":point.line,"column":point.column})))
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?;
    let current_artifact = state
        .build_coordinator
        .last_good(&workspace_root, latex_services::BuildTarget::Pdf);
    ensure_synctex_artifact(
        expected_artifact_id.as_deref(),
        current_artifact
            .as_ref()
            .map(|artifact| artifact.id.as_str()),
    )?;
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormatRequest {
    workspace_id: String,
    path: String,
    content: String,
}
#[tauri::command]
async fn format_document(
    request: FormatRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    ws.resolve(&request.path)?;
    if request.content.len() > 4 * 1024 * 1024 {
        return Err(AppError::new(
            "FORMAT_INPUT_LIMIT",
            "document exceeds 4 MiB",
        ));
    }
    let content = tauri::async_runtime::spawn_blocking(move || {
        let distribution = selected_distribution()?;
        latex_services::format_latex(&distribution, &ws.root, &request.content)
            .map_err(service_error)
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))??;
    Ok(json!({"content":content}))
}

#[tauri::command]
async fn export_artifact(
    request: ArtifactRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let target = request.target.clone();
    if target != "pdf" && target != "html" {
        return Err(AppError::new(
            "ARTIFACT_INVALID",
            "unsupported export target",
        ));
    }
    let ws = owned(&state, &window, &request.workspace_id)?;
    let artifact = last_artifact(&state, &window, &request)?
        .ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", request.target.clone()))?;
    let source = artifact.path.canonicalize()?;
    if !source.starts_with(&ws.root) {
        return Err(AppError::new("ARTIFACT_INVALID", "outside workspace"));
    }
    let stem = source
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| AppError::new("ARTIFACT_INVALID", "invalid artifact filename"))?;
    let dialog = app.dialog().file().set_parent(&window);
    let dialog = if target == "html" {
        dialog
            .add_filter("HTML ZIP bundle", &["zip"])
            .set_file_name(format!("{stem}-html.zip"))
    } else {
        dialog
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{stem}.pdf"))
    };
    let Some(selection) = dialog.blocking_save_file() else {
        return Ok(json!({"saved":false}));
    };
    let destination = selection
        .into_path()
        .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?;
    let required_extension = if target == "html" { "zip" } else { "pdf" };
    if !destination
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(required_extension))
    {
        return Err(AppError::new(
            "EXPORT_FAILED",
            format!("select a .{required_extension} destination"),
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        if target == "html" {
            export::export_html_bundle(&source, &destination)?;
            Ok(json!({"saved":true,"format":"zip"}))
        } else {
            export::export_pdf(&source, &destination)?;
            Ok(json!({"saved":true,"format":"pdf"}))
        }
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

#[tauri::command]
fn open_artifact_external(
    request: ArtifactRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let artifact = last_artifact(&state, &window, &request)?
        .ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", request.target.clone()))?;
    let source = artifact.path.canonicalize()?;
    if !source.starts_with(&ws.root) {
        return Err(AppError::new("ARTIFACT_INVALID", "outside workspace"));
    }
    tauri_plugin_opener::open_path(&source, None::<&str>)
        .map_err(|e| AppError::new("OPEN_FAILED", e.to_string()))?;
    Ok(json!({"opened":true}))
}

#[tauri::command]
fn print_artifact(
    request: ArtifactRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    if request.target != "pdf" {
        return Err(AppError::new("ARTIFACT_INVALID", "print requires PDF"));
    }
    let ws = owned(&state, &window, &request.workspace_id)?;
    let artifact = last_artifact(&state, &window, &request)?
        .ok_or_else(|| AppError::new("ARTIFACT_NOT_FOUND", "no successful PDF build"))?;
    let source = artifact.path.canonicalize()?;
    if !source.starts_with(&ws.root) || !source.is_file() {
        return Err(AppError::new("ARTIFACT_INVALID", "PDF outside workspace"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::{
            UI::Shell::ShellExecuteW, UI::WindowsAndMessaging::SW_SHOWNORMAL,
        };
        let verb = "print\0".encode_utf16().collect::<Vec<_>>();
        let file = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err(AppError::new(
                "PRINT_UNAVAILABLE",
                format!("Windows PDF print association returned {result:?}"),
            ));
        }
        Ok(json!({"opened":true,"printRequested":true}))
    }
    #[cfg(not(windows))]
    Err(AppError::new(
        "PRINT_UNAVAILABLE",
        "native PDF printing is currently supported on Windows only",
    ))
}

#[tauri::command]
fn close_workspace(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    close_workspace_state(&state, &request.workspace_id)?;
    if let Ok(mut order) = state.active_order.lock() {
        let next =
            resume_after_explicit_close(&state.workspaces, &mut order, &request.workspace_id);
        let sequence = state.activity_sequence.fetch_add(1, Ordering::SeqCst) + 1;
        drop(order);
        if let Some(error) = persist_active(&state, sequence, next.as_deref()) {
            let _ = window.emit_to(
                tauri::EventTarget::webview_window(window.label()),
                "workspaceSessionWarning",
                error,
            );
        }
    }
    let _ = window.set_title("Open LaTeX IDE");
    Ok(json!({"closed":true}))
}
#[derive(Deserialize)]
struct CompleteWindowCloseRequest {
    action: String,
}
#[tauri::command]
fn complete_window_close(
    request: CompleteWindowCloseRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    match request.action.as_str() {
        "cancel" => Ok(json!({"closed":false})),
        "close" => {
            if state.update_installing.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    "UPDATE_IN_PROGRESS",
                    "cancel the prepared update before closing this window",
                ));
            }
            state
                .approved_closes
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "close lock"))?
                .insert(window.label().into());
            if let Err(error) = window.close() {
                state
                    .approved_closes
                    .lock()
                    .map_err(|_| AppError::new("INTERNAL", "close lock"))?
                    .remove(window.label());
                return Err(AppError::new("WINDOW_ERROR", error.to_string()));
            }
            Ok(json!({"closed":true}))
        }
        _ => Err(AppError::new("WINDOW_ERROR", "invalid close action")),
    }
}

fn close_workspace_state(state: &AppState, workspace_id: &str) -> AppResult<()> {
    let ws = state.workspaces.get(workspace_id)?;
    state
        .build_coordinator
        .retire_workspace(&ws.root, ws.retire());
    if let Ok(searches) = state.searches.lock() {
        for (id, cancelled) in searches.values() {
            if id == workspace_id {
                cancelled.store(true, Ordering::SeqCst);
            }
        }
    }
    state
        .lsp_sessions
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "lsp lock"))?
        .retain(|(id, _), _| id != workspace_id);
    state
        .completion_indexes
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "completion cache lock"))?
        .remove(workspace_id);
    let mut terminals = state
        .terminals
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "terminal lock"))?;
    for (_, mut session) in terminals.extract_if(|_, session| session.workspace_id == workspace_id)
    {
        let _ = session.child.kill();
    }
    state
        .watchers
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "watcher lock"))?
        .remove(workspace_id);
    if let Ok(mut requested) = state.requested_files.lock() {
        requested.retain(|_, (id, _)| id != workspace_id);
    }
    state
        .pending_trust
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "trust lock"))?
        .remove(workspace_id);
    state
        .package_actions
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "package lock"))?
        .retain(|_, pending| pending.workspace_id != workspace_id);
    for install in state
        .package_installs
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "package install lock"))?
        .values()
    {
        if install.workspace_id == workspace_id {
            install.cancellation.cancel();
        }
    }
    state.workspaces.close(workspace_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenTerminalRequest {
    workspace_id: String,
    cols: u16,
    rows: u16,
}
#[tauri::command]
fn open_terminal(
    request: OpenTerminalRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if !(10..=500).contains(&request.cols) || !(5..=200).contains(&request.rows) {
        return Err(AppError::new("TERMINAL_INVALID", "terminal size"));
    }
    let system = portable_pty::native_pty_system();
    let pair = system
        .openpty(portable_pty::PtySize {
            rows: request.rows,
            cols: request.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| AppError::new("TERMINAL_FAILED", e.to_string()))?;
    #[cfg(windows)]
    let shell = "powershell.exe";
    #[cfg(not(windows))]
    let shell = "/bin/sh";
    let mut command = portable_pty::CommandBuilder::new(shell);
    command.cwd(&ws.root);
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| AppError::new("TERMINAL_FAILED", e.to_string()))?;
    #[cfg(windows)]
    let job = match child
        .process_id()
        .ok_or_else(|| AppError::new("TERMINAL_FAILED", "shell process ID unavailable"))
        .and_then(WindowsJob::attach)
    {
        Ok(job) => job,
        Err(error) => {
            let mut child = child;
            let _ = child.kill();
            return Err(error);
        }
    };
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| AppError::new("TERMINAL_FAILED", e.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| AppError::new("TERMINAL_FAILED", e.to_string()))?;
    let terminal_id = uuid::Uuid::new_v4().to_string();
    state
        .terminals
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "terminal lock"))?
        .insert(
            terminal_id.clone(),
            TerminalSession {
                workspace_id: ws.id.clone(),
                master: pair.master,
                writer,
                child,
                #[cfg(windows)]
                _job: job,
            },
        );
    let label = window.label().to_owned();
    let id = terminal_id.clone();
    let workspace_id = ws.id.clone();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut buffer = [0u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "terminalOutput", json!({"workspaceId":workspace_id,"terminalId":id,"dataBase64":base64::engine::general_purpose::STANDARD.encode(&buffer[..count])}));
            }
        }
    });
    Ok(json!({"terminalId":terminal_id}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalRequest {
    workspace_id: String,
    terminal_id: String,
    data: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}
#[tauri::command]
fn write_terminal(
    request: TerminalRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let data = request
        .data
        .ok_or_else(|| AppError::new("TERMINAL_INVALID", "missing data"))?;
    if data.len() > 64 * 1024 {
        return Err(AppError::new("TERMINAL_INVALID", "input too large"));
    }
    let mut sessions = state
        .terminals
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "terminal lock"))?;
    let session = sessions
        .get_mut(&request.terminal_id)
        .filter(|s| s.workspace_id == request.workspace_id)
        .ok_or_else(|| AppError::new("TERMINAL_NOT_FOUND", request.terminal_id))?;
    session.writer.write_all(data.as_bytes())?;
    session.writer.flush()?;
    Ok(json!({"written":true}))
}
#[tauri::command]
fn resize_terminal(
    request: TerminalRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let cols = request
        .cols
        .ok_or_else(|| AppError::new("TERMINAL_INVALID", "cols"))?;
    let rows = request
        .rows
        .ok_or_else(|| AppError::new("TERMINAL_INVALID", "rows"))?;
    if !(10..=500).contains(&cols) || !(5..=200).contains(&rows) {
        return Err(AppError::new("TERMINAL_INVALID", "size"));
    }
    let sessions = state
        .terminals
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "terminal lock"))?;
    let session = sessions
        .get(&request.terminal_id)
        .filter(|s| s.workspace_id == request.workspace_id)
        .ok_or_else(|| AppError::new("TERMINAL_NOT_FOUND", request.terminal_id))?;
    session
        .master
        .resize(portable_pty::PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| AppError::new("TERMINAL_FAILED", e.to_string()))?;
    Ok(json!({"resized":true}))
}
#[tauri::command]
fn close_terminal(
    request: TerminalRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let mut sessions = state
        .terminals
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "terminal lock"))?;
    if sessions
        .get(&request.terminal_id)
        .is_none_or(|s| s.workspace_id != request.workspace_id)
    {
        return Err(AppError::new("TERMINAL_NOT_FOUND", request.terminal_id));
    }
    let mut session = sessions.remove(&request.terminal_id).unwrap();
    let _ = session.child.kill();
    Ok(json!({"closed":true}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TreeRequest {
    workspace_id: String,
    directory: Option<String>,
    cursor: Option<usize>,
    limit: Option<usize>,
}
#[tauri::command]
async fn list_tree(
    request: TreeRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<TreePage> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        ws.tree(
            request.directory.as_deref(),
            request.cursor.unwrap_or(0),
            request.limit.unwrap_or(100),
        )
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}
#[tauri::command]
fn read_document(
    request: PathRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Document> {
    owned(&state, &window, &request.workspace_id)?.read(&request.path)
}

fn workspace_asset_path(ws: &workspace::Workspace, path: &str) -> AppResult<PathBuf> {
    let candidate = ws.resolve(path)?;
    if !candidate.is_file() {
        return Err(AppError::new("ASSET_INVALID", "not a file"));
    }
    let allowed = matches!(
        candidate
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "pdf" | "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp"
    );
    if !allowed {
        return Err(AppError::new("ASSET_INVALID", "unsupported type"));
    }
    Ok(candidate)
}
fn asset_revision(metadata: &fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{modified}", metadata.len())
}
#[tauri::command]
fn read_workspace_asset(
    request: PathRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let path = workspace_asset_path(&ws, &request.path)?;
    let metadata = fs::metadata(&path)?;
    if metadata.len() > 512 * 1024 * 1024 {
        return Err(AppError::new("ASSET_TOO_LARGE", "512 MiB limit"));
    }
    let inline = metadata.len() <= 8 * 1024 * 1024;
    let data = if inline {
        base64::engine::general_purpose::STANDARD.encode(fs::read(&path)?)
    } else {
        String::new()
    };
    Ok(
        json!({"mimeType":mime_for(&path),"dataBase64":data,"byteLength":metadata.len(),"revision":asset_revision(&metadata)}),
    )
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceAssetChunkRequest {
    workspace_id: String,
    path: String,
    revision: String,
    offset: u64,
    length: usize,
}
#[tauri::command]
fn read_workspace_asset_chunk(
    request: WorkspaceAssetChunkRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let path = workspace_asset_path(&ws, &request.path)?;
    if request.length == 0 || request.length > 1024 * 1024 {
        return Err(AppError::new("ASSET_INVALID", "chunk length"));
    }
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path)?;
    let metadata = file.metadata()?;
    if metadata.len() > 512 * 1024 * 1024
        || asset_revision(&metadata) != request.revision
        || request.offset > metadata.len()
    {
        return Err(AppError::new("EXTERNAL_CHANGE", "asset changed"));
    }
    file.seek(SeekFrom::Start(request.offset))?;
    let mut bytes = vec![
        0;
        request
            .length
            .min((metadata.len() - request.offset) as usize)
    ];
    file.read_exact(&mut bytes)?;
    Ok(
        json!({"offset":request.offset,"dataBase64":base64::engine::general_purpose::STANDARD.encode(&bytes),"done":request.offset+bytes.len() as u64>=metadata.len()}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveRequest {
    workspace_id: String,
    path: String,
    content: String,
    expected_revision: String,
}
#[tauri::command]
fn save_document(
    request: SaveRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<workspace::SaveResult> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let path = ws.resolve(&request.path)?;
    state
        .own_writes
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "write map lock"))?
        .insert(
            path.clone(),
            workspace::fingerprint(request.content.as_bytes()),
        );
    let result = match ws.save(&request.path, &request.content, &request.expected_revision) {
        Ok(result) => result,
        Err(error) => {
            state
                .own_writes
                .lock()
                .map_err(|_| AppError::new("INTERNAL", "write map lock"))?
                .remove(&path);
            return Err(error);
        }
    };
    state
        .build_coordinator
        .invalidate(&ws.root, result.workspace_revision);
    let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "treeChanged", json!({"workspaceId":ws.id,"workspaceRevision":result.workspace_revision,"paths":[request.path],"changeKind":"documentSaved"}));
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateEntryRequest {
    workspace_id: String,
    path: String,
    kind: EntryKind,
    content: Option<String>,
}
#[tauri::command]
fn create_entry(
    request: CreateEntryRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let revision = ws.create(&request.path, request.kind, request.content.as_deref())?;
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "treeChanged",
        json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[request.path]}),
    );
    Ok(json!({"workspaceRevision":revision}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CopyEntryRequest {
    workspace_id: String,
    from: String,
    to: String,
}
#[tauri::command]
async fn copy_entry(
    request: CopyEntryRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let CopyEntryRequest { from, to, .. } = request;
    let destination = to.clone();
    let workspace = ws.clone();
    let revision = tauri::async_runtime::spawn_blocking(move || workspace.copy_entry(&from, &to))
        .await
        .map_err(|e| AppError::new("INTERNAL", e.to_string()))??;
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "treeChanged",
        json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[destination]}),
    );
    Ok(json!({"workspaceRevision":revision}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrepareFigureImageRequest {
    workspace_id: String,
    source: FigureImageSource,
}

#[tauri::command]
async fn prepare_figure_image(
    request: PrepareFigureImageRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<FigureImage> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let workspace = ws.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        workspace.prepare_figure_image(request.source)
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))??;
    if result.imported {
        state
            .build_coordinator
            .invalidate(&ws.root, result.workspace_revision);
        let directory = result.path.split('/').next().unwrap_or_default();
        let _ = window.emit_to(
            tauri::EventTarget::webview_window(window.label()),
            "treeChanged",
            json!({
                "workspaceId": ws.id,
                "workspaceRevision": result.workspace_revision,
                "paths": [directory, &result.path]
            }),
        );
    }
    Ok(result)
}

#[tauri::command]
async fn reveal_entry(
    request: PathRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = ws.reveal_path(&request.path)?;
        if request.path.is_empty() {
            tauri_plugin_opener::open_path(&path, None::<&str>)
        } else {
            tauri_plugin_opener::reveal_item_in_dir(&path)
        }
        .map_err(|e| AppError::new("OPEN_FAILED", e.to_string()))?;
        Ok(json!({"revealed":true}))
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRequest {
    workspace_id: String,
    path: String,
    expected_revision: Option<String>,
}
#[tauri::command]
fn delete_entry(
    request: DeleteRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let revision = ws.delete(&request.path, request.expected_revision.as_deref())?;
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "treeChanged",
        json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[request.path]}),
    );
    Ok(json!({"workspaceRevision":revision}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangesRequest {
    workspace_id: String,
    changes: Vec<ReviewedChange>,
}
#[tauri::command]
fn apply_reviewed_changes(
    request: ChangesRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let revision = ws.apply_changes(&request.changes)?;
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "treeChanged", json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":request.changes.iter().map(|change|&change.path).collect::<Vec<_>>()}));
    Ok(json!({"workspaceRevision":revision}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveRequest {
    workspace_id: String,
    from: String,
    to: String,
    updates: Option<Vec<ReviewedChange>>,
}
#[tauri::command]
fn move_entry(
    request: MoveRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let config_change_needed = {
        let project = config::get_project(&ws)?;
        project
            .main_document
            .as_deref()
            .is_some_and(|path| remap_moved_path(path, &request.from, &request.to).is_some())
            || project
                .bibliography_file
                .as_deref()
                .is_some_and(|path| remap_moved_path(path, &request.from, &request.to).is_some())
    };
    if config_change_needed
        && !request.updates.as_ref().is_some_and(|changes| {
            changes
                .iter()
                .any(|change| change.path == ".open-latex-ide/project.json")
        })
    {
        return Err(AppError::new(
            "REVIEW_REQUIRED",
            "configured document path changes with move",
        ));
    }
    let revision = if let Some(changes) = &request.updates {
        ws.move_reviewed(&request.from, &request.to, changes)?
    } else {
        ws.move_entry(&request.from, &request.to)?
    };
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(
        tauri::EventTarget::webview_window(window.label()),
        "treeChanged",
        json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[request.from,request.to]}),
    );
    Ok(json!({"workspaceRevision":revision}))
}

fn walk_source_files(
    root: &Path,
    dir: &Path,
    output: &mut Vec<PathBuf>,
    max: usize,
) -> AppResult<()> {
    if output.len() >= max {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_name() == ".open-latex-ide" {
            continue;
        }
        let Ok(metadata) = path.symlink_metadata() else {
            continue;
        };
        if !workspace::regular_entry(&metadata) {
            continue;
        }
        if metadata.is_dir() {
            walk_source_files(root, &path, output, max)?;
        } else if matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("tex" | "ltx" | "sty" | "cls" | "bib")
        ) && path.starts_with(root)
        {
            output.push(path);
        }
        if output.len() >= max {
            break;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchRequest {
    workspace_id: String,
    query: String,
    case_sensitive: Option<bool>,
    limit: Option<usize>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelSearchRequest {
    workspace_id: String,
    request_id: String,
}

#[tauri::command]
fn cancel_search(
    request: CancelSearchRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    owned(&state, &window, &request.workspace_id)?;
    let searches = state
        .searches
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "search lock"))?;
    let found = searches
        .get(&request.request_id)
        .filter(|(workspace, _)| workspace == &request.workspace_id);
    if let Some((_, cancelled)) = found {
        cancelled.store(true, Ordering::SeqCst);
    }
    Ok(json!({"cancelled":found.is_some()}))
}

#[tauri::command]
fn start_search(
    request: SearchRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.query.is_empty() || request.query.len() > 256 || request.query.contains('\0') {
        return Err(AppError::new("SEARCH_INVALID", "query length"));
    }
    let request_id = uuid::Uuid::new_v4().to_string();
    let case_sensitive = request.case_sensitive.unwrap_or(false);
    let limit = request.limit.unwrap_or(200).clamp(1, 2000);
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut searches = state
            .searches
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "search lock"))?;
        if searches.len() >= 4 {
            return Err(AppError::new("SEARCH_BUSY", "too many searches"));
        }
        searches.insert(request_id.clone(), (ws.id.clone(), cancelled.clone()));
    }
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let request_id_for_task = request_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut stack = vec![ws.root.clone()];
        let custom_output = config::get_project(&ws)
            .ok()
            .and_then(|project| project.output_directory)
            .and_then(|path| ws.resolve(&path).ok());
        let mut scanned_files = 0usize;
        let mut scanned_directories = 0usize;
        let mut total_matches = 0usize;
        let mut scope_limited = false;
        let mut truncated = false;
        let mut batch = Vec::new();
        let mut last_progress = std::time::Instant::now();
        let emit = |items: Vec<Value>,
                    done: bool,
                    cancelled_now: bool,
                    scanned_files: usize,
                    scanned_directories: usize,
                    total_matches: usize,
                    truncated: bool,
                    scope_limited: bool| {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "searchProgress", json!({"workspaceId":ws.id,"requestId":request_id_for_task,"caseSensitive":case_sensitive,"matches":items,"scannedFiles":scanned_files,"scannedDirectories":scanned_directories,"totalMatches":total_matches,"truncated":truncated,"scopeLimited":scope_limited,"done":done,"cancelled":cancelled_now}));
            }
        };
        'scan: while let Some(dir) = stack.pop() {
            if cancelled.load(Ordering::SeqCst) {
                break;
            }
            scanned_directories += 1;
            if scanned_directories > 20_000 {
                scope_limited = true;
                break;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                scope_limited = true;
                continue;
            };
            for entry in entries.flatten() {
                if cancelled.load(Ordering::SeqCst) {
                    break 'scan;
                }
                let path = entry.path();
                let name = entry.file_name();
                if name == ".open-latex-ide"
                    || name == ".git"
                    || name == "node_modules"
                    || custom_output
                        .as_ref()
                        .is_some_and(|output| path.starts_with(output))
                {
                    continue;
                }
                let Ok(metadata) = fs::symlink_metadata(&path) else {
                    scope_limited = true;
                    continue;
                };
                if metadata.file_type().is_symlink() {
                    continue;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if metadata.file_attributes() & 0x400 != 0 {
                        continue;
                    }
                }
                if metadata.is_dir() {
                    stack.push(path);
                    continue;
                }
                if !metadata.is_file() {
                    continue;
                }
                scanned_files += 1;
                if scanned_files > 20_000 {
                    scope_limited = true;
                    break 'scan;
                }
                if !matches!(
                    path.extension()
                        .and_then(|ext| ext.to_str())
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("tex" | "ltx" | "sty" | "cls" | "bib" | "txt" | "md" | "csv" | "json")
                ) {
                    continue;
                }
                if metadata.len() > workspace::MAX_DOCUMENT_BYTES as u64 {
                    scope_limited = true;
                    continue;
                }
                let Ok(bytes) = workspace::read_bounded(&path, workspace::MAX_DOCUMENT_BYTES)
                else {
                    scope_limited = true;
                    continue;
                };
                let Ok(content) = String::from_utf8(bytes) else {
                    continue;
                };
                let relative = path
                    .strip_prefix(&ws.root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                for (line_no, line) in content.lines().enumerate() {
                    if cancelled.load(Ordering::SeqCst) {
                        break 'scan;
                    }
                    for column in search_columns_bounded(
                        line,
                        &request.query,
                        case_sensitive,
                        limit - total_matches,
                        Some(&cancelled),
                    ) {
                        total_matches += 1;
                        batch.push(json!({"path":relative,"line":line_no+1,"column":column,"preview":line.chars().take(300).collect::<String>()}));
                        if batch.len() >= 64 {
                            emit(
                                std::mem::take(&mut batch),
                                false,
                                false,
                                scanned_files,
                                scanned_directories,
                                total_matches,
                                false,
                                scope_limited,
                            );
                            last_progress = std::time::Instant::now();
                        }
                        if total_matches >= limit {
                            truncated = true;
                            break 'scan;
                        }
                    }
                    if last_progress.elapsed() >= std::time::Duration::from_millis(250) {
                        emit(
                            std::mem::take(&mut batch),
                            false,
                            false,
                            scanned_files,
                            scanned_directories,
                            total_matches,
                            false,
                            scope_limited,
                        );
                        last_progress = std::time::Instant::now();
                    }
                }
                if scanned_files.is_multiple_of(256) {
                    emit(
                        std::mem::take(&mut batch),
                        false,
                        false,
                        scanned_files,
                        scanned_directories,
                        total_matches,
                        false,
                        scope_limited,
                    );
                    last_progress = std::time::Instant::now();
                }
            }
        }
        emit(
            batch,
            true,
            cancelled.load(Ordering::SeqCst),
            scanned_files,
            scanned_directories,
            total_matches,
            truncated,
            scope_limited,
        );
        let state = app.state::<AppState>();
        if let Ok(mut searches) = state.searches.lock() {
            searches.remove(&request_id_for_task);
        };
    });
    Ok(json!({"requestId":request_id,"caseSensitive":case_sensitive}))
}
fn search_columns_bounded(
    line: &str,
    query: &str,
    case_sensitive: bool,
    limit: usize,
    cancelled: Option<&AtomicBool>,
) -> Vec<usize> {
    if query.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut haystack = String::with_capacity(line.len());
    let mut offsets = Vec::with_capacity(line.len().min(4096));
    let mut utf16 = 0usize;
    for (index, character) in line.chars().enumerate() {
        if index.is_multiple_of(4096) && cancelled.is_some_and(|flag| flag.load(Ordering::Relaxed))
        {
            return Vec::new();
        }
        if case_sensitive {
            offsets.push((haystack.len(), utf16 + 1));
            haystack.push(character);
        } else {
            for lowered in character.to_lowercase() {
                offsets.push((haystack.len(), utf16 + 1));
                haystack.push(lowered);
            }
        }
        utf16 += character.len_utf16();
    }
    let needle = if case_sensitive {
        query.to_owned()
    } else {
        query.to_lowercase()
    };
    let mut matches = Vec::with_capacity(limit.min(64));
    let mut next_offset = 0usize;
    for (index, (byte, _)) in haystack.match_indices(&needle).enumerate() {
        if index.is_multiple_of(256) && cancelled.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
            break;
        }
        while next_offset < offsets.len() && offsets[next_offset].0 < byte {
            next_offset += 1;
        }
        if let Some((start, column)) = offsets.get(next_offset) {
            if *start == byte {
                matches.push(*column);
                if matches.len() >= limit {
                    break;
                }
            }
        }
    }
    matches
}
#[tauri::command]
async fn search_workspace(
    request: SearchRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.query.is_empty() || request.query.len() > 256 {
        return Err(AppError::new("SEARCH_INVALID", "query length"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        walk_source_files(&ws.root, &ws.root, &mut files, 20000)?;
        let limit = request.limit.unwrap_or(200).clamp(1,2000);
        let mut matches = Vec::new();
        for file in files {
            let Ok(metadata) = fs::metadata(&file) else { continue };
            if metadata.len() > 4 * 1024 * 1024 { continue; }
            let Ok(content) = fs::read_to_string(&file) else { continue };
            for (line_no, line) in content.lines().enumerate() {
                for column in search_columns_bounded(line, &request.query, request.case_sensitive.unwrap_or(false), limit - matches.len(), None) {
                    let path = file.strip_prefix(&ws.root).unwrap().to_string_lossy().replace('\\', "/");
                    matches.push(json!({"path":path,"line":line_no+1,"column":column,"preview":line.chars().take(300).collect::<String>()}));
                    if matches.len() >= limit { return Ok(json!({"matches":matches,"truncated":true})); }
                }
            }
        }
        Ok(json!({"matches":matches,"truncated":false}))
    }).await.map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewMoveRequest {
    workspace_id: String,
    from: String,
    to: String,
}
fn clean_relative(path: &str) -> Option<String> {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part if part.contains('\\') || part.contains(':') => return None,
            part => parts.push(part),
        }
    }
    Some(parts.join("/"))
}
fn path_from_directory(directory: &str, target: &str) -> String {
    let from: Vec<_> = directory.split('/').filter(|p| !p.is_empty()).collect();
    let to: Vec<_> = target.split('/').filter(|p| !p.is_empty()).collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    std::iter::repeat_n("..", from.len() - common)
        .chain(to[common..].iter().copied())
        .collect::<Vec<_>>()
        .join("/")
}
fn reference_exists(ws: &Workspace, path: &str, command: &str) -> bool {
    let is_file = |path: &str| ws.reveal_path(path).is_ok_and(|path| path.is_file());
    if is_file(path) {
        return true;
    }
    if Path::new(path).extension().is_some() {
        return false;
    }
    let extensions: &[&str] = match command {
        "input" | "include" => &["tex"],
        "addbibresource" | "bibliography" => &["bib"],
        "includegraphics" => &["pdf", "png", "jpg", "jpeg", "eps", "mps", "svg"],
        _ => &[],
    };
    extensions
        .iter()
        .any(|ext| is_file(&format!("{path}.{ext}")))
}

fn moved_reference(
    ws: &Workspace,
    command: &str,
    argument: &str,
    including_file: &str,
    from: &str,
    to: &str,
) -> Option<String> {
    let trimmed = argument.trim();
    if trimmed.is_empty() || trimmed.contains(['{', '}', '\\']) {
        return None;
    }
    let directory = including_file
        .rsplit_once('/')
        .map(|(dir, _)| dir)
        .unwrap_or("");
    let moved_file = remap_moved_path(including_file, from, to);
    let destination_directory = moved_file.as_deref().map_or(directory, |path| {
        path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("")
    });
    let has_extension = Path::new(trimmed).extension().is_some();
    let from_extension = Path::new(from)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    for (base, relative_style) in [(directory, true), ("", false)] {
        let joined = if base.is_empty() {
            trimmed.to_owned()
        } else {
            format!("{base}/{trimmed}")
        };
        let Some(candidate) = clean_relative(&joined) else {
            continue;
        };
        let candidate_with_extension = if has_extension || from_extension.is_empty() {
            candidate.clone()
        } else {
            format!("{candidate}.{from_extension}")
        };
        let mapped = if candidate_with_extension == from {
            Some(to.to_owned())
        } else {
            candidate_with_extension
                .strip_prefix(&format!("{from}/"))
                .map(|suffix| format!("{to}/{suffix}"))
        };
        if let Some(mut mapped) = mapped {
            if !has_extension
                && !from_extension.is_empty()
                && mapped.ends_with(&format!(".{from_extension}"))
            {
                mapped.truncate(mapped.len() - from_extension.len() - 1);
            }
            return Some(if relative_style {
                path_from_directory(destination_directory, &mapped)
            } else {
                mapped
            });
        }
    }
    if directory != destination_directory
        && (trimmed.starts_with("./") || trimmed.starts_with("../"))
    {
        let candidate = if directory.is_empty() {
            clean_relative(trimmed)?
        } else {
            clean_relative(&format!("{directory}/{trimmed}"))?
        };
        let root_candidate = clean_relative(trimmed);
        let ambiguous = root_candidate
            .as_deref()
            .is_some_and(|root| root != candidate && reference_exists(ws, root, command));
        if !ambiguous && reference_exists(ws, &candidate, command) {
            return Some(path_from_directory(destination_directory, &candidate));
        }
    }
    None
}
fn preview_reference_edits(
    ws: &Workspace,
    before: &str,
    including_file: &str,
    from: &str,
    to: &str,
) -> AppResult<String> {
    let pattern = Regex::new(r"\\(input|include|includegraphics|bibliography|addbibresource)\s*(?:\[[^]]*\])?\s*\{([^}]+)\}").map_err(|e|AppError::new("INTERNAL",e.to_string()))?;
    let mut edits = Vec::new();
    for captures in pattern.captures_iter(before) {
        let command = &captures[1];
        let Some(argument) = captures.get(2) else {
            continue;
        };
        let line_start = before[..argument.start()]
            .rfind('\n')
            .map(|p| p + 1)
            .unwrap_or(0);
        if before[line_start..argument.start()]
            .chars()
            .enumerate()
            .any(|(i, ch)| {
                ch == '%'
                    && (i == 0
                        || before[line_start..argument.start()]
                            .chars()
                            .take(i)
                            .last()
                            .is_none_or(|c| c != '\\'))
            })
        {
            continue;
        }
        let mut replacement = String::new();
        for (index, piece) in argument.as_str().split(',').enumerate() {
            if index > 0 {
                replacement.push(',');
            }
            if let Some(mapped) = moved_reference(ws, command, piece, including_file, from, to) {
                let leading = piece.len() - piece.trim_start().len();
                let trailing = piece.len() - piece.trim_end().len();
                replacement.push_str(&piece[..leading]);
                replacement.push_str(&mapped);
                replacement.push_str(&piece[piece.len() - trailing..]);
            } else {
                replacement.push_str(piece);
            }
        }
        if replacement != argument.as_str() {
            edits.push((argument.start(), argument.end(), replacement));
        }
    }
    let mut after = before.to_owned();
    for (start, end, replacement) in edits.into_iter().rev() {
        after.replace_range(start..end, &replacement);
    }
    Ok(after)
}

fn remap_moved_path(path: &str, from: &str, to: &str) -> Option<String> {
    if path == from {
        Some(to.to_owned())
    } else {
        path.strip_prefix(from)
            .and_then(|suffix| suffix.strip_prefix('/'))
            .map(|suffix| format!("{to}/{suffix}"))
    }
}
#[tauri::command]
async fn preview_move(
    request: PreviewMoveRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        ws.validate_move(&request.from, &request.to)?;
        let mut files = Vec::new();
        walk_source_files(&ws.root, &ws.root, &mut files, 20000)?;
        let mut changes = Vec::new();
        let mut warnings = Vec::new();
        let old_no_ext = Path::new(&request.from)
            .with_extension("")
            .to_string_lossy()
            .replace('\\', "/");
        for file in files {
            if fs::metadata(&file).is_ok_and(|m| m.len() > 4 * 1024 * 1024) {
                continue;
            }
            let Ok(before) = fs::read_to_string(&file) else {
                continue;
            };
            let path = file
                .strip_prefix(&ws.root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let after = preview_reference_edits(&ws, &before, &path, &request.from, &request.to)?;
            if after != before {
                changes.push(ReviewedChange {
                    path,
                    expected_revision: workspace::fingerprint(before.as_bytes()),
                    before,
                    after,
                });
            } else if before.contains(&request.from) || before.contains(&old_no_ext) {
                warnings.push(format!("Unrecognized reference in {path}"));
            }
        }
        let config_path = config::project_path(&ws)?;
        if config_path.exists() {
            let before = fs::read_to_string(&config_path)?;
            let mut project: config::ProjectConfig = serde_json::from_str(&before)
                .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?;
            let mut changed = false;
            if let Some(path) = project
                .main_document
                .as_deref()
                .and_then(|path| remap_moved_path(path, &request.from, &request.to))
            {
                project.main_document = Some(path);
                changed = true;
            }
            if let Some(path) = project
                .bibliography_file
                .as_deref()
                .and_then(|path| remap_moved_path(path, &request.from, &request.to))
            {
                project.bibliography_file = Some(path);
                changed = true;
            }
            if changed {
                let after = serde_json::to_string_pretty(&project)
                    .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?;
                changes.push(ReviewedChange {
                    path: ".open-latex-ide/project.json".into(),
                    expected_revision: workspace::fingerprint(before.as_bytes()),
                    before,
                    after,
                });
            }
        }
        Ok(json!({"changes":changes,"warnings":warnings}))
    })
    .await
    .map_err(|e| AppError::new("INTERNAL", e.to_string()))?
}

#[tauri::command]
async fn get_project_config(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let revision = ws.revision();
        let project_config = config::get_project(&ws)?;
        Ok(project_config_payload(&ws, revision, project_config))
    })
    .await
    .map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}

fn project_config_payload(
    ws: &workspace::Workspace,
    revision: u64,
    project_config: config::ProjectConfig,
) -> Value {
    let discovery = ws.main_documents(project_config.output_directory.as_deref());
    let detected = discovery.detected();
    let main = main_document::resolve(ws, project_config.main_document.as_deref(), detected);
    let resolution =
        project_config.resolve_pdf_engine(ws, main.as_ref().map(|main| main.path.as_str()));
    with_pdf_engine_resolution(
        json!({
            "workspaceRevision":revision,
            "projectConfig":project_config,
            "mainDocumentResolution":main,
            "detectedMainDocument":detected,
            "mainDocumentChoices":discovery.choices,
            "mainDocumentChoicesPartial":discovery.partial,
            "candidates":discovery.candidates,
        }),
        resolution,
    )
}
#[tauri::command]
fn read_project_config_source(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let path = config::project_path(&ws)?;
    if !path.exists() {
        return Ok(json!({"content":null,"revision":"absent"}));
    }
    let bytes = workspace::read_bounded(&path, 1024 * 1024)?;
    let content = String::from_utf8(bytes.clone())
        .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?;
    Ok(json!({"content":content,"revision":workspace::fingerprint(&bytes)}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepairProjectConfigRequest {
    workspace_id: String,
    content: String,
    expected_revision: String,
}
#[tauri::command]
fn repair_project_config(
    request: RepairProjectConfigRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    if request.content.len() > 1024 * 1024 {
        return Err(AppError::new(
            "FILE_TOO_LARGE",
            "project config exceeds 1 MiB",
        ));
    }
    let proposed: config::ProjectConfig = serde_json::from_str(&request.content)
        .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?;
    proposed.validate(&ws)?;
    let path = config::project_path(&ws)?;
    let before = if request.expected_revision == "absent" {
        String::new()
    } else {
        String::from_utf8(workspace::read_bounded(&path, 1024 * 1024)?)
            .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?
    };
    let own_path = remember_own_write(&state, &path, request.content.as_bytes())?;
    let revision = match ws.apply_changes(&[ReviewedChange {
        path: ".open-latex-ide/project.json".into(),
        before,
        after: request.content,
        expected_revision: request.expected_revision,
    }]) {
        Ok(revision) => revision,
        Err(error) => {
            forget_own_write(&state, &own_path)?;
            return Err(error);
        }
    };
    state.build_coordinator.invalidate(&ws.root, revision);
    let _ = window.emit_to(tauri::EventTarget::webview_window(window.label()), "treeChanged", json!({"workspaceId":ws.id,"workspaceRevision":revision,"paths":[".open-latex-ide/project.json"]}));
    Ok(project_config_payload(&ws, revision, proposed))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetProjectRequest {
    workspace_id: String,
    config: config::ProjectConfig,
}
#[tauri::command]
fn set_project_config(
    request: SetProjectRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let mut prepared = request.config.clone();
    if let Ok(previous) = config::get_project(&ws) {
        if let Some(path) = prepared
            .main_document
            .as_deref()
            .filter(|path| Some(*path) != previous.main_document.as_deref())
        {
            main_document::validate_selection(&ws, path)?;
        }
        for (key, value) in previous.extra {
            prepared.extra.entry(key).or_insert(value);
        }
    }
    let path = config::project_path(&ws)?;
    let encoded = serde_json::to_vec_pretty(&prepared)
        .map_err(|error| AppError::new("CONFIG_INVALID", error.to_string()))?;
    let own_path = remember_own_write(&state, &path, &encoded)?;
    let project_config = match config::set_project(&ws, request.config) {
        Ok(config) => config,
        Err(error) => {
            forget_own_write(&state, &own_path)?;
            return Err(error);
        }
    };
    let revision = ws.external_changed();
    state.build_coordinator.invalidate(&ws.root, revision);
    Ok(project_config_payload(&ws, revision, project_config))
}
#[tauri::command]
fn get_user_settings() -> AppResult<config::UserSettings> {
    config::read_user()
}
#[derive(Deserialize)]
struct SettingsRequest {
    settings: config::UserSettings,
}
#[tauri::command]
fn set_user_settings(
    request: SettingsRequest,
    state: tauri::State<'_, AppState>,
) -> AppResult<config::UserSettings> {
    let settings = {
        let _package_guard = state
            .package_settings_lock
            .lock()
            .map_err(|_| AppError::new("INTERNAL", "package settings lock"))?;
        config::write_user(request.settings)?
    };
    let mut sessions = state
        .lsp_sessions
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "lsp lock"))?;
    for ((_, server), session) in sessions.iter_mut() {
        if server == "ltex" {
            session
                .set_dictionary(settings.personal_dictionary.clone())
                .map_err(service_error)?;
        }
    }
    Ok(settings)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustRequest {
    workspace_id: String,
    recipe_fingerprint: String,
}
#[tauri::command]
async fn grant_project_trust(
    request: TrustRequest,
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    let pending = state
        .pending_trust
        .lock()
        .map_err(|_| AppError::new("INTERNAL", "trust lock"))?
        .remove(&request.recipe_fingerprint)
        .ok_or_else(|| AppError::new("PROJECT_UNTRUSTED", "recipe fingerprint was not reviewed"))?;
    if pending.workspace_id != ws.id {
        return Err(AppError::new("PROJECT_UNTRUSTED", "wrong workspace"));
    }
    let current = service_build_request(&ws, &pending)?;
    let actual = latex_services::trust_fingerprint(&current.request).map_err(service_error)?;
    if actual.as_deref() != Some(&request.recipe_fingerprint) {
        return Err(AppError::new(
            "PROJECT_UNTRUSTED",
            "recipe changed since review",
        ));
    }
    if !app
        .dialog()
        .message(format!(
            "Trust executable build configuration in {}? Review the recipe before continuing.",
            ws.root.display()
        ))
        .title("Open LaTeX IDE")
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel)
        .blocking_show()
    {
        return Err(AppError::new("PROJECT_UNTRUSTED", "trust not granted"));
    }
    config::grant_trust(&ws, &request.recipe_fingerprint)?;
    Ok(json!({"trusted":true}))
}
#[tauri::command]
fn get_project_trust(
    request: TrustRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    Ok(json!({"trusted":config::project_trusted(&ws, &request.recipe_fingerprint)?}))
}
#[tauri::command]
fn revoke_project_trust(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    config::revoke_trust(&ws)?;
    Ok(json!({"trusted":false}))
}

#[tauri::command]
async fn list_themes() -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = config::app_data()?.join("themes");
        let selected = config::read_user()?.selected_theme;
        if !dir.exists() {
            return Ok(json!({"themes":[],"selectedTheme":null,"fallback":selected.is_some()}));
        }
        let mut themes = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if themes.len() >= 100 { break; }
            if !entry.file_type()?.is_file() || entry.path().extension().and_then(|ext| ext.to_str()) != Some("json") { continue; }
            let Ok(bytes) = workspace::read_bounded(&entry.path(), 1024 * 1024) else { continue; };
            let Ok(theme) = serde_json::from_slice::<Value>(&bytes) else { continue; };
            if config::validate_theme(&theme).is_ok() && theme.get("id").and_then(Value::as_str) == entry.path().file_stem().and_then(|id| id.to_str()) {
                themes.push(theme);
            }
        }
        let valid_selection = selected.as_ref().is_some_and(|id| themes.iter().any(|theme| theme.get("id").and_then(Value::as_str) == Some(id.as_str())));
        Ok(json!({"themes":themes,"selectedTheme":if valid_selection { selected.clone() } else { None },"fallback":selected.is_some() && !valid_selection}))
    }).await.map_err(|error| AppError::new("INTERNAL", error.to_string()))?
}
#[tauri::command]
async fn import_theme(app: AppHandle, window: WebviewWindow) -> AppResult<Option<Value>> {
    let Some(selection) = app
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("Theme JSON", &["json"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = selection
        .into_path()
        .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?;
    if fs::metadata(&path)?.len() > 1024 * 1024 {
        return Err(AppError::new("THEME_INVALID", "theme exceeds 1 MiB"));
    }
    let theme: Value = serde_json::from_slice(&fs::read(path)?)
        .map_err(|e| AppError::new("THEME_INVALID", e.to_string()))?;
    config::validate_theme(&theme)?;
    let id = theme.get("id").and_then(Value::as_str).unwrap();
    if id.len() > 100
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(AppError::new("THEME_INVALID", "invalid theme ID"));
    }
    let dir = config::app_data()?.join("themes");
    fs::create_dir_all(&dir)?;
    let stored = dir.join(format!("{id}.json"));
    if stored.exists() {
        return Err(AppError::new("THEME_INVALID", "duplicate theme ID"));
    }
    workspace::atomic_write(
        &stored,
        serde_json::to_string_pretty(&theme)
            .map_err(|e| AppError::new("THEME_INVALID", e.to_string()))?
            .as_bytes(),
    )?;
    Ok(Some(json!({"theme":theme})))
}

#[derive(Deserialize)]
struct ThemeRequest {
    theme: Value,
}
#[tauri::command]
async fn export_theme(
    request: ThemeRequest,
    app: AppHandle,
    window: WebviewWindow,
) -> AppResult<Value> {
    config::validate_theme(&request.theme)?;
    let Some(selection) = app
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("Theme JSON", &["json"])
        .blocking_save_file()
    else {
        return Ok(json!({"saved":false}));
    };
    let path = selection
        .into_path()
        .map_err(|e| AppError::new("DIALOG_ERROR", e.to_string()))?;
    workspace::atomic_write(
        &path,
        serde_json::to_string_pretty(&request.theme)
            .map_err(|e| AppError::new("THEME_INVALID", e.to_string()))?
            .as_bytes(),
    )?;
    Ok(json!({"saved":true}))
}

#[tauri::command]
fn list_recovery(
    request: WorkspaceRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    Ok(json!({"buffers":config::list_recovery(&ws)?}))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryRequest {
    workspace_id: String,
    path: String,
    content: Option<String>,
}
#[tauri::command]
fn store_recovery(
    request: RecoveryRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    config::write_recovery(&ws, &request.path, request.content.as_deref().unwrap_or(""))?;
    Ok(json!({"saved":true}))
}
#[tauri::command]
fn clear_recovery(
    request: RecoveryRequest,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> AppResult<Value> {
    let ws = owned(&state, &window, &request.workspace_id)?;
    config::clear_recovery(&ws, &request.path)?;
    Ok(json!({"cleared":true}))
}

fn parse_launch_path(args: &[String], cwd: &Path) -> AppResult<Option<PathBuf>> {
    if args.len() == 1 {
        return Ok(None);
    }
    if args.len() != 3 || args[1] != "--open" || args[2].is_empty() || args[2].contains('\0') {
        return Err(AppError::new("INVALID_ARGUMENT", "Use --open <folder>"));
    }
    let input = Path::new(&args[2]);
    let path = if input.is_absolute() {
        input.to_path_buf()
    } else {
        cwd.join(input)
    }
    .canonicalize()?;
    if !path.is_dir() {
        return Err(AppError::new("NOT_DIRECTORY", path.display().to_string()));
    }
    Ok(Some(path))
}

fn first_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next())
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let path = parse_launch_path(&args, Path::new(&cwd));
                if let Some(window) = first_window(&app) {
                    match path {
                        Ok(Some(path)) => {
                            let state = app.state::<AppState>();
                            state.manual_open_epoch.fetch_add(1, Ordering::SeqCst);
                            if let Err(error) = open_root_mode(
                                &app,
                                &window,
                                &state,
                                &path,
                                OpenMode::New,
                                None,
                                OpenPreconditions::default(),
                            ) {
                                eprintln!(
                                    "single-instance open failed: {} {:?}",
                                    error.code, error.detail
                                );
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                        _ => {
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                }
            });
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default());
    let builder = if let Some(key) = option_env!("OLI_UPDATE_PUBKEY").filter(|key| !key.is_empty())
    {
        builder.plugin(tauri_plugin_updater::Builder::new().pubkey(key).build())
    } else {
        builder
    };
    builder
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                if let Ok(Some(ws)) = state.workspaces.for_window(window.label()) {
                    if let Ok(sequence) = mark_active(&state, &ws.id) {
                        let app = app.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let state = app.state::<AppState>();
                            if let Some(error) = persist_active(&state, sequence, Some(&ws.root)) {
                                if let Some(window) = app.get_webview_window(
                                    &state
                                        .workspaces
                                        .owner(&ws.id)
                                        .ok()
                                        .flatten()
                                        .unwrap_or_default(),
                                ) {
                                    let _ = window.emit_to(
                                        tauri::EventTarget::webview_window(window.label()),
                                        "workspaceSessionWarning",
                                        error,
                                    );
                                }
                            }
                        });
                    }
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<AppState>();
                let approved = state
                    .approved_closes
                    .lock()
                    .is_ok_and(|mut approved| approved.remove(window.label()));
                if !approved {
                    api.prevent_close();
                    let _ = window.emit_to(
                        tauri::EventTarget::webview_window(window.label()),
                        "windowCloseRequested",
                        json!({"windowLabel":window.label()}),
                    );
                }
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let state = window.app_handle().state::<AppState>();
                if let Ok(mut pending) = state.pending_opens.lock() {
                    pending.retain(|_, item| item.caller != window.label());
                }
                if let Ok(Some(ws)) = state.workspaces.for_window(window.label()) {
                    let _ = close_workspace_state(&state, &ws.id);
                }
            }
        })
        .setup(|app| {
            let args = std::env::args().collect::<Vec<_>>();
            let path = parse_launch_path(&args, &std::env::current_dir()?).map_err(|e| {
                Box::<dyn std::error::Error>::from(format!("{}: {:?}", e.code, e.detail))
            })?;
            if let Some(path) = path {
                if let Some(window) = app.get_webview_window("main") {
                    let state = app.state::<AppState>();
                    state.manual_open_epoch.fetch_add(1, Ordering::SeqCst);
                    open_root(app.handle(), &window, &state, &path).map_err(|e| {
                        Box::<dyn std::error::Error>::from(format!("{}: {:?}", e.code, e.detail))
                    })?;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_workspace,
            pick_parent_directory,
            open_workspace,
            prepare_workspace_open,
            complete_workspace_open,
            cancel_workspace_open,
            restore_last_workspace,
            acknowledge_requested_file,
            current_workspace,
            list_recent_workspaces,
            create_workspace,
            close_workspace,
            complete_window_close,
            list_tree,
            read_document,
            read_workspace_asset,
            read_workspace_asset_chunk,
            save_document,
            search_workspace,
            start_search,
            cancel_search,
            create_entry,
            copy_entry,
            prepare_figure_image,
            reveal_entry,
            delete_entry,
            preview_move,
            apply_reviewed_changes,
            move_entry,
            get_project_config,
            read_project_config_source,
            repair_project_config,
            set_project_config,
            get_user_settings,
            set_user_settings,
            grant_project_trust,
            get_project_trust,
            revoke_project_trust,
            import_theme,
            list_themes,
            export_theme,
            list_recovery,
            store_recovery,
            clear_recovery,
            detect_tex,
            get_support_diagnostics,
            get_build_trust_fingerprint,
            start_build,
            cancel_build,
            get_build,
            get_artifact,
            read_artifact_chunk,
            export_artifact,
            open_artifact_external,
            print_artifact,
            prepare_package_install,
            install_package,
            cancel_package_install,
            zotero_search,
            zotero_collections,
            zotero_import::zotero_bibliographies,
            zotero_import::zotero_preview_import,
            assistant_preview,
            synctex_forward,
            synctex_inverse,
            format_document,
            lsp_open_document,
            lsp_change_document,
            lsp_close_document,
            lsp_request,
            project_completion_symbols,
            project_outline,
            lsp_poll,
            lsp_set_language,
            restart_language_service,
            open_terminal,
            write_terminal,
            resize_terminal,
            close_terminal,
            check_update,
            install_update,
            complete_update_install
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Open LaTeX IDE");
}

#[cfg(test)]
mod host_tests {
    #[cfg(windows)]
    #[test]
    fn windows_update_keeps_language_services_paused_until_installer_handoff_returns() {
        let state = super::AppState::default();
        let workspace = tempfile::tempdir().unwrap();
        let session = latex_services::LspSession::new(
            latex_services::LanguageServer::LtexPlus,
            "unused",
            workspace.path(),
        )
        .unwrap();
        super::lock_language_sessions(&state)
            .unwrap()
            .insert(("workspace".into(), "ltex".into()), session);

        let outcome = super::install_after_language_shutdown(&state, || {
            assert_eq!(
                super::lock_language_sessions(&state).err().unwrap().code,
                "UPDATE_IN_PROGRESS"
            );
            assert!(state.lsp_sessions.try_lock().is_ok());
            Err(super::AppError::new(
                "UPDATE_INSTALL_FAILED",
                "test handoff",
            ))
        });

        assert_eq!(outcome.unwrap_err().code, "UPDATE_INSTALL_FAILED");
        assert_eq!(super::lock_language_sessions(&state).unwrap().len(), 1);
    }

    #[test]
    fn bridge_commands_match_handler_manifest_and_capability() {
        let commands = [
            "prepare_workspace_open",
            "complete_workspace_open",
            "cancel_workspace_open",
            "restore_last_workspace",
            "acknowledge_requested_file",
            "project_completion_symbols",
            "project_outline",
            "copy_entry",
            "prepare_figure_image",
            "reveal_entry",
            "zotero_search",
            "zotero_collections",
        ];
        let build_source = include_str!("../build.rs");
        let manifest = build_source
            .split("const COMMANDS: &[&str] = &[")
            .nth(1)
            .unwrap()
            .split("];")
            .next()
            .unwrap();
        let handler_source = include_str!("lib.rs");
        let handler = handler_source
            .split("tauri::generate_handler![")
            .nth(1)
            .unwrap()
            .split("])")
            .next()
            .unwrap();
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let permissions = capability["permissions"].as_array().unwrap();
        assert!(
            permissions
                .iter()
                .any(|value| value.as_str() == Some("core:window:allow-close")),
            "File > Close window requires the scoped Tauri close permission"
        );
        let bridge = include_str!("../../src/bridge.ts");
        for command in commands {
            assert!(
                manifest.contains(&format!("\"{command}\"")),
                "missing build manifest: {command}"
            );
            assert!(
                handler
                    .lines()
                    .any(|line| line.trim() == format!("{command},")),
                "missing handler: {command}"
            );
            assert!(
                permissions.iter().any(|value| value.as_str()
                    == Some(format!("allow-{}", command.replace('_', "-")).as_str())),
                "missing capability: {command}"
            );
            assert!(
                bridge.contains(&format!("\"{command}\"")),
                "missing bridge invoke: {command}"
            );
        }
    }

    #[test]
    fn old_file_ack_does_not_erase_newer_request() {
        let mut files = std::collections::HashMap::new();
        files.insert(
            "main".into(),
            (
                "workspace".into(),
                super::RequestedFile {
                    request_id: "new".into(),
                    path: "chapter.tex".into(),
                },
            ),
        );
        assert!(!super::acknowledge_file_intent(
            &mut files,
            "main",
            "workspace",
            "old"
        ));
        assert!(files.contains_key("main"));
        assert!(super::acknowledge_file_intent(
            &mut files,
            "main",
            "workspace",
            "new"
        ));
        assert!(files.is_empty());
    }

    #[test]
    fn current_mode_reuses_welcome_and_new_mode_allocates_project_window() {
        let id = "0123456789abcdef";
        assert_eq!(
            super::target_label_for_mode("main", id, super::OpenMode::Current),
            "main"
        );
        assert_eq!(
            super::target_label_for_mode("main", id, super::OpenMode::New),
            "workspace-0123456789ab"
        );
    }

    #[test]
    fn explicit_close_selects_most_recent_remaining_open_workspace() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let third = tempfile::tempdir().unwrap();
        let spaces = crate::workspace::Workspaces::default();
        let a = spaces.open(first.path()).unwrap();
        let b = spaces.open(second.path()).unwrap();
        let c = spaces.open(third.path()).unwrap();
        let mut order = vec![a.id.clone(), b.id.clone(), c.id.clone()];
        spaces.close(&c.id).unwrap();
        assert_eq!(
            super::resume_after_explicit_close(&spaces, &mut order, &c.id),
            Some(b.root.clone())
        );
        spaces.close(&b.id).unwrap();
        assert_eq!(
            super::resume_after_explicit_close(&spaces, &mut order, &b.id),
            Some(a.root.clone())
        );
        spaces.close(&a.id).unwrap();
        assert_eq!(
            super::resume_after_explicit_close(&spaces, &mut order, &a.id),
            None
        );
    }

    #[test]
    fn open_token_is_single_use_and_wrong_window_cannot_consume_it() {
        let mut tokens = std::collections::HashMap::new();
        tokens.insert(
            "secret".into(),
            super::PendingWorkspaceOpen {
                caller: "main".into(),
                current_workspace_id: None,
                root: std::path::PathBuf::from("C:/test"),
                requested_file: None,
                mode: super::OpenMode::Current,
                target_owner: None,
            },
        );
        assert_eq!(
            super::take_pending_workspace_open(&mut tokens, "secret", "other")
                .unwrap_err()
                .code,
            "OPEN_STALE"
        );
        assert!(tokens.contains_key("secret"));
        super::take_pending_workspace_open(&mut tokens, "secret", "main").unwrap();
        assert_eq!(
            super::take_pending_workspace_open(&mut tokens, "secret", "main")
                .unwrap_err()
                .code,
            "OPEN_STALE"
        );
    }

    #[test]
    fn selected_file_uses_current_root_or_immediate_parent() {
        let project = tempfile::tempdir().unwrap();
        let nested = project.path().join("chapters");
        std::fs::create_dir(&nested).unwrap();
        let inside = nested.join("intro.tex");
        std::fs::write(&inside, "test").unwrap();
        let outside = tempfile::tempdir().unwrap();
        let external = outside.path().join("outside.tex");
        std::fs::write(&external, "test").unwrap();
        let spaces = crate::workspace::Workspaces::default();
        let current = spaces.open(project.path()).unwrap();
        let (root, file) = super::validated_open_target(&inside, "file", Some(&current)).unwrap();
        assert_eq!(root, current.root);
        assert_eq!(file.as_deref(), Some("chapters/intro.tex"));
        let (root, file) = super::validated_open_target(&external, "file", Some(&current)).unwrap();
        assert_eq!(root, outside.path().canonicalize().unwrap());
        assert_eq!(file.as_deref(), Some("outside.tex"));
    }

    #[test]
    fn invalid_open_target_leaves_existing_owner_untouched() {
        let project = tempfile::tempdir().unwrap();
        let spaces = crate::workspace::Workspaces::default();
        let current = spaces.open(project.path()).unwrap();
        spaces.bind(&current.id, "main").unwrap();
        assert!(super::validated_open_target(
            &project.path().join("missing"),
            "folder",
            Some(&current)
        )
        .is_err());
        assert_eq!(spaces.for_window("main").unwrap().unwrap().id, current.id);
    }

    use super::{
        bounded_build_log, cancel_active_package_install, cancel_pending_package_action,
        ensure_matching_failed_build, ensure_package_context_current, ensure_package_scan_current,
        finished_build_payload, finished_package_install_payload, host_build_id_for_artifact,
        package_context, plan_package_actions, preview_reference_edits, record_build_log,
        record_build_started, register_active_package_install, remap_moved_path,
        replace_pending_package_action, search_columns_bounded, take_pending_package_action,
        watcher_is_own_write, ActivePackageInstall, PendingPackageAction, PreparePackageRequest,
        MAX_STORED_BUILD_LOG_BYTES,
    };
    #[test]
    fn finished_build_forwards_miktex_perl_error_code_and_log() {
        let log = "MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'.";
        let payload = finished_build_payload(
            latex_services::BuildResult {
                build_id: "service-build".into(),
                revision: 4,
                state: latex_services::BuildState::Failed,
                artifact: None,
                diagnostics: vec![],
                log: log.into(),
                error: Some("Build exited 1".into()),
                error_code: Some("MIKTEX_PERL_MISSING".into()),
            },
            "workspace-one",
            "public-build",
            "pdf",
            "latexmk:pdflatex",
            std::path::Path::new("."),
            "main.tex",
        );
        assert_eq!(payload["buildId"], "public-build");
        assert_eq!(payload["state"], "failed");
        assert_eq!(payload["errorCode"], "MIKTEX_PERL_MISSING");
        assert_eq!(payload["log"], log);
        let ordinary = finished_build_payload(
            latex_services::BuildResult {
                build_id: "service-build".into(),
                revision: 4,
                state: latex_services::BuildState::Failed,
                artifact: None,
                diagnostics: vec![],
                log: "ordinary TeX failure".into(),
                error: Some("Build exited 1".into()),
                error_code: None,
            },
            "workspace-one",
            "public-build",
            "pdf",
            "latexmk:pdflatex",
            std::path::Path::new("."),
            "main.tex",
        );
        assert!(ordinary.get("errorCode").is_none());
    }
    #[test]
    fn prepared_package_action_expires_when_policy_or_distribution_changes() {
        let mut settings = crate::config::UserSettings {
            package_install_mode: "confirm".into(),
            ..Default::default()
        };
        let mut distribution = latex_services::Distribution {
            kind: latex_services::DistributionKind::TinyTex,
            bin_dir: "C:/isolated/tinytex/bin".into(),
            programs: std::collections::HashMap::new(),
            version: "test".into(),
        };
        let prepared = package_context(&settings, &distribution);
        ensure_package_context_current(&prepared, &package_context(&settings, &distribution))
            .unwrap();
        settings.package_install_mode = "never".into();
        assert_eq!(
            ensure_package_context_current(&prepared, &package_context(&settings, &distribution))
                .unwrap_err()
                .code,
            "PACKAGE_ACTION_STALE"
        );
        settings.package_install_mode = "confirm".into();
        settings.tex_bin_path = Some("C:/other-tex/bin".into());
        assert!(ensure_package_context_current(
            &prepared,
            &package_context(&settings, &distribution)
        )
        .is_err());
        settings.tex_bin_path = None;
        distribution.bin_dir = "C:/other-tex/bin".into();
        assert!(ensure_package_context_current(
            &prepared,
            &package_context(&settings, &distribution)
        )
        .is_err());
    }
    #[test]
    fn package_install_cancel_is_scoped_to_owning_workspace() {
        let cancellation = latex_services::PackageInstallCancellation::default();
        let active = std::collections::HashMap::from([(
            "token".to_owned(),
            ActivePackageInstall {
                workspace_id: "workspace-one".to_owned(),
                distribution_bin_dir: "C:/isolated/tex".into(),
                cancellation: cancellation.clone(),
            },
        )]);
        assert_eq!(
            cancel_active_package_install(&active, "workspace-two", "token")
                .unwrap_err()
                .code,
            "PACKAGE_INSTALL_DENIED"
        );
        assert!(!cancellation.is_cancelled());
        assert!(!cancel_active_package_install(&active, "workspace-one", "absent").unwrap());
        assert!(cancel_active_package_install(&active, "workspace-one", "token").unwrap());
        assert!(cancellation.is_cancelled());
    }
    #[test]
    fn package_install_registration_blocks_same_distribution_and_accepts_early_cancel() {
        let cancellation = latex_services::PackageInstallCancellation::default();
        let mut active = std::collections::HashMap::new();
        register_active_package_install(
            &mut active,
            "first".into(),
            ActivePackageInstall {
                workspace_id: "workspace-one".into(),
                distribution_bin_dir: "C:/shared/tex/bin".into(),
                cancellation: cancellation.clone(),
            },
        )
        .unwrap();
        assert_eq!(
            register_active_package_install(
                &mut active,
                "second".into(),
                ActivePackageInstall {
                    workspace_id: "workspace-two".into(),
                    distribution_bin_dir: "C:/shared/tex/bin".into(),
                    cancellation: latex_services::PackageInstallCancellation::default(),
                }
            )
            .unwrap_err()
            .code,
            "PACKAGE_INSTALL_IN_PROGRESS"
        );
        assert!(cancel_active_package_install(&active, "workspace-one", "first").unwrap());
        assert!(cancellation.is_cancelled());
        assert_eq!(active.len(), 1);
    }
    #[test]
    fn package_install_result_reports_exact_reviewed_owner_order() {
        let actions = ["owner-a", "owner-b"].map(|package| latex_services::PackageAction {
            package: package.into(),
            command: vec!["unused-installer".into()],
            requires_confirmation: true,
            manual_instruction: "manual".into(),
        });
        let result = finished_package_install_payload(
            &actions,
            vec!["owner-a".into(), "owner-b".into()],
            "log".into(),
        )
        .unwrap();
        assert_eq!(
            result["packages"],
            serde_json::json!(["owner-a", "owner-b"])
        );
        assert_eq!(
            finished_package_install_payload(
                &actions,
                vec!["owner-b".into(), "owner-a".into()],
                String::new(),
            )
            .unwrap_err()
            .code,
            "PACKAGE_INSTALL_FAILED"
        );
    }
    #[test]
    fn package_plan_dedupes_owner_ids_and_preserves_unresolved_files() {
        let plan = plan_package_actions(
            [
                "seed.sty",
                "other.sty",
                "duplicate.sty",
                "unknown.sty",
                "installed.sty",
            ]
            .into_iter()
            .map(str::to_owned),
            latex_services::PackageMode::Confirm,
            |file| Ok(file == "installed.sty"),
            |file, _| {
                if file == "unknown.sty" {
                    return Err(latex_services::ServiceError::new(
                        "PACKAGE_OWNER_UNKNOWN",
                        "unknown",
                    ));
                }
                Ok(latex_services::PackageAction {
                    package: if file == "duplicate.sty" || file == "other.sty" {
                        "owner-other"
                    } else {
                        "owner-seed"
                    }
                    .into(),
                    command: vec!["unused-installer".into()],
                    requires_confirmation: true,
                    manual_instruction: "manual".into(),
                })
            },
        )
        .unwrap();
        assert_eq!(
            plan.actions
                .iter()
                .map(|action| action.package.as_str())
                .collect::<Vec<_>>(),
            vec!["owner-seed", "owner-other"]
        );
        assert_eq!(
            plan.missing_files,
            vec!["seed.sty", "other.sty", "duplicate.sty", "unknown.sty"]
        );
        assert_eq!(plan.unresolved_files, vec!["unknown.sty"]);
        let never = plan_package_actions(
            ["seed.sty".to_owned()],
            latex_services::PackageMode::Never,
            |_| Ok(false),
            |_, _| panic!("Never policy must not resolve remote package owners"),
        )
        .unwrap();
        assert!(never.actions.is_empty());
        assert_eq!(never.unresolved_files, vec!["seed.sty"]);
        let bounded = plan_package_actions(
            (0..33).map(|index| format!("file{index}.sty")),
            latex_services::PackageMode::Confirm,
            |_| Ok(false),
            |file, _| {
                Ok(latex_services::PackageAction {
                    package: file.into(),
                    command: vec!["unused-installer".into()],
                    requires_confirmation: true,
                    manual_instruction: "manual".into(),
                })
            },
        )
        .unwrap();
        assert_eq!(bounded.actions.len(), 32);
        assert_eq!(bounded.unresolved_files, vec!["file32.sty"]);
    }
    #[test]
    fn package_preparation_requires_exact_failed_build_main_revision_and_file() {
        let builds = std::collections::HashMap::from([(
            "build-one".into(),
            serde_json::json!({
                "workspaceId":"workspace-one",
                "workspaceRevision":12,
                "mainDocument":"chapters/main.tex",
                "state":"failed",
                "missingPackage":"alpha.sty"
            }),
        )]);
        let mut request = PreparePackageRequest {
            workspace_id: "workspace-one".into(),
            package: "alpha.sty".into(),
            main_document: "chapters/main.tex".into(),
            workspace_revision: 12,
        };
        ensure_matching_failed_build(&builds, &request).unwrap();
        request.main_document = "other.tex".into();
        assert_eq!(
            ensure_matching_failed_build(&builds, &request)
                .unwrap_err()
                .code,
            "PACKAGE_ACTION_STALE"
        );
        request.main_document = "chapters/main.tex".into();
        request.workspace_revision = 13;
        assert!(ensure_matching_failed_build(&builds, &request).is_err());
        request.workspace_revision = 12;
        request.package = "beta.sty".into();
        assert!(ensure_matching_failed_build(&builds, &request).is_err());
        request.package = "alpha.sty".into();
        request.workspace_id = "workspace-two".into();
        assert!(ensure_matching_failed_build(&builds, &request).is_err());
    }
    #[test]
    fn package_token_is_owned_and_consumed_once() {
        let distribution = latex_services::Distribution {
            kind: latex_services::DistributionKind::TinyTex,
            bin_dir: "C:/isolated/tinytex/bin".into(),
            programs: std::collections::HashMap::new(),
            version: "test".into(),
        };
        let settings = crate::config::UserSettings::default();
        let mut actions = std::collections::HashMap::from([(
            "opaque-token".into(),
            PendingPackageAction {
                workspace_id: "workspace-one".into(),
                main_document: "main.tex".into(),
                initial_missing_file: "alpha.sty".into(),
                workspace_revision: 4,
                scan: latex_services::DependencyScan {
                    sources: vec![],
                    dependencies: vec![],
                    dynamic_references_skipped: false,
                },
                actions: vec![],
                context: package_context(&settings, &distribution),
            },
        )]);
        assert_eq!(
            take_pending_package_action(&mut actions, "workspace-two", "opaque-token")
                .unwrap_err()
                .code,
            "PACKAGE_INSTALL_DENIED"
        );
        assert_eq!(actions.len(), 1);
        let consumed =
            take_pending_package_action(&mut actions, "workspace-one", "opaque-token").unwrap();
        assert_eq!(consumed.initial_missing_file, "alpha.sty");
        assert_eq!(
            take_pending_package_action(&mut actions, "workspace-one", "opaque-token")
                .unwrap_err()
                .code,
            "PACKAGE_INSTALL_DENIED"
        );
    }
    #[test]
    fn package_pending_token_can_be_canceled_before_install_starts() {
        let distribution = latex_services::Distribution {
            kind: latex_services::DistributionKind::TinyTex,
            bin_dir: "C:/isolated/tinytex/bin".into(),
            programs: std::collections::HashMap::new(),
            version: "test".into(),
        };
        let mut actions = std::collections::HashMap::from([(
            "token".into(),
            PendingPackageAction {
                workspace_id: "workspace-one".into(),
                main_document: "main.tex".into(),
                initial_missing_file: "alpha.sty".into(),
                workspace_revision: 1,
                scan: latex_services::DependencyScan {
                    sources: vec![],
                    dependencies: vec![],
                    dynamic_references_skipped: false,
                },
                actions: vec![],
                context: package_context(&crate::config::UserSettings::default(), &distribution),
            },
        )]);
        assert_eq!(
            cancel_pending_package_action(&mut actions, "workspace-two", "token")
                .unwrap_err()
                .code,
            "PACKAGE_INSTALL_DENIED"
        );
        assert!(cancel_pending_package_action(&mut actions, "workspace-one", "token").unwrap());
        assert!(!cancel_pending_package_action(&mut actions, "workspace-one", "token").unwrap());
        assert!(take_pending_package_action(&mut actions, "workspace-one", "token").is_err());
    }
    #[test]
    fn package_preparation_retains_only_latest_token_per_workspace() {
        let distribution = latex_services::Distribution {
            kind: latex_services::DistributionKind::TinyTex,
            bin_dir: "C:/isolated/tinytex/bin".into(),
            programs: std::collections::HashMap::new(),
            version: "test".into(),
        };
        let settings = crate::config::UserSettings::default();
        let pending = |workspace_id: &str| PendingPackageAction {
            workspace_id: workspace_id.into(),
            main_document: "main.tex".into(),
            initial_missing_file: "alpha.sty".into(),
            workspace_revision: 1,
            scan: latex_services::DependencyScan {
                sources: vec![],
                dependencies: vec![],
                dynamic_references_skipped: false,
            },
            actions: vec![],
            context: package_context(&settings, &distribution),
        };
        let mut actions = std::collections::HashMap::new();
        replace_pending_package_action(&mut actions, "old".into(), pending("workspace-one"));
        replace_pending_package_action(&mut actions, "other".into(), pending("workspace-two"));
        replace_pending_package_action(&mut actions, "latest".into(), pending("workspace-one"));
        assert_eq!(actions.len(), 2);
        assert!(!actions.contains_key("old"));
        assert!(actions.contains_key("latest"));
        assert!(actions.contains_key("other"));
    }
    #[test]
    fn package_snapshot_detects_external_source_edit_without_watcher_revision() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("chapters")).unwrap();
        std::fs::write(
            root.path().join("main.tex"),
            "\\input{chapters/a}\n\\usepackage{alpha}",
        )
        .unwrap();
        std::fs::write(root.path().join("chapters/a.tex"), "Chapter text").unwrap();
        let ws = crate::workspace::Workspaces::default()
            .open(root.path())
            .unwrap();
        let scan = latex_services::discover_literal_dependencies(
            root.path(),
            std::path::Path::new("main.tex"),
        )
        .unwrap();
        ensure_package_scan_current(&ws, "main.tex", ws.revision(), &scan).unwrap();
        std::fs::write(root.path().join("chapters/a.tex"), "Changed text").unwrap();
        assert_eq!(
            ensure_package_scan_current(&ws, "main.tex", ws.revision(), &scan)
                .unwrap_err()
                .code,
            "PACKAGE_ACTION_STALE"
        );
    }
    #[test]
    fn queued_build_changes_only_on_actual_start_and_keeps_live_log() {
        let mut builds = std::collections::HashMap::from([
            (
                "active".into(),
                serde_json::json!({"workspaceId":"one","buildId":"active","workspaceRevision":3,"state":"queued","log":""}),
            ),
            (
                "waiting".into(),
                serde_json::json!({"workspaceId":"one","buildId":"waiting","workspaceRevision":3,"state":"queued","log":""}),
            ),
        ]);
        assert_eq!(builds["waiting"]["state"], "queued");
        assert_eq!(
            record_build_started(&mut builds, "active", 3).unwrap()["state"],
            "running"
        );
        assert_eq!(
            record_build_log(&mut builds, "active", "Grüße 😀\n", None)
                .unwrap()
                .1,
            1
        );
        assert_eq!(builds["active"]["log"], "Grüße 😀\n");
        assert_eq!(builds["active"]["logSequence"], 1);
        assert_eq!(
            record_build_log(&mut builds, "active", "next", None)
                .unwrap()
                .1,
            2
        );
        assert_eq!(builds["active"]["logSequence"], 2);
        assert_eq!(builds["waiting"]["state"], "queued");
        builds.get_mut("active").unwrap()["state"] = serde_json::json!("succeeded");
        assert!(record_build_log(&mut builds, "active", "late output", None).is_none());
        assert_eq!(builds["active"]["log"], "Grüße 😀\nnext");
    }
    #[test]
    fn build_stage_events_share_the_log_cursor_and_are_emitted_on_change() {
        let mut builds = std::collections::HashMap::from([(
            "active".into(),
            serde_json::json!({"workspaceId":"one","buildId":"active","workspaceRevision":3,"state":"running","target":"pdf","log":"","logSequence":0}),
        )]);
        let mut tracker = super::LatexmkProgress::default();
        let marker = "Run number 2 of rule 'pdflatex'\n";
        let stage = tracker.observe_stdout(marker);
        let (progress, sequence) = record_build_log(&mut builds, "active", marker, stage).unwrap();
        let progress = progress.unwrap();
        assert_eq!(sequence, 1);
        assert_eq!(progress["logSequence"], sequence);
        assert_eq!(progress["workspaceId"], "one");
        assert_eq!(progress["buildId"], "active");
        assert_eq!(progress["workspaceRevision"], 3);
        assert_eq!(
            progress["stage"],
            serde_json::json!({"phase":"typesetting","pass":2})
        );
        assert!(progress.get("log").is_none());
        assert_eq!(builds["active"]["log"], marker);

        assert_eq!(
            record_build_log(&mut builds, "active", marker, stage),
            Some((None, 2))
        );
        assert_eq!(
            record_build_log(&mut builds, "active", "ordinary output\n", None),
            Some((None, 3))
        );
        assert_eq!(builds["active"]["stage"], progress["stage"]);

        let marker = "Run number 1 of rule 'bibtex main'\n";
        let (progress, sequence) = record_build_log(
            &mut builds,
            "active",
            marker,
            tracker.observe_stdout(marker),
        )
        .unwrap();
        let progress = progress.unwrap();
        assert_eq!(sequence, 4);
        assert_eq!(progress["logSequence"], sequence);
        assert_eq!(
            progress["stage"],
            serde_json::json!({"phase":"bibliography","pass":1})
        );
        assert_eq!(builds["active"]["stage"], progress["stage"]);
    }

    #[test]
    fn stored_build_log_caps_on_utf8_boundary() {
        let log = format!("{}😀", "a".repeat(MAX_STORED_BUILD_LOG_BYTES - 1));
        let (bounded, truncated) = bounded_build_log(&log);
        assert!(truncated);
        assert_eq!(bounded.len(), MAX_STORED_BUILD_LOG_BYTES - 1);
        assert!(log.is_char_boundary(bounded.len()));
        let mut builds = std::collections::HashMap::from([(
            "one".into(),
            serde_json::json!({"state":"running","log":""}),
        )]);
        record_build_log(&mut builds, "one", &log, None);
        assert_eq!(
            builds["one"]["log"].as_str().unwrap().len(),
            MAX_STORED_BUILD_LOG_BYTES - 1
        );
        assert_eq!(builds["one"]["logTruncated"], true);
    }
    #[test]
    fn artifact_response_maps_service_identity_to_public_build_identity() {
        let builds = std::collections::HashMap::from([
            (
                "host-a".into(),
                serde_json::json!({"workspaceId":"one","buildId":"host-a","artifactId":"service-a","state":"succeeded"}),
            ),
            (
                "host-b".into(),
                serde_json::json!({"workspaceId":"two","buildId":"host-b","artifactId":"service-b","state":"succeeded"}),
            ),
        ]);
        assert_eq!(
            host_build_id_for_artifact(&builds, "one", "service-a"),
            Some("host-a".into())
        );
        assert_eq!(
            host_build_id_for_artifact(&builds, "two", "service-a"),
            None
        );
    }
    #[test]
    fn own_project_config_events_do_not_stale_finished_build() {
        let path = std::path::PathBuf::from("workspace/.open-latex-ide/project.json");
        let same = crate::workspace::fingerprint(b"{\"schemaVersion\":1}");
        let different = crate::workspace::fingerprint(b"{\"schemaVersion\":1,\"changed\":true}");
        let mut own = std::collections::HashMap::from([(path.clone(), same.clone())]);
        assert!(watcher_is_own_write(&mut own, &path, Some(&same)));
        assert!(watcher_is_own_write(&mut own, &path, Some(&same)));
        assert!(!watcher_is_own_write(&mut own, &path, Some(&different)));
        assert!(!own.contains_key(&path));
    }
    #[cfg(windows)]
    #[test]
    fn watcher_directory_updates_keep_structural_events_and_file_edits() {
        use super::watcher_ignores_directory_update;
        use notify::{
            event::{CreateKind, ModifyKind, RemoveKind, RenameMode},
            EventKind,
        };

        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("chapter.tex");
        std::fs::write(&source, "source").unwrap();
        let modified = EventKind::Modify(ModifyKind::Any);
        assert!(watcher_ignores_directory_update(&modified, root.path()));
        assert!(!watcher_ignores_directory_update(&modified, &source));
        for event in [
            EventKind::Create(CreateKind::Any),
            EventKind::Remove(RemoveKind::Any),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
        ] {
            assert!(!watcher_ignores_directory_update(&event, root.path()));
        }
    }
    #[cfg(windows)]
    #[test]
    fn watcher_ignores_parent_notifications_during_atomic_document_save() {
        use super::watcher_ignores_directory_update;
        use notify::{
            event::{ModifyKind, RenameMode},
            EventKind, RecursiveMode, Watcher,
        };
        use std::{
            fs,
            sync::mpsc,
            time::{Duration, Instant},
        };

        let root = tempfile::tempdir().unwrap();
        let root_path = root.path().canonicalize().unwrap();
        let directory = root_path.join("chapters");
        fs::create_dir(&directory).unwrap();
        let source = directory.join("chapter.tex");
        fs::write(&source, "original").unwrap();
        let (sender, receiver) = mpsc::channel::<notify::Result<notify::Event>>();
        let mut watcher = notify::recommended_watcher(sender).unwrap();
        watcher.watch(&root_path, RecursiveMode::Recursive).unwrap();

        crate::workspace::atomic_write(&source, b"edited").unwrap();

        let mut parent_updated = false;
        let mut file_replaced = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !parent_updated || !file_replaced {
            let event = receiver
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("expected notifications for the parent directory and replaced file")
                .unwrap();
            for path in event.paths {
                if path == directory && event.kind == EventKind::Modify(ModifyKind::Any) {
                    assert!(watcher_ignores_directory_update(&event.kind, &path));
                    parent_updated = true;
                }
                if path == source
                    && event.kind == EventKind::Modify(ModifyKind::Name(RenameMode::To))
                {
                    assert!(!watcher_ignores_directory_update(&event.kind, &path));
                    file_replaced = true;
                }
            }
        }
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "explicit release gate: runs Tauri CLI to generate disposable updater keys"]
    fn updater_ephemeral_signature_accepts_original_and_rejects_tampering() {
        use base64::Engine;
        use minisign_verify::{PublicKey, Signature};
        use std::{fs, process::Command};
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap();
        let target = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&target).unwrap();
        let temp = tempfile::Builder::new()
            .prefix("updater-signing-")
            .tempdir_in(target)
            .unwrap();
        let key = temp.path().join("test.key");
        let payload = temp.path().join("update.bin");
        fs::write(&payload, b"isolated updater package bytes").unwrap();
        let generated = Command::new("cmd")
            .current_dir(root)
            .args([
                "/C", "pnpm", "exec", "tauri", "signer", "generate", "--ci", "-w",
            ])
            .arg(&key)
            .args(["-p", "isolated-test-password"])
            .output()
            .unwrap();
        assert!(
            generated.status.success(),
            "signer generate failed: {}",
            String::from_utf8_lossy(&generated.stderr)
        );
        let signed = Command::new("cmd")
            .current_dir(root)
            .args(["/C", "pnpm", "exec", "tauri", "signer", "sign", "-f"])
            .arg(&key)
            .args(["-p", "isolated-test-password", "--app-version", "0.1.1"])
            .arg(&payload)
            .output()
            .unwrap();
        assert!(
            signed.status.success(),
            "signer sign failed: {}",
            String::from_utf8_lossy(&signed.stderr)
        );
        let public_encoded = fs::read_to_string(key.with_extension("key.pub")).unwrap();
        let public_text = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(public_encoded.trim())
                .unwrap(),
        )
        .unwrap();
        let public = PublicKey::decode(&public_text).unwrap();
        let signature_encoded = fs::read_to_string(payload.with_extension("bin.sig")).unwrap();
        let signature_text = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(signature_encoded.trim())
                .unwrap(),
        )
        .unwrap();
        let signature = Signature::decode(&signature_text).unwrap();
        let original = fs::read(&payload).unwrap();
        public.verify(&original, &signature, true).unwrap();
        let mut tampered = original;
        tampered[0] ^= 1;
        assert!(public.verify(&tampered, &signature, true).is_err());
    }
    #[cfg(windows)]
    #[test]
    fn pty_accepts_input_resize_and_closes_child_tree() {
        use std::{
            io::{Read, Write},
            sync::mpsc,
            time::Duration,
        };
        let system = portable_pty::native_pty_system();
        let pair = system
            .openpty(portable_pty::PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut command = portable_pty::CommandBuilder::new("cmd.exe");
        command.arg("/Q");
        let mut child = pair.slave.spawn_command(command).unwrap();
        let process_id = child.process_id().unwrap();
        let job = super::WindowsJob::attach(process_id).unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 7];
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                if sender.send(buffer[..count].to_vec()).is_err() {
                    break;
                }
            }
        });
        pair.master
            .resize(portable_pty::PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        writer
            .write_all(b"\x1b[1;1Recho OLI_PTY_INPUT\r\nexit\r\n")
            .unwrap();
        writer.flush().unwrap();
        let mut bytes = Vec::new();
        while !bytes
            .windows(b"OLI_PTY_INPUT".len())
            .any(|part| part == b"OLI_PTY_INPUT")
        {
            match receiver.recv_timeout(Duration::from_secs(15)) {
                Ok(chunk) => bytes.extend(chunk),
                Err(error) => panic!(
                    "PTY output ended {error}: {:?}",
                    String::from_utf8_lossy(&bytes)
                ),
            }
        }
        let encoded_chunks: Vec<_> = bytes
            .chunks(3)
            .map(|chunk| base64::Engine::encode(&base64::engine::general_purpose::STANDARD, chunk))
            .collect();
        let reconstructed: Vec<u8> = encoded_chunks
            .iter()
            .flat_map(|chunk| {
                base64::Engine::decode(&base64::engine::general_purpose::STANDARD, chunk).unwrap()
            })
            .collect();
        assert_eq!(reconstructed, bytes);
        let _ = child.kill();
        drop(job);
        let _ = child.wait();
    }
    #[test]
    fn terminal_raw_chunks_preserve_split_utf8_sequences() {
        use base64::Engine;
        let bytes = "Grüße 😀".as_bytes();
        let chunks: Vec<Vec<u8>> = bytes
            .chunks(1)
            .map(|chunk| {
                let wire = base64::engine::general_purpose::STANDARD.encode(chunk);
                base64::engine::general_purpose::STANDARD
                    .decode(wire)
                    .unwrap()
            })
            .collect();
        let joined: Vec<u8> = chunks.into_iter().flatten().collect();
        assert_eq!(String::from_utf8(joined).unwrap(), "Grüße 😀");
    }
    #[test]
    #[ignore = "explicit local performance fixture; not a 16-GB reference-machine gate"]
    fn performance_fixture_root_scan() {
        let path = std::env::var_os("OPEN_LATEX_PERFORMANCE_ROOT")
            .expect("set OPEN_LATEX_PERFORMANCE_ROOT to the generated 5,000-file fixture");
        let ws = super::Workspaces::default()
            .open(&std::path::PathBuf::from(path))
            .unwrap();
        let started = std::time::Instant::now();
        let discovery = ws.main_documents(None);
        eprintln!(
            "root scan candidates={} elapsed_ms={}",
            discovery.candidates.len(),
            started.elapsed().as_millis()
        );
        assert_eq!(discovery.detected(), Some("main.tex"));
    }
    #[test]
    #[ignore = "explicit local 5,000-file fixture; not a 16-GB reference-machine gate"]
    fn performance_fixture_tree_pages() {
        let path = std::path::PathBuf::from(
            std::env::var_os("OPEN_LATEX_PERFORMANCE_ROOT")
                .expect("set OPEN_LATEX_PERFORMANCE_ROOT to the generated fixture"),
        );
        let ws = super::Workspaces::default().open(&path).unwrap();
        let started = std::time::Instant::now();
        let mut cursor = 0;
        let mut total = 0;
        loop {
            let page = ws.tree(Some("chapters"), cursor, 200).unwrap();
            total += page.entries.len();
            if let Some(next) = page.next_cursor {
                cursor = next
            } else {
                break;
            }
        }
        eprintln!(
            "tree pages entries={total} elapsed_ms={}",
            started.elapsed().as_millis()
        );
        assert_eq!(total, 5000);
    }
    #[test]
    fn launch_arguments_allow_only_one_existing_folder() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(
            super::parse_launch_path(&["app".into()], root.path()).unwrap(),
            None
        );
        assert_eq!(
            super::parse_launch_path(
                &["app".into(), "--open".into(), "project".into()],
                root.path()
            )
            .unwrap(),
            Some(folder.canonicalize().unwrap())
        );
        for args in [
            vec!["app", "--open"],
            vec!["app", "--open", "project", "extra"],
            vec!["app", "--bad", "project"],
        ] {
            assert!(super::parse_launch_path(
                &args.into_iter().map(str::to_owned).collect::<Vec<_>>(),
                root.path()
            )
            .is_err());
        }
        assert!(super::parse_launch_path(
            &["app".into(), "--open".into(), "missing".into()],
            root.path()
        )
        .is_err());
    }
    #[test]
    fn moving_main_and_included_folder_remaps_config_paths() {
        assert_eq!(
            remap_moved_path("main.tex", "main.tex", "paper.tex").as_deref(),
            Some("paper.tex")
        );
        assert_eq!(
            remap_moved_path("chapters/intro.tex", "chapters", "sections").as_deref(),
            Some("sections/intro.tex")
        );
        assert!(remap_moved_path("chapters-old/main.tex", "chapters", "sections").is_none());
    }
    #[test]
    fn synctex_artifact_guard_rejects_replaced_or_removed_pdf() {
        assert!(super::ensure_synctex_artifact(Some("pdf-1"), Some("pdf-1")).is_ok());
        assert_eq!(
            super::ensure_synctex_artifact(Some("pdf-1"), Some("pdf-2"))
                .unwrap_err()
                .code,
            "ARTIFACT_STALE"
        );
        assert_eq!(
            super::ensure_synctex_artifact(Some("pdf-1"), None)
                .unwrap_err()
                .code,
            "ARTIFACT_STALE"
        );
        assert!(super::ensure_synctex_artifact(None, Some("pdf-2")).is_ok());
    }

    #[test]
    fn synctex_inverse_request_accepts_legacy_and_artifact_bound_clicks() {
        let mut wire = serde_json::json!({"workspaceId":"workspace","page":3,"x":20.0,"y":40.0});
        let legacy: super::SyncInverseRequest = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(legacy.expected_artifact_id, None);

        wire["expectedArtifactId"] = serde_json::json!("pdf-3");
        let bound: super::SyncInverseRequest = serde_json::from_value(wire).unwrap();
        assert_eq!(bound.page, 3);
        assert_eq!(bound.expected_artifact_id.as_deref(), Some("pdf-3"));
    }

    #[test]
    fn outline_synctex_candidates_are_bounded_and_manual_shape_is_preserved() {
        let points: Vec<_> = (1..=80)
            .map(|page| latex_services::SyncPoint {
                file: "main.tex".into(),
                line: 1,
                column: 1,
                page,
                x: 20.0,
                y: 40.0,
            })
            .collect();
        let ordinary = super::synctex_forward_value(&points, false).unwrap();
        assert_eq!(ordinary, serde_json::json!({"page":1,"x":20.0,"y":40.0}));
        let outline = super::synctex_forward_value(&points, true).unwrap();
        let candidates = outline["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 64);
        assert_eq!(candidates[0]["page"], 1);
        assert!(super::synctex_forward_value(&[], true).is_none());
    }

    #[test]
    fn lsp_references_drop_outside_workspace_locations() {
        use super::{normalized_lsp_result, workspace::Workspaces};
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let inside_file = root.path().join("main.tex");
        let outside_file = outside.path().join("secret.tex");
        std::fs::write(&inside_file, "x").unwrap();
        std::fs::write(&outside_file, "y").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let range =
            serde_json::json!({"start":{"line":0,"character":0},"end":{"line":0,"character":1}});
        let result = serde_json::json!([
            {"uri":tauri::Url::from_file_path(&inside_file).unwrap().to_string(),"range":range},
            {"uri":tauri::Url::from_file_path(&outside_file).unwrap().to_string(),"range":range}
        ]);
        let normalized = normalized_lsp_result(&ws, "textDocument/references", &result);
        assert_eq!(normalized.as_array().unwrap().len(), 1);
        assert_eq!(normalized[0]["path"], "main.tex");
    }
    #[test]
    fn ltex_quick_fix_preserves_document_version_for_review() {
        use super::{normalized_lsp_result, workspace::Workspaces};
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("main.tex");
        std::fs::write(&file, "falscher Text").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let uri = tauri::Url::from_file_path(&file).unwrap().to_string();
        let action = serde_json::json!([{
            "title":"'Beispiel' verwenden",
            "kind":"quickfix.ltex.acceptSuggestions",
            "edit":{"documentChanges":[{"textDocument":{"uri":uri,"version":2},"edits":[{"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":8}},"newText":"Beispiel"}]}]}
        }]);
        let normalized = normalized_lsp_result(&ws, "textDocument/codeAction", &action);
        assert_eq!(normalized[0]["edits"][0]["path"], "main.tex");
        assert_eq!(normalized[0]["edits"][0]["expectedVersion"], 2);
        assert!(normalized.to_string().contains("Beispiel"));
        assert!(!normalized.to_string().contains(&uri));
    }
    #[test]
    fn reviewed_main_move_updates_project_config_in_same_transaction() {
        use super::{
            config,
            workspace::{fingerprint, ReviewedChange, Workspaces},
        };
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("main.tex"), "\\documentclass{article}").unwrap();
        let ws = Workspaces::default().open(dir.path()).unwrap();
        config::set_project(
            &ws,
            config::ProjectConfig {
                main_document: Some("main.tex".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let path = config::project_path(&ws).unwrap();
        let before = std::fs::read_to_string(path).unwrap();
        let mut project: config::ProjectConfig = serde_json::from_str(&before).unwrap();
        project.main_document = Some("paper.tex".into());
        let after = serde_json::to_string_pretty(&project).unwrap();
        ws.move_reviewed(
            "main.tex",
            "paper.tex",
            &[ReviewedChange {
                path: ".open-latex-ide/project.json".into(),
                expected_revision: fingerprint(before.as_bytes()),
                before,
                after,
            }],
        )
        .unwrap();
        assert!(dir.path().join("paper.tex").exists());
        assert!(!dir.path().join("main.tex").exists());
        assert_eq!(
            config::get_project(&ws).unwrap().main_document.as_deref(),
            Some("paper.tex")
        );
    }
    #[test]
    fn malformed_and_future_project_config_can_be_opened_then_repaired() {
        use super::{
            config, info,
            workspace::{fingerprint, ReviewedChange, Workspaces},
        };
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join(".open-latex-ide")).unwrap();
        std::fs::write(root.path().join("main.tex"), "\\documentclass{article}").unwrap();
        let path = root.path().join(".open-latex-ide/project.json");
        let ws = Workspaces::default().open(root.path()).unwrap();
        for invalid in [
            "{bad json",
            r#"{"schemaVersion":2,"futureField":{"keep":true}}"#,
        ] {
            std::fs::write(&path, invalid).unwrap();
            let opened = info(&ws, false, "main").unwrap();
            assert_eq!(
                opened.project_config_error.unwrap()["code"],
                "CONFIG_INVALID"
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
        }
        let before = std::fs::read_to_string(&path).unwrap();
        let after = r#"{"schemaVersion":1,"mainDocument":"main.tex","bibliographyFile":null,"documentLanguage":"auto","pdfProfile":{"kind":"latexmk","engine":"pdflatex"},"htmlProfile":{"kind":"make4ht"},"customProfiles":[],"outputDirectory":null,"futureField":{"keep":true}}"#;
        ws.apply_changes(&[ReviewedChange {
            path: ".open-latex-ide/project.json".into(),
            expected_revision: fingerprint(before.as_bytes()),
            before,
            after: after.into(),
        }])
        .unwrap();
        let repaired = config::get_project(&ws).unwrap();
        assert_eq!(repaired.extra["futureField"]["keep"], true);
        assert!(info(&ws, false, "main")
            .unwrap()
            .project_config_error
            .is_none());
    }
    #[test]
    fn search_positions_are_source_utf16_columns() {
        assert_eq!(
            search_columns_bounded("😀 Übung Äpfel", "äpfel", false, 20, None),
            vec![10]
        );
        assert_eq!(
            search_columns_bounded("İstanbul", "i", false, 20, None),
            vec![1]
        );
        assert_eq!(
            search_columns_bounded("😀a a", "a", true, 20, None),
            vec![3, 5]
        );
    }
    #[test]
    fn search_long_line_stops_at_limit_and_respects_cancel() {
        let line = "a".repeat(4 * 1024 * 1024);
        assert_eq!(
            search_columns_bounded(&line, "a", true, 3, None),
            vec![1, 2, 3]
        );
        let cancelled = std::sync::atomic::AtomicBool::new(true);
        assert!(search_columns_bounded(&line, "a", true, 3, Some(&cancelled)).is_empty());
    }
    #[test]
    fn move_preview_only_replaces_references_and_resolves_relative_paths() {
        use super::workspace::Workspaces;

        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let source = "section is prose\n\\input{section}\n% \\input{section}\n\\bibliography{other, section}\n";
        let after = preview_reference_edits(
            &ws,
            source,
            "chapters/main.tex",
            "chapters/section.tex",
            "chapters/new.tex",
        )
        .unwrap();
        assert_eq!(
            after,
            "section is prose\n\\input{new}\n% \\input{section}\n\\bibliography{other, new}\n"
        );
        assert_eq!(
            preview_reference_edits(
                &ws,
                "\\input{chapters/section}",
                "main.tex",
                "chapters/section.tex",
                "chapters/new.tex"
            )
            .unwrap(),
            "\\input{chapters/new}"
        );
    }

    #[test]
    fn move_preview_resolves_references_from_the_new_source_directory() {
        use super::{
            workspace::{fingerprint, Workspaces},
            ReviewedChange,
        };
        use std::fs;

        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        fs::create_dir_all(root.path().join("chapters/parts")).unwrap();
        fs::create_dir_all(root.path().join("archive/paper")).unwrap();
        fs::write(root.path().join("shared.tex"), "shared").unwrap();
        fs::write(root.path().join("chapters/notes.tex"), "notes").unwrap();
        fs::write(root.path().join("chapters/parts/section.tex"), "section").unwrap();
        let path = "chapters/parts/main.tex";
        let before = "\\input{section}\n\\input{../../shared}\n\\input{../notes}\n\\input{unknown}";
        fs::write(root.path().join(path), before).unwrap();
        let after =
            preview_reference_edits(&ws, before, path, "chapters/parts", "archive/paper/parts")
                .unwrap();
        assert_eq!(
            after,
            "\\input{section}\n\\input{../../../shared}\n\\input{../../../chapters/notes}\n\\input{unknown}"
        );
        ws.move_reviewed(
            "chapters/parts",
            "archive/paper/parts",
            &[ReviewedChange {
                path: path.into(),
                expected_revision: fingerprint(before.as_bytes()),
                before: before.into(),
                after: after.clone(),
            }],
        )
        .unwrap();
        assert_eq!(
            ws.read("archive/paper/parts/main.tex").unwrap().content,
            after
        );
        assert!(!root.path().join(path).exists());

        fs::write(root.path().join("chapters/shared.tex"), "chapter").unwrap();
        assert_eq!(
            preview_reference_edits(
                &ws,
                "\\input{./shared}\n\\input{notes}",
                "chapters/main.tex",
                "chapters/main.tex",
                "archive/paper/main.tex",
            )
            .unwrap(),
            "\\input{./shared}\n\\input{notes}"
        );
    }
    #[cfg(windows)]
    #[test]
    fn watcher_ignores_eight_dot_three_build_paths_but_keeps_source_and_config() {
        use super::{config, ignore_watched_path, workspace::Workspaces};
        use std::{
            ffi::OsString,
            fs,
            os::windows::ffi::{OsStrExt, OsStringExt},
            path::{Path, PathBuf},
        };
        fn short(path: &Path) -> PathBuf {
            let input: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            let mut output = vec![0u16; 32768];
            let length = unsafe {
                windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(
                    input.as_ptr(),
                    output.as_mut_ptr(),
                    output.len() as u32,
                )
            };
            assert!(
                length > 0 && (length as usize) < output.len(),
                "short path unavailable: {}",
                path.display()
            );
            PathBuf::from(OsString::from_wide(&output[..length as usize]))
        }
        let root = tempfile::tempdir().unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let project = config::ProjectConfig {
            output_directory: Some("custom-output".into()),
            ..Default::default()
        };
        config::set_project(&ws, project).unwrap();
        fs::write(root.path().join("main.tex"), "\\documentclass{article}").unwrap();
        let build = root
            .path()
            .join(".open-latex-ide/build/pdf/build-1234567890");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("main.aux"), "").unwrap();
        let custom = root.path().join("custom-output");
        fs::create_dir(&custom).unwrap();
        fs::write(custom.join("main.pdf"), "").unwrap();
        let short_build = short(&build.join("main.aux"));
        assert!(
            short_build.to_string_lossy().contains('~'),
            "volume did not provide observed 8.3 alias"
        );
        assert!(ignore_watched_path(&ws, &short_build));
        assert!(ignore_watched_path(&ws, &short(&build).join("removed.fls")));
        assert!(ignore_watched_path(&ws, &short(&custom.join("main.pdf"))));
        assert!(!ignore_watched_path(
            &ws,
            &short(&root.path().join("main.tex"))
        ));
        assert!(!ignore_watched_path(
            &ws,
            &short(&root.path().join(".open-latex-ide/project.json"))
        ));
    }
    #[test]
    fn shared_wire_fixture_matches_native_serialization() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../docs/wire-fixtures/native-contract.json"
        ))
        .unwrap();
        let settings: super::config::UserSettings =
            serde_json::from_value(fixture["userSettings"].clone()).unwrap();
        settings.validate().unwrap();
        assert_eq!(
            serde_json::to_value(super::config::UserSettings::default()).unwrap(),
            fixture["userSettings"]
        );
        let project: super::config::ProjectConfig =
            serde_json::from_value(fixture["workspace"]["projectConfig"].clone()).unwrap();
        assert_eq!(project.main_document.as_deref(), Some("main.tex"));
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("main.tex"),
            "% !TeX program = lualatex\n\\documentclass{article}\n",
        )
        .unwrap();
        let ws = super::workspace::Workspaces::default()
            .open(root.path())
            .unwrap();
        assert_eq!(
            super::project_config_payload(
                &ws,
                fixture["workspace"]["workspaceRevision"].as_u64().unwrap(),
                project
            ),
            fixture["projectConfigResponse"]
        );
        let diagnostic = latex_services::Diagnostic {
            source: "latexmk".into(),
            file: Some("main.tex".into()),
            line: Some(5),
            severity: "error".into(),
            message: "Undefined control sequence".into(),
        };
        assert_eq!(
            super::wire_diagnostic(&diagnostic, &root.path().canonicalize().unwrap()),
            fixture["buildFinished"]["diagnostics"][0]
        );
        assert!(fixture["lspResponse"]["result"]["path"].is_string());
        assert_eq!(fixture["artifact"]["dataBase64"], "");
    }

    #[test]
    fn external_build_diagnostics_keep_their_line_without_an_editor_range() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let installation = tempfile::tempdir().unwrap();
        let file = installation.path().join("fontspec.sty");
        std::fs::write(&file, "").unwrap();
        let path = file.to_string_lossy().into_owned();
        let diagnostic = latex_services::Diagnostic {
            source: "latexmk".into(),
            file: Some(path.clone()),
            line: Some(100),
            severity: "error".into(),
            message: "Use LuaLaTeX or XeLaTeX".into(),
        };
        let wire = super::wire_diagnostic(&diagnostic, &root);
        assert!(wire["uri"].is_null());
        assert!(wire["range"].is_null());
        assert_eq!(
            wire["externalLocation"],
            serde_json::json!({"path": path, "line": 100})
        );
    }

    #[test]
    fn detected_main_document_updates_workspace_and_config_snapshots_without_writing() {
        use super::{config, info, project_config_payload, workspace::Workspaces};
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("sections")).unwrap();
        std::fs::write(
            root.path().join("paper.tex"),
            "% !TeX program = lualatex\n\\documentclass{article}\n",
        )
        .unwrap();
        std::fs::write(root.path().join("sections/intro.tex"), "\\section{Intro}").unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let opened = serde_json::to_value(info(&ws, false, "main").unwrap()).unwrap();
        let snapshot =
            project_config_payload(&ws, ws.revision(), config::get_project(&ws).unwrap());
        for payload in [&opened, &snapshot] {
            assert!(payload["projectConfig"]["mainDocument"].is_null());
            assert_eq!(payload["detectedMainDocument"], "paper.tex");
            assert_eq!(
                payload["mainDocumentResolution"],
                serde_json::json!({
                    "path": "paper.tex", "source": "detected"
                })
            );
            assert_eq!(payload["pdfEngineResolution"]["engine"], "lualatex");
            assert_eq!(
                payload["mainDocumentChoices"],
                serde_json::json!(["paper.tex", "sections/intro.tex"])
            );
        }
        assert!(!root.path().join(".open-latex-ide").exists());

        std::fs::write(root.path().join("second.tex"), "\\documentclass{report}").unwrap();
        let revision = ws.external_changed();
        let snapshot = project_config_payload(&ws, revision, config::get_project(&ws).unwrap());
        assert!(snapshot["mainDocumentResolution"].is_null());
        assert_eq!(
            snapshot["candidates"],
            serde_json::json!(["paper.tex", "second.tex"])
        );

        let project = config::set_project(
            &ws,
            config::ProjectConfig {
                main_document: Some("sections/intro.tex".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let snapshot = project_config_payload(&ws, ws.external_changed(), project);
        assert_eq!(
            snapshot["mainDocumentResolution"],
            serde_json::json!({
                "path": "sections/intro.tex", "source": "project"
            })
        );

        std::fs::remove_file(root.path().join("sections/intro.tex")).unwrap();
        let snapshot = project_config_payload(
            &ws,
            ws.external_changed(),
            config::get_project(&ws).unwrap(),
        );
        assert!(snapshot["mainDocumentResolution"].is_null());
        assert_eq!(
            snapshot["projectConfig"]["mainDocument"],
            "sections/intro.tex"
        );
    }

    #[test]
    fn automatic_pdf_engine_requires_the_configured_request_and_main_document() {
        use super::{config, resolve_pdf_build_engine, workspace::Workspaces, BuildWireRequest};
        use latex_services::PdfEngine;

        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("main.tex"), "% !TeX program = lualatex\n").unwrap();
        std::fs::write(
            root.path().join("chapter.tex"),
            "% !TeX program = xelatex\n",
        )
        .unwrap();
        let ws = Workspaces::default().open(root.path()).unwrap();
        let project = config::ProjectConfig {
            main_document: Some("main.tex".into()),
            ..Default::default()
        };
        let mut wire = BuildWireRequest {
            workspace_id: ws.id.clone(),
            main_document: "main.tex".into(),
            target: "pdf".into(),
            profile_id: "latexmk:pdflatex".into(),
            reason: "manual".into(),
            workspace_revision: ws.revision(),
        };
        assert_eq!(
            resolve_pdf_build_engine(&ws, &project, &wire).unwrap(),
            config::PdfEngineResolution {
                engine: PdfEngine::Lualatex,
                source: config::PdfEngineSource::Directive
            }
        );
        wire.profile_id = "latexmk:lualatex".into();
        assert_eq!(
            resolve_pdf_build_engine(&ws, &project, &wire)
                .unwrap_err()
                .code,
            "STALE_BUILD"
        );
        wire.profile_id = "latexmk:pdflatex".into();
        wire.main_document = "chapter.tex".into();
        assert_eq!(
            resolve_pdf_build_engine(&ws, &project, &wire)
                .unwrap_err()
                .code,
            "STALE_BUILD"
        );
    }

    #[test]
    fn new_project_validates_name_before_writing_and_never_replaces_an_existing_folder() {
        let parent = tempfile::tempdir().unwrap();
        for name in ["CON", "nul.tex", "COM1", "trailing.", "bad:name", "a/b"] {
            assert_eq!(
                super::create_project_files(parent.path(), name, "article")
                    .unwrap_err()
                    .code,
                "INVALID_NAME"
            );
        }
        assert_eq!(std::fs::read_dir(parent.path()).unwrap().count(), 0);
        assert_eq!(
            super::create_project_files(parent.path(), "valid", "unknown")
                .unwrap_err()
                .code,
            "INVALID_TEMPLATE"
        );
        assert_eq!(std::fs::read_dir(parent.path()).unwrap().count(), 0);
        let (root, main) = super::create_project_files(parent.path(), "valid", "article").unwrap();
        assert!(main);
        let source = std::fs::read_to_string(root.join("main.tex")).unwrap();
        assert!(source.contains("\\documentclass{article}"));
        assert!(super::create_project_files(parent.path(), "valid", "report").is_err());
        assert_eq!(
            std::fs::read_to_string(root.join("main.tex")).unwrap(),
            source
        );
    }

    #[test]
    fn selected_parent_survives_failed_creation_and_is_consumed_after_success() {
        let parent = tempfile::tempdir().unwrap();
        let state = super::AppState::default();
        let selected = parent.path().canonicalize().unwrap();
        state
            .selected_roots
            .lock()
            .unwrap()
            .insert(selected.clone());
        std::fs::create_dir(selected.join("taken")).unwrap();
        assert!(
            super::create_authorized_project_files(&state, &selected, "taken", "article").is_err()
        );
        assert!(state.selected_roots.lock().unwrap().contains(&selected));
        super::create_authorized_project_files(&state, &selected, "corrected", "article").unwrap();
        assert!(!state.selected_roots.lock().unwrap().contains(&selected));
        assert_eq!(
            super::create_authorized_project_files(&state, &selected, "second", "article")
                .unwrap_err()
                .code,
            "PATH_NOT_SELECTED"
        );
        assert!(!selected.join("second").exists());
    }
}
