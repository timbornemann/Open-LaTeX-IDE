use crate::{Distribution, DistributionKind, PackageMode, ServiceError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc, Condvar, Mutex,
    },
    thread,
    time::Duration,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum BuildTarget {
    Pdf,
    Html,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PdfEngine {
    Pdflatex,
    Xelatex,
    Lualatex,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BuildProfile {
    Latexmk {
        engine: PdfEngine,
        shell_escape: bool,
        use_project_rc: bool,
    },
    Make4ht {
        use_project_mk4: bool,
    },
    Custom {
        executable: PathBuf,
        args: Vec<String>,
        working_directory: PathBuf,
        environment: HashMap<String, String>,
        output_path: PathBuf,
    },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildRequest {
    pub workspace: PathBuf,
    pub main_document: PathBuf,
    pub target: BuildTarget,
    pub profile: BuildProfile,
    pub revision: u64,
    pub package_mode: PackageMode,
    pub trusted_fingerprint: Option<String>,
    pub output_directory: Option<PathBuf>,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BuildState {
    Succeeded,
    Failed,
    Canceled,
    Superseded,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Artifact {
    pub id: String,
    pub target: BuildTarget,
    pub revision: u64,
    pub path: PathBuf,
    #[serde(default)]
    pub restored_from_disk: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Diagnostic {
    pub source: String,
    pub file: Option<String>,
    pub line: Option<u32>,
    pub severity: String,
    pub message: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildResult {
    pub build_id: String,
    pub revision: u64,
    pub state: BuildState,
    pub artifact: Option<Artifact>,
    pub diagnostics: Vec<Diagnostic>,
    pub log: String,
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
}

impl BuildResult {
    fn interrupted(build_id: String, revision: u64, state: BuildState) -> Self {
        Self {
            build_id,
            revision,
            state,
            artifact: None,
            diagnostics: vec![],
            log: String::new(),
            error: None,
            error_code: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildLogChunk {
    pub build_id: String,
    pub revision: u64,
    pub target: BuildTarget,
    pub stream: String,
    pub text: String,
    pub truncated: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildStarted {
    pub build_id: String,
    pub revision: u64,
    pub target: BuildTarget,
}

#[derive(Default)]
struct Schedule {
    active: Option<u64>,
    queue: Vec<(u64, BuildTarget, u64, u64)>,
    latest_request: HashMap<(BuildTarget, u64), u64>,
    latest_revision: u64,
    cancel_epoch: u64,
}

impl Schedule {
    fn interruption(
        &self,
        id: u64,
        target: BuildTarget,
        revision: u64,
        epoch: u64,
    ) -> Option<BuildState> {
        if epoch != self.cancel_epoch {
            Some(BuildState::Canceled)
        } else if revision < self.latest_revision
            || self.latest_request.get(&(target, revision)) != Some(&id)
        {
            Some(BuildState::Superseded)
        } else {
            None
        }
    }
}

#[derive(Default)]
struct WorkspaceSlot {
    schedule: Mutex<Schedule>,
    wake: Condvar,
}
#[derive(Default)]
pub struct BuildCoordinator {
    slots: Mutex<HashMap<PathBuf, Arc<WorkspaceSlot>>>,
    last_good: Mutex<HashMap<(PathBuf, BuildTarget), Artifact>>,
    next_id: AtomicU64,
}
impl BuildCoordinator {
    pub fn new() -> Self {
        Self::default()
    }
    fn slot(&self, workspace: &Path) -> Arc<WorkspaceSlot> {
        self.slots
            .lock()
            .unwrap()
            .entry(workspace.to_path_buf())
            .or_insert_with(|| Arc::new(WorkspaceSlot::default()))
            .clone()
    }
    pub fn cancel(&self, workspace: &Path) {
        if let Ok(path) = workspace.canonicalize() {
            let slot = self.slot(&path);
            slot.schedule.lock().unwrap().cancel_epoch += 1;
            slot.wake.notify_all();
        }
    }
    pub fn invalidate(&self, workspace: &Path, new_revision: u64) {
        if let Ok(path) = workspace.canonicalize() {
            let slot = self.slot(&path);
            let mut schedule = slot.schedule.lock().unwrap();
            schedule.latest_revision = schedule.latest_revision.max(new_revision);
            slot.wake.notify_all();
        }
    }
    pub fn retire_workspace(&self, workspace: &Path, next_revision: u64) {
        if let Ok(path) = workspace.canonicalize() {
            let slot = self.slot(&path);
            let mut schedule = slot.schedule.lock().unwrap();
            // A task already dispatched by the host may enter the queue after cancellation.
            schedule.latest_revision = schedule.latest_revision.max(next_revision);
            schedule.cancel_epoch += 1;
            slot.wake.notify_all();
        }
    }
    pub fn last_good(&self, workspace: &Path, target: BuildTarget) -> Option<Artifact> {
        let path = workspace.canonicalize().ok()?;
        self.last_good.lock().unwrap().get(&(path, target)).cloned()
    }

    pub fn register_restored_artifact(
        &self,
        workspace: &Path,
        artifact: Artifact,
    ) -> Option<Artifact> {
        let path = workspace.canonicalize().ok()?;
        Some(
            self.last_good
                .lock()
                .unwrap()
                .entry((path, artifact.target))
                .or_insert(artifact)
                .clone(),
        )
    }

    pub fn build(
        &self,
        request: BuildRequest,
        distribution: &Distribution,
    ) -> Result<BuildResult, ServiceError> {
        self.build_with_progress(request, distribution, |_| {})
    }
    pub fn build_with_progress<F: FnMut(BuildLogChunk)>(
        &self,
        request: BuildRequest,
        distribution: &Distribution,
        progress: F,
    ) -> Result<BuildResult, ServiceError> {
        self.build_with_progress_and_start(request, distribution, |_| {}, progress)
    }
    pub fn build_with_progress_and_start<S: FnOnce(BuildStarted), F: FnMut(BuildLogChunk)>(
        &self,
        request: BuildRequest,
        distribution: &Distribution,
        on_started: S,
        mut progress: F,
    ) -> Result<BuildResult, ServiceError> {
        let workspace = request.workspace.canonicalize()?;
        if !workspace.is_dir() {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                "Workspace is not a directory",
            ));
        }
        let main = contained_existing(&workspace, &request.main_document)?;
        let slot = self.slot(&workspace);
        let numeric_id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let id = format!("build-{}-{stamp}-{numeric_id}", std::process::id());
        let epoch = {
            let mut schedule = slot.schedule.lock().unwrap();
            schedule.latest_revision = schedule.latest_revision.max(request.revision);
            let epoch = schedule.cancel_epoch;
            schedule
                .queue
                .push((numeric_id, request.target, request.revision, epoch));
            schedule
                .latest_request
                .insert((request.target, request.revision), numeric_id);
            slot.wake.notify_all();
            loop {
                if let Some(state) =
                    schedule.interruption(numeric_id, request.target, request.revision, epoch)
                {
                    schedule
                        .queue
                        .retain(|(queued, _, _, _)| *queued != numeric_id);
                    let key = (request.target, request.revision);
                    if schedule.latest_request.get(&key) == Some(&numeric_id) {
                        schedule.latest_request.remove(&key);
                    }
                    return Ok(BuildResult::interrupted(id, request.revision, state));
                }
                let next = schedule
                    .queue
                    .iter()
                    .filter(|(_, _, rev, _)| *rev == schedule.latest_revision)
                    .min_by_key(|(queued, target, _, _)| {
                        (if *target == BuildTarget::Pdf { 0 } else { 1 }, *queued)
                    })
                    .map(|item| item.0);
                if schedule.active.is_none() && next == Some(numeric_id) {
                    schedule.active = Some(numeric_id);
                    schedule
                        .queue
                        .retain(|(queued, _, _, _)| *queued != numeric_id);
                    break epoch;
                }
                schedule = slot.wake.wait(schedule).unwrap();
            }
        };
        struct ActiveGuard {
            slot: Arc<WorkspaceSlot>,
            id: u64,
            target: BuildTarget,
            revision: u64,
        }
        impl Drop for ActiveGuard {
            fn drop(&mut self) {
                let mut s = self.slot.schedule.lock().unwrap();
                s.active = None;
                let key = (self.target, self.revision);
                if s.latest_request.get(&key) == Some(&self.id) {
                    s.latest_request.remove(&key);
                }
                self.slot.wake.notify_all();
            }
        }
        let _guard = ActiveGuard {
            slot: slot.clone(),
            id: numeric_id,
            target: request.target,
            revision: request.revision,
        };
        let expected = trust_fingerprint(&request)?;
        if let Some(fingerprint) = expected {
            if request.trusted_fingerprint.as_ref() != Some(&fingerprint) {
                return Err(ServiceError::new("PROJECT_UNTRUSTED", fingerprint));
            }
        }
        ensure_nested_miktex_installer_policy(&request, distribution)?;
        let root = match &request.output_directory {
            Some(path) => contained_directory(&workspace, path)?,
            None => contained_directory(&workspace, Path::new(".open-latex-ide/build"))?,
        };
        let relative_root = root
            .strip_prefix(&workspace)
            .map_err(|_| ServiceError::new("PATH_OUTSIDE_WORKSPACE", root.display().to_string()))?;
        let target_dir = contained_directory(
            &workspace,
            &relative_root
                .join(match request.target {
                    BuildTarget::Pdf => "pdf",
                    BuildTarget::Html => "html",
                })
                .join(&id),
        )?;
        let stem = main
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| ServiceError::new("BUILD_FAILED", "Invalid document name"))?;
        let mut command = match &request.profile {
            BuildProfile::Latexmk {
                engine,
                shell_escape,
                use_project_rc,
            } => {
                if request.target != BuildTarget::Pdf {
                    return Err(ServiceError::new(
                        "BUILD_FAILED",
                        "PDF profile used for HTML",
                    ));
                }
                let mut c = Command::new(distribution.program("latexmk")?);
                c.arg("-norc");
                if *use_project_rc {
                    c.arg("-r")
                        .arg(short_windows_path(&workspace.join(".latexmkrc")));
                }
                c.args([
                    "-pdf",
                    "-interaction=nonstopmode",
                    "-file-line-error",
                    "-synctex=1",
                    "-halt-on-error",
                ]);
                match engine {
                    PdfEngine::Pdflatex => {}
                    PdfEngine::Xelatex => {
                        c.arg("-xelatex");
                    }
                    PdfEngine::Lualatex => {
                        c.arg("-lualatex");
                    }
                }
                let (option, binary) = match engine {
                    PdfEngine::Pdflatex => ("-pdflatex", "pdflatex"),
                    PdfEngine::Xelatex => ("-xelatex", "xelatex"),
                    PdfEngine::Lualatex => ("-lualatex", "lualatex"),
                };
                let installer = if distribution.kind == DistributionKind::Miktex {
                    if request.package_mode == PackageMode::Automatic {
                        " --enable-installer"
                    } else {
                        " --disable-installer"
                    }
                } else {
                    ""
                };
                let escape = if *shell_escape {
                    "-shell-escape"
                } else {
                    "-no-shell-escape"
                };
                c.arg(latexmk_engine_command(
                    distribution.program(binary)?,
                    option,
                    installer,
                    escape,
                )?);
                c.arg(format!(
                    "-outdir={}",
                    short_windows_path(&target_dir).display()
                ))
                .arg(main.file_name().unwrap());
                c
            }
            BuildProfile::Make4ht { use_project_mk4 } => {
                if request.target != BuildTarget::Html {
                    return Err(ServiceError::new(
                        "BUILD_FAILED",
                        "HTML profile used for PDF",
                    ));
                }
                let mk4 = if *use_project_mk4 {
                    main.with_extension("mk4")
                } else {
                    let safe = target_dir.join("empty.mk4");
                    fs::write(
                        &safe,
                        "-- Intentionally empty build file; project scripts require trust.\n",
                    )?;
                    safe
                };
                let mut c = Command::new(distribution.program("make4ht")?);
                let short_main = make4ht_compatible_path(&main)?;
                let short_mk4 = make4ht_compatible_path(&mk4)?;
                let short_target = make4ht_compatible_path(&target_dir)?;
                let _ = make4ht_compatible_path(main.parent().unwrap())?;
                c.arg("-e")
                    .arg(short_mk4)
                    .arg("-B")
                    .arg(&short_target)
                    .arg(short_main.file_name().unwrap());
                let latex_options = if distribution.kind == DistributionKind::Miktex {
                    if request.package_mode == PackageMode::Automatic {
                        "-no-shell-escape --enable-installer"
                    } else {
                        "-no-shell-escape --disable-installer"
                    }
                } else {
                    "-no-shell-escape"
                };
                c.args(["", "", "", latex_options]);
                c
            }
            BuildProfile::Custom {
                executable,
                args,
                working_directory,
                environment,
                ..
            } => {
                let mut c = Command::new(executable);
                c.args(args)
                    .current_dir(contained_directory(&workspace, working_directory)?);
                c.envs(environment);
                c
            }
        };
        if !matches!(&request.profile, BuildProfile::Custom { .. }) {
            command.current_dir(short_windows_path(main.parent().unwrap()));
        }
        configure_process_environment(
            &mut command,
            distribution,
            &workspace,
            matches!(&request.profile, BuildProfile::Custom { .. }),
            matches!(&request.profile, BuildProfile::Latexmk { .. })
                && distribution.kind == DistributionKind::Miktex,
            std::env::var_os("PATH").as_deref(),
        )?;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = {
            let schedule = slot.schedule.lock().unwrap();
            if let Some(state) =
                schedule.interruption(numeric_id, request.target, request.revision, epoch)
            {
                return Ok(BuildResult::interrupted(id, request.revision, state));
            }
            command
                .spawn()
                .map_err(|e| ServiceError::new("TOOL_MISSING", e.to_string()))?
        };
        on_started(BuildStarted {
            build_id: id.clone(),
            revision: request.revision,
            target: request.target,
        });
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let (log_tx, log_rx) = mpsc::sync_channel::<(String, String, bool)>(64);
        let out_tx = log_tx.clone();
        let err_tx = log_tx.clone();
        drop(log_tx);
        let out_reader = thread::spawn(move || read_bounded(&mut stdout, "stdout", out_tx));
        let err_reader = thread::spawn(move || read_bounded(&mut stderr, "stderr", err_tx));
        let mut emit = |stream: String, text: String, truncated: bool| {
            progress(BuildLogChunk {
                build_id: id.clone(),
                revision: request.revision,
                target: request.target,
                stream,
                text,
                truncated,
            })
        };
        let (state, status) = loop {
            for (stream, text, truncated) in log_rx.try_iter().take(64) {
                emit(stream, text, truncated);
            }
            let schedule = slot.schedule.lock().unwrap();
            if epoch != schedule.cancel_epoch || request.revision < schedule.latest_revision {
                let stale = request.revision < schedule.latest_revision;
                drop(schedule);
                terminate_tree(&mut child);
                break (
                    if stale {
                        BuildState::Superseded
                    } else {
                        BuildState::Canceled
                    },
                    None,
                );
            }
            drop(schedule);
            if let Some(status) = child.try_wait()? {
                break (
                    if status.success() {
                        BuildState::Succeeded
                    } else {
                        BuildState::Failed
                    },
                    Some(status),
                );
            }
            thread::sleep(Duration::from_millis(30));
        };
        let _ = child.wait();
        for (stream, text, truncated) in log_rx {
            emit(stream, text, truncated);
        }
        let log = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out_reader.join().unwrap_or_default()),
            String::from_utf8_lossy(&err_reader.join().unwrap_or_default())
        );
        let mut diagnostics = parse_diagnostics(
            &log,
            if request.target == BuildTarget::Pdf {
                "latexmk"
            } else {
                "make4ht"
            },
        );
        if let Some(directory) = command.get_current_dir() {
            for file in diagnostics
                .iter_mut()
                .filter_map(|diagnostic| diagnostic.file.as_mut())
            {
                let path = Path::new(file);
                if path.is_relative() {
                    *file = directory.join(path).to_string_lossy().into_owned();
                }
            }
        }
        let missing_helper = if request.target == BuildTarget::Html {
            missing_selected_html_helper(&log, distribution)
        } else {
            None
        };
        if let Some(helper) = missing_helper {
            diagnostics.push(Diagnostic {
                source: "make4ht".into(),
                file: Some(request.main_document.display().to_string()),
                line: None,
                severity: "error".into(),
                message: format!(
                    "The selected TeX distribution is missing {helper}; install it in that distribution to render HTML images and math"
                ),
            });
        }
        let artifact_path = match &request.profile {
            BuildProfile::Custom { output_path, .. } => {
                contained_existing(&workspace, output_path).ok()
            }
            _ => {
                let extension = if request.target == BuildTarget::Pdf {
                    "pdf"
                } else {
                    "html"
                };
                Some(target_dir.join(format!("{stem}.{extension}")))
            }
        };
        let mut artifact_error = None;
        let artifact = if state == BuildState::Succeeded && missing_helper.is_none() {
            artifact_path
                .filter(|p| valid_artifact(p, request.target))
                .and_then(|path| {
                    let snapshot = if path.starts_with(&target_dir) {
                        path.clone()
                    } else {
                        let filename = path.file_name()?;
                        let snapshot = target_dir.join(filename);
                        fs::copy(&path, &snapshot).ok()?;
                        if request.target == BuildTarget::Pdf {
                            if !valid_artifact(&snapshot, BuildTarget::Pdf) {
                                return None;
                            }
                            let sidecar = path.with_extension("synctex.gz");
                            if sidecar.is_file() {
                                let _ = fs::copy(&sidecar, target_dir.join(sidecar.file_name()?));
                            }
                        }
                        snapshot
                    };
                    if request.target == BuildTarget::Html {
                        if let Err(error) = snapshot_html_assets(&path, &target_dir) {
                            artifact_error = Some(error);
                            return None;
                        }
                    }
                    Some(Artifact {
                        id: id.clone(),
                        target: request.target,
                        revision: request.revision,
                        path: snapshot,
                        restored_from_disk: false,
                    })
                })
        } else {
            None
        };
        if let Some(error) = &artifact_error {
            diagnostics.push(Diagnostic {
                source: "make4ht".into(),
                file: Some(request.main_document.display().to_string()),
                line: None,
                severity: "error".into(),
                message: error.detail.clone(),
            });
        }
        let schedule = slot.schedule.lock().unwrap();
        let changed = schedule.interruption(numeric_id, request.target, request.revision, epoch);
        let state = changed.unwrap_or(if state == BuildState::Succeeded && artifact.is_none() {
            BuildState::Failed
        } else {
            state
        });
        let artifact = if state == BuildState::Succeeded {
            artifact
        } else {
            None
        };
        if state == BuildState::Succeeded {
            if let Some(ref artifact) = artifact {
                self.last_good
                    .lock()
                    .unwrap()
                    .insert((workspace, request.target), artifact.clone());
            }
        }
        drop(schedule);
        let error_code = build_failure_code(state, &distribution.kind, &request.profile, &log);
        Ok(BuildResult {
            build_id: id,
            revision: request.revision,
            state,
            artifact,
            diagnostics,
            log,
            error: if state == BuildState::Failed {
                Some(artifact_error.as_ref().map_or_else(
                    || {
                        format!(
                            "Build exited {:?} or produced no valid artifact",
                            status.and_then(|s| s.code())
                        )
                    },
                    |error| error.detail.clone(),
                ))
            } else {
                None
            },
            error_code,
        })
    }
}

fn build_failure_code(
    state: BuildState,
    distribution: &DistributionKind,
    profile: &BuildProfile,
    log: &str,
) -> Option<String> {
    (state == BuildState::Failed
        && *distribution == DistributionKind::Miktex
        && matches!(profile, BuildProfile::Latexmk { .. })
        && missing_miktex_script_perl(log, "latexmk"))
    .then(|| "MIKTEX_PERL_MISSING".into())
}

pub(crate) fn missing_miktex_script_perl(log: &str, script: &str) -> bool {
    log.lines().any(|line| {
        let lower = line.trim().to_ascii_lowercase();
        let Some(message) = lower.strip_prefix("miktex ") else {
            return false;
        };
        if !(message.contains("could not find the script engine")
            || message.contains("could not find script engine"))
            || !message.contains("required to execute")
        {
            return false;
        }
        let words: Vec<_> = message
            .split(|character: char| !character.is_ascii_alphanumeric())
            .filter(|word| !word.is_empty())
            .collect();
        words.contains(&"perl") && words.contains(&script)
    })
}
fn competing_tex_bin(candidate: &Path, selected: &Path) -> bool {
    if candidate
        .canonicalize()
        .ok()
        .zip(selected.canonicalize().ok())
        .is_some_and(|(left, right)| left == right)
    {
        return false;
    }
    [
        "pdflatex", "xelatex", "lualatex", "latex", "texlua", "make4ht", "t4ht", "dvipng",
        "dvisvgm", "dvips", "bibtex", "biber", "miktex", "tlmgr",
    ]
    .iter()
    .any(|name| {
        ["exe", "bat", "cmd", "com"]
            .iter()
            .any(|extension| candidate.join(format!("{name}.{extension}")).is_file())
    })
}
fn configure_process_environment(
    command: &mut Command,
    distribution: &Distribution,
    workspace: &Path,
    custom: bool,
    miktex_latexmk: bool,
    existing_path: Option<&std::ffi::OsStr>,
) -> Result<(), ServiceError> {
    let paths = build_path_entries(
        distribution,
        workspace,
        custom,
        miktex_latexmk,
        existing_path,
        registered_windows_paths,
    );
    command.env(
        "PATH",
        std::env::join_paths(paths)
            .map_err(|e| ServiceError::new("CONFIG_INVALID", e.to_string()))?,
    );
    if !custom {
        command.env("NoDefaultCurrentDirectoryInExePath", "1");
    }
    Ok(())
}

pub(crate) fn build_path_entries(
    distribution: &Distribution,
    workspace: &Path,
    custom: bool,
    miktex_latexmk: bool,
    existing_path: Option<&std::ffi::OsStr>,
    registered_paths: impl FnOnce() -> Vec<std::ffi::OsString>,
) -> Vec<PathBuf> {
    let workspace = workspace
        .canonicalize()
        .unwrap_or_else(|_| workspace.to_path_buf());
    let mut paths = vec![native_path(&distribution.bin_dir)];
    if let Some(existing) = existing_path {
        paths.extend(std::env::split_paths(existing).filter(|path| {
            custom
                || (path.is_absolute()
                    && !path
                        .canonicalize()
                        .ok()
                        .is_some_and(|resolved| resolved.starts_with(&workspace))
                    && !competing_tex_bin(path, &distribution.bin_dir))
        }));
    }
    if miktex_latexmk && !custom && !paths.iter().any(|path| safe_perl_exe(path, &workspace)) {
        if let Some(path) = registered_paths()
            .into_iter()
            .flat_map(|raw| std::env::split_paths(&raw).collect::<Vec<_>>())
            .find_map(|path| registered_perl_directory(&path, distribution, &workspace))
        {
            paths.push(path);
        }
    }
    paths
}

#[cfg(windows)]
pub(crate) fn alternate_perl_directories(
    distribution: &Distribution,
    workspace: &Path,
    inherited: &[PathBuf],
) -> Vec<PathBuf> {
    let workspace = workspace
        .canonicalize()
        .unwrap_or_else(|_| workspace.to_path_buf());
    let mut seen = std::collections::HashSet::new();
    let mut inherited = inherited
        .iter()
        .filter_map(|path| registered_perl_directory(path, distribution, &workspace));
    if let Some(first) = inherited.next() {
        // The default formatter already searched its child PATH in order.
        seen.insert(first);
    }
    inherited
        .chain(registered_windows_paths().into_iter().flat_map(|raw| {
            std::env::split_paths(&raw)
                .filter_map(|path| registered_perl_directory(&path, distribution, &workspace))
                .collect::<Vec<_>>()
        }))
        .filter(|path| seen.insert(path.clone()))
        .take(8)
        .collect()
}

fn registered_perl_directory(
    path: &Path,
    distribution: &Distribution,
    workspace: &Path,
) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    if resolved.starts_with(workspace)
        || competing_tex_bin(&resolved, &distribution.bin_dir)
        || !safe_perl_exe(&resolved, workspace)
    {
        return None;
    }
    Some(native_path(&resolved))
}

#[cfg(windows)]
fn registered_windows_paths() -> Vec<std::ffi::OsString> {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    [
        (
            HKEY_LOCAL_MACHINE,
            "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
        ),
        (HKEY_CURRENT_USER, "Environment"),
    ]
    .into_iter()
    .filter_map(|(root, key)| registered_path(root, key))
    .collect()
}

#[cfg(not(windows))]
fn registered_windows_paths() -> Vec<std::ffi::OsString> {
    Vec::new()
}

#[cfg(windows)]
fn registered_path(
    root: windows_sys::Win32::System::Registry::HKEY,
    key: &str,
) -> Option<std::ffi::OsString> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{RegGetValueW, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ},
    };
    let key: Vec<u16> = std::ffi::OsStr::new(key)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let value: Vec<u16> = std::ffi::OsStr::new("Path")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let mut bytes = 0u32;
    if unsafe {
        RegGetValueW(
            root,
            key.as_ptr(),
            value.as_ptr(),
            flags,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut bytes,
        )
    } != ERROR_SUCCESS
        || bytes == 0
        || bytes > 128 * 1024
        || !bytes.is_multiple_of(2)
    {
        return None;
    }
    let mut wide = vec![0u16; bytes as usize / 2];
    if unsafe {
        RegGetValueW(
            root,
            key.as_ptr(),
            value.as_ptr(),
            flags,
            std::ptr::null_mut(),
            wide.as_mut_ptr().cast(),
            &mut bytes,
        )
    } != ERROR_SUCCESS
        || bytes as usize > wide.len() * 2
        || !bytes.is_multiple_of(2)
    {
        return None;
    }
    wide.truncate(bytes as usize / 2);
    let end = wide.iter().position(|unit| *unit == 0)?;
    Some(std::ffi::OsString::from_wide(&wide[..end]))
}

fn safe_perl_exe(directory: &Path, workspace: &Path) -> bool {
    directory
        .join("perl.exe")
        .canonicalize()
        .ok()
        .is_some_and(|perl| perl.is_file() && !perl.starts_with(workspace))
}

fn ensure_nested_miktex_installer_policy(
    request: &BuildRequest,
    distribution: &Distribution,
) -> Result<(), ServiceError> {
    if distribution.kind != DistributionKind::Miktex
        || request.package_mode == PackageMode::Automatic
        || !matches!(request.profile, BuildProfile::Make4ht { .. })
    {
        return Ok(());
    }
    // make4ht starts helper programs such as dvipng. Its TeX options do not
    // reach every helper, so a globally enabled MiKTeX installer can prompt.
    let mut command = Command::new(distribution.program("initexmf")?);
    command
        .args([
            "--disable-installer",
            "--show-config-value=[MPM]AutoInstall",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output().map_err(|error| {
        ServiceError::new(
            "PACKAGE_POLICY_UNSAFE",
            format!("Cannot read MiKTeX package policy: {error}"),
        )
    })?;
    if output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "0" {
        return Ok(());
    }
    Err(ServiceError::new(
        "PACKAGE_POLICY_UNSAFE",
        "Disable on-the-fly package installation in MiKTeX Console before a Confirm or Never HTML build; make4ht helper programs do not inherit the TeX engine installer override",
    ))
}

fn latexmk_engine_command(
    engine: &Path,
    option: &str,
    installer: &str,
    escape: &str,
) -> Result<String, ServiceError> {
    let path = short_windows_path(engine);
    if !path.is_absolute() {
        return Err(ServiceError::new(
            "CONFIG_INVALID",
            "TeX engine path must be absolute",
        ));
    }
    #[cfg(windows)]
    if path
        .to_string_lossy()
        .chars()
        .any(|character| "%!^&|<>\"".contains(character))
    {
        return Err(ServiceError::new(
            "TOOL_PATH_ENCODING_UNSUPPORTED",
            "TeX engine path contains characters unsafe for latexmk's command parser",
        ));
    }
    Ok(format!(
        "{option}=\"{}\"{installer} {escape} %O %S",
        path.display()
    ))
}

pub fn trust_fingerprint(request: &BuildRequest) -> Result<Option<String>, ServiceError> {
    let workspace = request.workspace.canonicalize()?;
    let mut scripts = Vec::new();
    match &request.profile {
        BuildProfile::Latexmk {
            shell_escape,
            use_project_rc,
            ..
        } => {
            if *use_project_rc {
                scripts.push(workspace.join(".latexmkrc"));
            }
            if !*shell_escape && !*use_project_rc {
                return Ok(None);
            }
        }
        BuildProfile::Make4ht { use_project_mk4 } => {
            let main = contained_existing(&workspace, &request.main_document)?;
            if *use_project_mk4 {
                scripts.push(main.with_extension("mk4"));
            }
            let mut ancestor = main.parent();
            while let Some(dir) = ancestor {
                let config = dir.join(".make4ht");
                if config.is_file() {
                    scripts.push(config);
                }
                ancestor = dir.parent();
            }
            if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
            {
                let config = PathBuf::from(home).join(".config/make4ht/config.lua");
                if config.is_file() {
                    scripts.push(config);
                }
            }
            if scripts.is_empty() {
                return Ok(None);
            }
        }
        BuildProfile::Custom {
            executable,
            args,
            working_directory,
            ..
        } => {
            if working_directory.is_absolute()
                || working_directory
                    .components()
                    .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
            {
                return Err(ServiceError::new(
                    "PATH_OUTSIDE_WORKSPACE",
                    working_directory.display().to_string(),
                ));
            }
            let cwd = workspace.join(working_directory);
            let cwd = if cwd.exists() {
                cwd.canonicalize()?
            } else {
                workspace.clone()
            };
            if !cwd.starts_with(&workspace) {
                return Err(ServiceError::new(
                    "PATH_OUTSIDE_WORKSPACE",
                    cwd.display().to_string(),
                ));
            }
            let executable_path = if executable.is_absolute() {
                executable.clone()
            } else {
                cwd.join(executable)
            };
            if executable_path.is_file() && executable_path.canonicalize()?.starts_with(&workspace)
            {
                scripts.push(executable_path);
            }
            for arg in args {
                let arg_path = Path::new(arg);
                let extension = arg_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if !matches!(
                    extension.as_str(),
                    "ps1" | "cmd" | "bat" | "sh" | "py" | "pl" | "lua"
                ) {
                    continue;
                }
                let candidate = if arg_path.is_absolute() {
                    arg_path.to_path_buf()
                } else {
                    cwd.join(arg_path)
                };
                if candidate.is_file() && candidate.canonicalize()?.starts_with(&workspace) {
                    scripts.push(candidate);
                }
            }
        }
    }
    let mut hasher = Sha256::new();
    hasher.update(workspace.to_string_lossy().as_bytes());
    let profile = match &request.profile {
        BuildProfile::Custom {
            executable,
            args,
            working_directory,
            environment,
            output_path,
        } => {
            let sorted: BTreeMap<_, _> = environment.iter().collect();
            serde_json::json!({"kind":"custom","executable":executable,"args":args,"working_directory":working_directory,"environment":sorted,"output_path":output_path})
        }
        _ => serde_json::to_value(&request.profile)
            .map_err(|e| ServiceError::new("CONFIG_INVALID", e.to_string()))?,
    };
    hasher.update(
        serde_json::to_vec(&profile)
            .map_err(|e| ServiceError::new("CONFIG_INVALID", e.to_string()))?,
    );
    let mut total = 0u64;
    for path in scripts {
        let canonical = path.canonicalize()?;
        if path.starts_with(&workspace) && !canonical.starts_with(&workspace) {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                path.display().to_string(),
            ));
        }
        let size = fs::metadata(&canonical)?.len();
        total = total.saturating_add(size);
        if size > 1024 * 1024 || total > 4 * 1024 * 1024 {
            return Err(ServiceError::new(
                "PROJECT_SCRIPT_TOO_LARGE",
                canonical.display().to_string(),
            ));
        }
        hasher.update(canonical.to_string_lossy().as_bytes());
        hasher.update(fs::read(canonical)?);
    }
    Ok(Some(format!("{:x}", hasher.finalize())))
}

fn contained_existing(workspace: &Path, relative: &Path) -> Result<PathBuf, ServiceError> {
    if relative.is_absolute()
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            relative.display().to_string(),
        ));
    }
    let path = workspace.join(relative).canonicalize()?;
    if !path.starts_with(workspace) {
        return Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            path.display().to_string(),
        ));
    }
    Ok(path)
}
fn contained_directory(workspace: &Path, relative: &Path) -> Result<PathBuf, ServiceError> {
    if relative.is_absolute()
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            relative.display().to_string(),
        ));
    }
    let path = workspace.join(relative);
    let mut ancestor = path.as_path();
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or_else(|| {
            ServiceError::new("PATH_OUTSIDE_WORKSPACE", path.display().to_string())
        })?;
    }
    if !ancestor.canonicalize()?.starts_with(workspace) {
        return Err(ServiceError::new(
            "PATH_OUTSIDE_WORKSPACE",
            path.display().to_string(),
        ));
    }
    fs::create_dir_all(&path)?;
    contained_existing(workspace, relative)
}
fn read_bounded(
    reader: &mut impl Read,
    stream: &str,
    progress: SyncSender<(String, String, bool)>,
) -> Vec<u8> {
    let mut result = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut warned = false;
    while let Ok(count) = reader.read(&mut buffer) {
        if count == 0 {
            break;
        }
        let keep = count.min((4 * 1024 * 1024usize).saturating_sub(result.len()));
        if keep > 0 {
            result.extend_from_slice(&buffer[..keep]);
            let _ = progress.send((
                stream.into(),
                String::from_utf8_lossy(&buffer[..keep]).into_owned(),
                false,
            ));
        }
        if keep < count && !warned {
            let _ = progress.send((
                stream.into(),
                "[build log truncated after 4 MiB]\n".into(),
                true,
            ));
            warned = true;
        }
    }
    result
}
pub(crate) fn native_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}
fn short_windows_path(path: &Path) -> PathBuf {
    let ordinary = native_path(path);
    #[cfg(windows)]
    {
        use std::{
            ffi::OsString,
            os::windows::ffi::{OsStrExt, OsStringExt},
        };
        #[link(name = "kernel32")]
        extern "system" {
            fn GetShortPathNameW(long: *const u16, short: *mut u16, size: u32) -> u32;
        }
        let wide: Vec<u16> = ordinary.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut buffer = vec![0u16; 32768];
        let count =
            unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
                as usize;
        if count > 0 && count < buffer.len() {
            return PathBuf::from(OsString::from_wide(&buffer[..count]));
        }
    }
    ordinary
}
fn make4ht_compatible_path(path: &Path) -> Result<PathBuf, ServiceError> {
    let short = short_windows_path(path);
    #[cfg(windows)]
    if !short.to_string_lossy().is_ascii() {
        return Err(ServiceError::new("TOOL_PATH_ENCODING_UNSUPPORTED", format!("make4ht cannot use this Unicode path without Windows short-name aliases: {}. Enable 8.3 aliases for the test volume or choose an ASCII workspace path.", path.display())));
    }
    Ok(short)
}

/// Read the header and footer if the file has PDF markers and fits the preview limit.
pub fn read_preview_pdf_boundaries(
    file: &mut fs::File,
    metadata: &fs::Metadata,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let length = metadata.len();
    if !metadata.is_file() || !(10..=512 * 1024 * 1024).contains(&length) {
        return None;
    }

    let mut header = vec![0; length.min(512) as usize];
    file.seek(SeekFrom::Start(0)).ok()?;
    file.read_exact(&mut header).ok()?;
    if !header.starts_with(b"%PDF-") {
        return None;
    }

    let mut footer = vec![0; length.min(4096) as usize];
    file.seek(SeekFrom::End(-(footer.len() as i64))).ok()?;
    file.read_exact(&mut footer).ok()?;
    footer
        .trim_ascii_end()
        .ends_with(b"%%EOF")
        .then_some((header, footer))
}

fn valid_artifact(path: &Path, target: BuildTarget) -> bool {
    match target {
        BuildTarget::Pdf => {
            let Ok(mut file) = fs::File::open(path) else {
                return false;
            };
            file.metadata()
                .is_ok_and(|metadata| read_preview_pdf_boundaries(&mut file, &metadata).is_some())
        }
        BuildTarget::Html => fs::read(path).is_ok_and(|data| {
            data.windows(5).any(|w| w.eq_ignore_ascii_case(b"<html"))
                || data
                    .windows(9)
                    .any(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        }),
    }
}
fn missing_selected_html_helper(log: &str, distribution: &Distribution) -> Option<&'static str> {
    let lower = log.to_ascii_lowercase();
    ["dvipng", "dvisvgm", "dvips", "t4ht"]
        .into_iter()
        .find(|helper| {
            let missing_in_selected = !["exe", "bat", "cmd"].iter().any(|extension| {
                distribution
                    .bin_dir
                    .join(format!("{helper}.{extension}"))
                    .is_file()
            });
            missing_in_selected
                && (lower.contains(&format!("der befehl \"{helper}\""))
                    || lower.contains(&format!("'{helper}' is not recognized"))
                    || lower.contains(&format!("{helper}: command not found"))
                    || lower.contains(&format!("{helper}.exe: not found")))
        })
}
fn snapshot_html_assets(html: &Path, destination: &Path) -> Result<(), ServiceError> {
    let source_root = html
        .parent()
        .ok_or_else(|| ServiceError::new("BUILD_FAILED", "HTML output has no parent"))?
        .canonicalize()?;
    let mut queue = vec![html.to_path_buf()];
    let mut seen = std::collections::HashSet::new();
    let mut bytes = 0u64;
    while let Some(file) = queue.pop() {
        let canonical = file.canonicalize()?;
        if !canonical.starts_with(&source_root) {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                canonical.display().to_string(),
            ));
        }
        if !seen.insert(canonical.clone()) {
            continue;
        }
        if seen.len() > 1024 {
            return Err(ServiceError::new(
                "BUILD_FAILED",
                "HTML asset count exceeds limit",
            ));
        }
        bytes += fs::metadata(&canonical)?.len();
        if bytes > 128 * 1024 * 1024 {
            return Err(ServiceError::new(
                "BUILD_FAILED",
                "HTML assets exceed 128 MiB",
            ));
        }
        let relative = canonical.strip_prefix(&source_root).unwrap();
        let target = destination.join(relative);
        if target != canonical {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&canonical, &target)?;
        }
        if matches!(
            canonical.extension().and_then(|e| e.to_str()),
            Some("html" | "htm" | "css")
        ) {
            let text = fs::read_to_string(&canonical).map_err(|e| {
                ServiceError::new("BUILD_FAILED", format!("HTML must be UTF-8: {e}"))
            })?;
            for (reference, required) in local_asset_references(&text) {
                let Some(candidate) = html_snapshot_path(&source_root, &canonical, &reference)
                else {
                    continue;
                };
                if candidate.extension().and_then(|e| e.to_str()) == Some("js") {
                    continue;
                }
                if candidate.is_file() {
                    queue.push(candidate);
                } else if required {
                    return Err(ServiceError::new(
                        "HTML_ASSET_MISSING",
                        format!("Generated HTML references missing local asset: {reference}"),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn html_snapshot_path(root: &Path, document: &Path, reference: &str) -> Option<PathBuf> {
    let mut candidate = document.parent()?.to_owned();
    for component in Path::new(reference).components() {
        match component {
            Component::Normal(name) => candidate.push(name),
            Component::CurDir => {}
            Component::ParentDir if candidate != root => {
                candidate.pop();
            }
            _ => return None,
        }
    }
    Some(candidate)
}

fn local_asset_references(text: &str) -> Vec<(String, bool)> {
    let mut found = Vec::new();
    for (marker, required) in [
        ("src=\"", true),
        ("href=\"", false),
        ("src='", true),
        ("href='", false),
    ] {
        let quote = marker.chars().last().unwrap();
        let mut rest = text;
        while let Some(at) = rest.find(marker) {
            rest = &rest[at + marker.len()..];
            let Some(end) = rest.find(quote) else {
                break;
            };
            let value = rest[..end].split(['?', '#']).next().unwrap_or_default();
            if !value.contains(':')
                && !value.starts_with('/')
                && !value.starts_with('#')
                && !value.is_empty()
            {
                found.push((value.into(), required));
            }
            rest = &rest[end + 1..];
        }
    }
    let mut rest = text;
    while let Some(at) = rest.find("url(") {
        rest = &rest[at + 4..];
        let Some(end) = rest.find(')') else {
            break;
        };
        let value = rest[..end]
            .trim_matches([' ', '\'', '"'])
            .split(['?', '#'])
            .next()
            .unwrap_or_default();
        if !value.contains(':') && !value.starts_with('/') && !value.is_empty() {
            found.push((value.into(), true));
        }
        rest = &rest[end + 1..];
    }
    found
}
pub(crate) fn terminate_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .output();
    }
    let _ = child.kill();
}
pub fn parse_diagnostics(log: &str, source: &str) -> Vec<Diagnostic> {
    const MAX_CONTINUATIONS: usize = 16;
    const MAX_MESSAGE_BYTES: usize = 4096;

    let mut lines = log.lines().peekable();
    let mut diagnostics = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut pass_has_error = false;
    while let Some(line) = lines.next() {
        let trimmed = line.trim();
        if trimmed.starts_with("Run number ") || trimmed.starts_with("This is ") {
            pass_has_error = false;
        }
        let Some(mut header) = diagnostic_header(trimmed) else {
            continue;
        };
        let mut preceding = line;
        if header.message.is_empty() {
            let Some(next) = lines.next_if(|next| {
                parse_file_line_error(next.trim()).is_none()
                    && (diagnostic_continuation(next, false).is_some()
                        || diagnostic_header(next.trim()).is_some())
            }) else {
                continue;
            };
            header.message = next.trim().strip_prefix("! ").unwrap_or(next.trim());
            header.severity = diagnostic_severity(header.message);
            preceding = next;
        }
        let summary = header.message.starts_with("==> Fatal error occurred");
        if summary && pass_has_error {
            continue;
        }
        if header.severity == "error" && !summary {
            pass_has_error = true;
        }

        let mut message = header.message.to_owned();
        for _ in 0..MAX_CONTINUATIONS {
            // TeX's max_print_line wraps at the output column, even within a word.
            let wrapped = matches!(preceding.chars().count(), 79 | 80);
            let Some(part) = lines
                .peek()
                .and_then(|&next| diagnostic_continuation(next, wrapped))
            else {
                break;
            };
            let next = lines.next().unwrap();
            if !part.is_empty() {
                let hard_wrap =
                    wrapped && part == next && !preceding.ends_with(char::is_whitespace);
                if !hard_wrap {
                    message.push(' ');
                }
                message.push_str(part);
            }
            preceding = next;
        }

        let location = header
            .file
            .map(|file| file.replace('\\', "/").trim_start_matches("./").to_owned());
        if seen.insert((location, header.line, header.severity, message.clone())) {
            if message.len() > MAX_MESSAGE_BYTES {
                message.truncate(message.floor_char_boundary(MAX_MESSAGE_BYTES - '…'.len_utf8()));
                message.push('…');
            }
            diagnostics.push(Diagnostic {
                source: source.into(),
                file: header.file.map(str::to_owned),
                line: header.line,
                severity: header.severity.into(),
                message,
            });
        }
    }
    diagnostics
}

struct DiagnosticHeader<'a> {
    file: Option<&'a str>,
    line: Option<u32>,
    severity: &'static str,
    message: &'a str,
}

fn diagnostic_severity(message: &str) -> &'static str {
    if message.contains("Warning:") {
        "warning"
    } else {
        "error"
    }
}

fn diagnostic_header(line: &str) -> Option<DiagnosticHeader<'_>> {
    if let Some((file, number, message)) = parse_file_line_error(line) {
        return Some(DiagnosticHeader {
            file: Some(file),
            line: Some(number),
            severity: diagnostic_severity(message),
            message,
        });
    }
    let wrapped = line
        .strip_prefix("[ERROR] ")
        .or_else(|| line.strip_prefix("[FATAL] "));
    if let Some(body) = wrapped {
        let message = body.split_once(": ").map_or(body, |(_, message)| message);
        let (file, message) = message
            .split_once(" ? ")
            .map_or((None, message), |(file, message)| {
                (Some(file.trim()), message)
            });
        return Some(DiagnosticHeader {
            file,
            line: None,
            severity: "error",
            message: message.trim(),
        });
    }
    let (severity, message) = if let Some(message) = line
        .strip_prefix("! LaTeX Error:")
        .or_else(|| line.strip_prefix("! "))
    {
        ("error", message.trim())
    } else if line.contains("Warning:") {
        ("warning", line)
    } else if line.starts_with("Fatal Package ") && line.contains(" Error:") {
        ("error", line)
    } else {
        return None;
    };
    Some(DiagnosticHeader {
        file: None,
        line: None,
        severity,
        message,
    })
}

fn diagnostic_continuation(line: &str, wrapped: bool) -> Option<&str> {
    let trimmed = line.trim();
    if let Some((package, body)) = trimmed
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(')'))
    {
        if !package.is_empty()
            && package
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_@".contains(&c))
            && (body.is_empty() || body.starts_with(char::is_whitespace))
        {
            return Some(body.trim());
        }
    }
    if trimmed.is_empty()
        || [
            "(",
            ")",
            "l.",
            "...",
            "Type <",
            "See the ",
            "For immediate help",
            "Latexmk:",
            "Transcript written",
            "Output written",
            "Run number ",
            "This is ",
            "==> ",
            "---",
            "***",
        ]
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
        || diagnostic_header(trimmed).is_some()
    {
        return None;
    }
    (wrapped || line.starts_with(char::is_whitespace)).then_some(trimmed)
}

fn parse_file_line_error(line: &str) -> Option<(&str, u32, &str)> {
    for (at, _) in line.match_indices(':') {
        let tail = &line[at + 1..];
        let Some((number, message)) = tail.split_once(':') else {
            continue;
        };
        let Ok(number) = number.parse::<u32>() else {
            continue;
        };
        let file = line[..at].trim().trim_matches('"');
        if file.rsplit_once('.').is_some_and(|(_, extension)| {
            [
                "tex", "ltx", "sty", "cls", "bib", "def", "ldf", "cfg", "clo",
            ]
            .iter()
            .any(|candidate| extension.eq_ignore_ascii_case(candidate))
        }) {
            return Some((file, number, message.trim()));
        }
    }
    None
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn restored_pdf_does_not_replace_a_current_build() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().canonicalize().unwrap();
        let coordinator = BuildCoordinator::new();
        let target = BuildTarget::Pdf;
        coordinator.last_good.lock().unwrap().insert(
            (workspace.clone(), target),
            Artifact {
                id: "current".into(),
                target,
                revision: 3,
                path: workspace.join("current.pdf"),
                restored_from_disk: false,
            },
        );

        let selected = coordinator
            .register_restored_artifact(
                &workspace,
                Artifact {
                    id: "restored".into(),
                    target,
                    revision: 0,
                    path: workspace.join("older.pdf"),
                    restored_from_disk: true,
                },
            )
            .unwrap();
        assert_eq!(selected.id, "current");
        assert_eq!(
            coordinator.last_good(&workspace, target).unwrap().revision,
            3
        );
    }

    #[test]
    fn missing_perl_code_is_specific_to_failed_miktex_latexmk() {
        let profile = BuildProfile::Latexmk {
            engine: PdfEngine::Pdflatex,
            shell_escape: false,
            use_project_rc: false,
        };
        for log in [
            "MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'.",
            "MiKTeX could not find the script engine \"perl.exe\" which is required to execute \"latexmk.exe\".",
            "MiKTeX could not find the script engine perl which is required to execute latexmk.",
            "Entschuldigung, aber latexmk.exe ist aus dem folgenden Grund fehlgeschlagen:\n\n  MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'.\n\nAbhilfe:\n\n  Make sure 'perl' is installed on your system.",
            "Sorry, but latexmk.exe did not succeed for the following reason:\n\n  MiKTeX could not find the script engine \"perl.exe\" which is required to execute \"latexmk.exe\".",
            "MiKTeX startup warning about configuration\n\n  MiKTeX could not find the script engine perl which is required to execute latexmk.",
        ] {
            assert_eq!(
                build_failure_code(BuildState::Failed, &DistributionKind::Miktex, &profile, log),
                Some("MIKTEX_PERL_MISSING".into())
            );
        }
        let log = "MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'.";
        assert_eq!(
            build_failure_code(
                BuildState::Succeeded,
                &DistributionKind::Miktex,
                &profile,
                log
            ),
            None
        );
        assert_eq!(
            build_failure_code(
                BuildState::Failed,
                &DistributionKind::TexLive,
                &profile,
                log
            ),
            None
        );
        assert_eq!(
            build_failure_code(
                BuildState::Failed,
                &DistributionKind::TinyTex,
                &profile,
                log
            ),
            None
        );
        let custom = BuildProfile::Custom {
            executable: "latexindent".into(),
            args: vec![],
            working_directory: ".".into(),
            environment: HashMap::new(),
            output_path: "output.pdf".into(),
        };
        assert_eq!(
            build_failure_code(BuildState::Failed, &DistributionKind::Miktex, &custom, log),
            None
        );
        assert_eq!(
            build_failure_code(
                BuildState::Failed,
                &DistributionKind::Miktex,
                &profile,
                "! LaTeX Error: MiKTeX could not find the script engine 'perl' which is required to execute 'latexmk'."
            ),
            None
        );
        assert_eq!(
            build_failure_code(
                BuildState::Failed,
                &DistributionKind::Miktex,
                &profile,
                "MiKTeX could not find the script engine 'perl' which is required to execute 'latexindent'."
            ),
            None
        );
    }
    #[cfg(windows)]
    #[test]
    fn miktex_latexmk_recovers_only_safe_registered_perl_directory() {
        let root = tempfile::tempdir().unwrap();
        let selected = root.path().join("miktex");
        let workspace = root.path().join("workspace");
        let inherited = root.path().join("inherited");
        let competing = root.path().join("other-tex");
        let registered = root.path().join("registered-perl");
        let ignored = root.path().join("later-perl");
        for path in [
            &selected,
            &workspace,
            &inherited,
            &competing,
            &registered,
            &ignored,
        ] {
            fs::create_dir(path).unwrap();
        }
        for path in [&workspace, &competing, &registered, &ignored] {
            fs::write(path.join("perl.exe"), b"fixture").unwrap();
        }
        fs::write(competing.join("pdflatex.exe"), b"fixture").unwrap();
        let distribution = Distribution {
            kind: DistributionKind::Miktex,
            bin_dir: selected.clone(),
            programs: HashMap::new(),
            version: "fixture".into(),
        };
        let inherited_path = std::env::join_paths([inherited.clone(), workspace.clone()]).unwrap();
        let registered_path = std::env::join_paths([
            PathBuf::new(),
            PathBuf::from("."),
            workspace.clone(),
            workspace.join("..").join("workspace"),
            competing.clone(),
            registered.clone(),
            ignored.clone(),
        ])
        .unwrap();
        let paths = build_path_entries(
            &distribution,
            &workspace,
            false,
            true,
            Some(&inherited_path),
            || vec![registered_path],
        );
        assert_eq!(
            paths,
            vec![
                selected,
                inherited,
                native_path(&registered.canonicalize().unwrap())
            ]
        );
        assert!(registered_perl_directory(Path::new(""), &distribution, &workspace).is_none());
        assert!(registered_perl_directory(Path::new("."), &distribution, &workspace).is_none());
        assert!(registered_perl_directory(
            &workspace.join("..").join("workspace"),
            &distribution,
            &workspace.canonicalize().unwrap(),
        )
        .is_none());
    }

    #[cfg(windows)]
    #[test]
    fn inherited_perl_precedes_registry_and_custom_or_other_profiles_skip_fallback() {
        let root = tempfile::tempdir().unwrap();
        let selected = root.path().join("selected");
        let inherited = root.path().join("inherited-perl");
        let workspace = root.path().join("workspace");
        for path in [&selected, &inherited, &workspace] {
            fs::create_dir(path).unwrap();
        }
        fs::write(inherited.join("perl.exe"), b"fixture").unwrap();
        let distribution = Distribution {
            kind: DistributionKind::Miktex,
            bin_dir: selected.clone(),
            programs: HashMap::new(),
            version: "fixture".into(),
        };
        let inherited_path = std::env::join_paths([inherited.clone()]).unwrap();
        assert_eq!(
            build_path_entries(
                &distribution,
                &workspace,
                false,
                true,
                Some(&inherited_path),
                || panic!("registered PATH must not be read when inherited Perl works"),
            ),
            vec![selected.clone(), inherited]
        );
        assert_eq!(
            build_path_entries(&distribution, &workspace, true, true, None, || panic!(
                "custom profiles must not read registered PATH"
            )),
            vec![selected.clone()]
        );
        assert_eq!(
            build_path_entries(&distribution, &workspace, false, false, None, || panic!(
                "other built-in profiles must not read registered PATH"
            )),
            vec![selected]
        );
    }

    #[cfg(windows)]
    #[test]
    fn built_in_path_excludes_competing_tex_helper() {
        let root = tempfile::tempdir().unwrap();
        let selected = root.path().join("selected");
        let competing = root.path().join("competing");
        let safe = root.path().join("safe");
        let workspace = root.path().join("workspace");
        for directory in [&selected, &competing, &safe, &workspace] {
            fs::create_dir(directory).unwrap();
        }
        fs::write(selected.join("pdflatex.cmd"), "@echo off\r\n").unwrap();
        fs::write(competing.join("pdflatex.cmd"), "@echo off\r\n").unwrap();
        fs::write(
            competing.join("dvipng.cmd"),
            "@echo off\r\necho WRONG> \"%~dp0sentinel.txt\"\r\n",
        )
        .unwrap();
        fs::write(safe.join("perl.cmd"), "@echo off\r\n").unwrap();
        fs::write(
            workspace.join("dvipng.cmd"),
            "@echo off\r\necho WRONG> \"%~dp0cwd-sentinel.txt\"\r\n",
        )
        .unwrap();
        assert!(!competing_tex_bin(&selected, &selected));
        assert!(competing_tex_bin(&competing, &selected));
        assert!(!competing_tex_bin(&safe, &selected));
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let path = std::env::join_paths([
            competing.clone(),
            workspace.clone(),
            safe.clone(),
            system,
            PathBuf::from("."),
        ])
        .unwrap();
        let distribution = Distribution {
            kind: DistributionKind::TexLive,
            bin_dir: selected,
            programs: HashMap::new(),
            version: "fake".into(),
        };
        let mut command = Command::new("cmd");
        let process_path = std::env::var_os("PATH");
        configure_process_environment(
            &mut command,
            &distribution,
            &workspace,
            false,
            false,
            Some(&path),
        )
        .unwrap();
        assert_eq!(std::env::var_os("PATH"), process_path);
        let status = command
            .args(["/C", "dvipng"])
            .current_dir(&workspace)
            .status()
            .unwrap();
        assert!(!status.success());
        assert!(!competing.join("sentinel.txt").exists());
        assert!(!workspace.join("cwd-sentinel.txt").exists());
    }
    #[cfg(windows)]
    #[test]
    fn latexmk_uses_absolute_selected_engine() {
        let command = latexmk_engine_command(
            Path::new(r"C:\TeX Distribution\bin\pdflatex.exe"),
            "-pdflatex",
            " --disable-installer",
            "-no-shell-escape",
        )
        .unwrap();
        assert!(command.starts_with("-pdflatex=\"C:\\TeX Distribution\\bin\\pdflatex.exe\""));
        assert!(command.contains("--disable-installer -no-shell-escape"));
        assert_eq!(
            latexmk_engine_command(Path::new("pdflatex.exe"), "-pdflatex", "", "")
                .unwrap_err()
                .code,
            "CONFIG_INVALID"
        );
        assert_eq!(
            latexmk_engine_command(
                Path::new(r"C:\TeX%COMSPEC%\pdflatex.exe"),
                "-pdflatex",
                "",
                ""
            )
            .unwrap_err()
            .code,
            "TOOL_PATH_ENCODING_UNSUPPORTED"
        );
    }
    #[cfg(windows)]
    #[test]
    fn make4ht_reports_unavailable_unicode_alias() {
        let path = Path::new(r"C:\nonexistent-Überprüfung-oli\main.tex");
        assert_eq!(
            make4ht_compatible_path(path).unwrap_err().code,
            "TOOL_PATH_ENCODING_UNSUPPORTED"
        );
    }
}
