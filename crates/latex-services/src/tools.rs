use crate::{build::terminate_tree, ServiceError};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let command = Command::new(crate::build::native_path(Path::new(program.as_ref())));
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(0x08000000);
        command
    };
    command
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DistributionKind {
    Miktex,
    TexLive,
    TinyTex,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Distribution {
    pub kind: DistributionKind,
    pub bin_dir: PathBuf,
    pub programs: HashMap<String, PathBuf>,
    pub version: String,
}
impl Distribution {
    pub fn program(&self, name: &str) -> Result<&Path, ServiceError> {
        self.programs
            .get(name)
            .map(PathBuf::as_path)
            .ok_or_else(|| {
                ServiceError::new(
                    "TOOL_MISSING",
                    format!("{name} is unavailable in {}", self.bin_dir.display()),
                )
            })
    }
}

const PROGRAMS: &[&str] = &[
    "latexmk",
    "make4ht",
    "synctex",
    "latexindent",
    "kpsewhich",
    "findtexmf",
    "tlmgr",
    "mpm",
    "miktex",
    "initexmf",
    "pdflatex",
    "xelatex",
    "lualatex",
    "bibtex",
    "biber",
    "makeindex",
    "makeglossaries",
];

pub fn detect_distributions(override_path: Option<&Path>) -> Vec<Distribution> {
    let mut dirs = Vec::new();
    if let Some(path) = override_path {
        dirs.push(path.to_path_buf());
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    #[cfg(windows)]
    {
        for base in [
            std::env::var_os("LOCALAPPDATA"),
            std::env::var_os("APPDATA"),
        ]
        .into_iter()
        .flatten()
        {
            dirs.push(PathBuf::from(base).join("Programs/MiKTeX/miktex/bin/x64"));
        }
    }
    let mut found = Vec::new();
    for dir in dirs {
        let Ok(canonical) = dir.canonicalize() else {
            continue;
        };
        if found.iter().any(|d: &Distribution| d.bin_dir == canonical) {
            continue;
        }
        let mut programs = HashMap::new();
        for name in PROGRAMS {
            if let Some(path) = executable_in(&canonical, name) {
                programs.insert((*name).to_string(), path);
            }
        }
        let Some(engine) = programs.get("pdflatex") else {
            continue;
        };
        let mut version_command = hidden_command(engine);
        version_command.arg("--version");
        let version = run_bounded_tool(
            version_command,
            None,
            Duration::from_secs(5),
            &DISTRIBUTION_PROBE_CODES,
        )
        .ok()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .unwrap_or_default()
                .to_owned()
        })
        .unwrap_or_default();
        let lower = version.to_ascii_lowercase();
        let kind = if lower.contains("miktex") {
            DistributionKind::Miktex
        } else if canonical
            .to_string_lossy()
            .to_ascii_lowercase()
            .contains("tinytex")
        {
            DistributionKind::TinyTex
        } else {
            DistributionKind::TexLive
        };
        found.push(Distribution {
            kind,
            bin_dir: canonical,
            programs,
            version,
        });
    }
    found
}

fn executable_in(dir: &Path, name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [
        format!("{name}.exe"),
        format!("{name}.bat"),
        format!("{name}.cmd"),
    ];
    #[cfg(not(windows))]
    let candidates = [name.to_owned()];
    candidates
        .into_iter()
        .map(|n| dir.join(n))
        .find(|p| p.is_file())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PackageMode {
    Confirm,
    Automatic,
    Never,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackageAction {
    pub package: String,
    pub command: Vec<String>,
    pub requires_confirmation: bool,
    pub manual_instruction: String,
}

pub fn missing_package(log: &str) -> Option<String> {
    let mut lines = log.lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(part) = line.trim().strip_prefix("! LaTeX Error: File `") {
            return part.split(['`', '\'']).next().map(str::to_owned);
        }
        if let Some(part) = line.trim().strip_prefix("! LaTeX Error: File '") {
            return part.split('\'').next().map(str::to_owned);
        }
        if let Some((_, option)) = line.split_once("Package babel Error: Unknown option '") {
            if let Some(package) = valid_babel_option(option) {
                return Some(package);
            }
        }
        if let Some(next) = lines.peek() {
            let current = line.trim_end();
            let next = next.trim_start();
            for split in 1.."Package".len() {
                let Some(prefix) = current.strip_suffix(&"Package"[..split]) else {
                    continue;
                };
                if !matches!(prefix.trim_end().chars().last(), Some(':' | '!')) {
                    continue;
                }
                if let Some(option) = next
                    .strip_prefix(&"Package"[split..])
                    .and_then(|rest| rest.strip_prefix(" babel Error: Unknown option '"))
                {
                    if let Some(package) = valid_babel_option(option) {
                        return Some(package);
                    }
                }
            }
        }
    }
    None
}

fn valid_babel_option(option: &str) -> Option<String> {
    let name = option.split('\'').next()?;
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .then(|| format!("{name}.ldf"))
}

pub fn package_action(
    distribution: &Distribution,
    package: &str,
    mode: PackageMode,
) -> Result<PackageAction, ServiceError> {
    if package.is_empty()
        || !package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return Err(ServiceError::new(
            "PACKAGE_INVALID",
            "Package name contains unsafe characters",
        ));
    }
    let owner = if mode == PackageMode::Never {
        None
    } else {
        resolve_package_owner(distribution, package)
    };
    let name = owner.clone().unwrap_or_else(|| {
        package
            .trim_end_matches(".sty")
            .trim_end_matches(".cls")
            .to_owned()
    });
    let manual_instruction = match distribution.kind {
        DistributionKind::Miktex => format!("Install the package containing {package} with MiKTeX Console, then retry the build."),
        _ => format!("Install the package containing {package} with tlmgr using your TeX installation's permissions, then retry."),
    };
    if mode == PackageMode::Never {
        return Ok(PackageAction {
            package: name,
            command: vec![],
            requires_confirmation: false,
            manual_instruction,
        });
    }
    if owner.is_none() {
        return Err(ServiceError::new(
            "PACKAGE_OWNER_UNKNOWN",
            manual_instruction,
        ));
    }
    let tool = match distribution.kind {
        DistributionKind::Miktex => "miktex",
        _ => "tlmgr",
    };
    let program = distribution.program(tool)?.display().to_string();
    let mut command = vec![program];
    match distribution.kind {
        DistributionKind::Miktex => {
            command.extend(["packages".into(), "require".into(), name.clone()])
        }
        _ => command.extend(["install".into(), name.clone()]),
    }
    Ok(PackageAction {
        package: name,
        command,
        requires_confirmation: mode == PackageMode::Confirm,
        manual_instruction,
    })
}

pub fn resolve_package_owner(distribution: &Distribution, file: &str) -> Option<String> {
    if file.is_empty()
        || file.len() > 128
        || file.starts_with('-')
        || matches!(file, "." | "..")
        || !file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return None;
    }
    match distribution.kind {
        DistributionKind::Miktex => {
            let manifest = distribution
                .bin_dir
                .parent()?
                .parent()?
                .join("config/package-manifests.ini");
            if fs::metadata(&manifest).ok()?.len() > 64 * 1024 * 1024 {
                return None;
            }
            let data = fs::read_to_string(manifest).ok()?;
            parse_miktex_owner(&data, file)
        }
        _ => {
            let tool = distribution.program("tlmgr").ok()?;
            let mut command = hidden_command(tool);
            command.args(["search", "--global", "--file", file]);
            let output =
                run_bounded_tool(command, None, Duration::from_secs(20), &PACKAGE_PROBE_CODES)
                    .ok()?;
            if !output.status.success() {
                return None;
            }
            parse_tlmgr_owner(&String::from_utf8_lossy(&output.stdout), file)
        }
    }
}

/// Check the selected distribution without allowing an on-demand package installation.
pub fn tex_file_available(distribution: &Distribution, file: &str) -> Result<bool, ServiceError> {
    if file.is_empty()
        || file.len() > 128
        || file.starts_with('-')
        || matches!(file, "." | "..")
        || !file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    {
        return Err(ServiceError::new(
            "PACKAGE_INVALID",
            "Unsafe TeX dependency filename",
        ));
    }
    let command = match distribution.kind {
        DistributionKind::Miktex => {
            // findtexmf only invokes the package installer with -must-exist, which is deliberately absent.
            let mut command = hidden_command(distribution.program("findtexmf")?);
            command.arg(file);
            command
        }
        _ => {
            let mut command = hidden_command(distribution.program("kpsewhich")?);
            command.args(["-no-mktex=tex", "-no-mktex=tfm", "-no-mktex=pk", file]);
            command
        }
    };
    let output = run_bounded_tool(command, None, Duration::from_secs(15), &PACKAGE_PROBE_CODES)?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    match distribution.kind {
        _ if output.status.success() => Ok(!stdout.trim().is_empty()),
        _ if output.status.code() == Some(1)
            && output.stdout.is_empty()
            && output.stderr.is_empty() =>
        {
            Ok(false)
        }
        _ => Err(ServiceError::new(
            "PACKAGE_PROBE_FAILED",
            String::from_utf8_lossy(&output.stderr),
        )),
    }
}
pub fn parse_miktex_owner(manifest: &str, file: &str) -> Option<String> {
    let mut section = None;
    let mut found = None;
    for line in manifest.lines() {
        if line.starts_with('[') && line.ends_with(']') {
            section = Some(&line[1..line.len() - 1]);
        } else if let Some(path) = line.strip_prefix("run[]=") {
            if path.rsplit(['/', '\\']).next() == Some(file) {
                let owner = section?;
                if !owner
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
                {
                    return None;
                }
                if found.is_some_and(|existing| existing != owner) {
                    return None;
                }
                found = Some(owner);
            }
        }
    }
    found.map(str::to_owned)
}
pub fn parse_tlmgr_owner(output: &str, file: &str) -> Option<String> {
    let mut owner = None;
    for line in output.lines() {
        if !line.starts_with(char::is_whitespace) {
            owner = line
                .trim()
                .strip_suffix(':')
                .filter(|name| {
                    !name.is_empty()
                        && name
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
                })
                .map(str::to_owned);
        } else if line.trim().rsplit('/').next() == Some(file) {
            return owner;
        }
    }
    None
}

#[derive(Debug, Clone, Default)]
pub struct PackageInstallCancellation(Arc<AtomicBool>);
impl PackageInstallCancellation {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageInstallProgress {
    pub package: String,
    pub stream: String,
    pub text: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageBatchProgress {
    pub package_index: usize,
    pub package_count: usize,
    pub package: String,
    pub stream: String,
    pub text: String,
    pub truncated: bool,
}

/// Install only the reviewed action list, in order, stopping at the first error.
pub fn install_package_batch_with_progress(
    actions: &[PackageAction],
    approved: bool,
    cancellation: &PackageInstallCancellation,
    mut progress: impl FnMut(PackageBatchProgress),
) -> Result<Vec<String>, ServiceError> {
    if actions.is_empty() || actions.len() > 32 {
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_LIMIT",
            "Batch must contain 1 to 32 packages",
        ));
    }
    let mut seen = std::collections::HashSet::new();
    if actions.iter().any(|action| !seen.insert(&action.package)) {
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_LIMIT",
            "Duplicate package in reviewed batch",
        ));
    }
    if actions
        .iter()
        .any(|action| action.command.is_empty() || (action.requires_confirmation && !approved))
    {
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_DENIED",
            "Batch is not approved for every package",
        ));
    }
    let started = Instant::now();
    let count = actions.len();
    let mut total_log = 0usize;
    let mut installed = Vec::with_capacity(count);
    for (index, action) in actions.iter().enumerate() {
        if cancellation.is_cancelled() {
            return Err(ServiceError::new(
                "PACKAGE_INSTALL_CANCELED",
                "Package installation canceled",
            ));
        }
        if started.elapsed() >= Duration::from_secs(30 * 60) {
            return Err(ServiceError::new(
                "PACKAGE_INSTALL_LIMIT",
                "Batch exceeded 30 minutes",
            ));
        }
        progress(PackageBatchProgress {
            package_index: index + 1,
            package_count: count,
            package: action.package.clone(),
            stream: "status".into(),
            text: String::new(),
            truncated: false,
        });
        let remaining_time = Duration::from_secs(30 * 60).saturating_sub(started.elapsed());
        install_package_with_progress_until(
            action,
            approved,
            cancellation,
            remaining_time.min(Duration::from_secs(10 * 60)),
            |chunk| {
                let remaining = (8 * 1024 * 1024usize).saturating_sub(total_log);
                let kept = chunk.text.len().min(remaining);
                if kept > 0 || (remaining > 0 && chunk.truncated) {
                    let text = String::from_utf8_lossy(&chunk.text.as_bytes()[..kept]).into_owned();
                    total_log += kept;
                    progress(PackageBatchProgress {
                        package_index: index + 1,
                        package_count: count,
                        package: chunk.package,
                        stream: chunk.stream,
                        text,
                        truncated: chunk.truncated || kept < chunk.text.len(),
                    });
                }
            },
        )?;
        installed.push(action.package.clone());
    }
    Ok(installed)
}

fn read_package_output(
    mut reader: impl Read,
    stream: &'static str,
    sender: SyncSender<(String, String, bool)>,
) -> Vec<u8> {
    let mut retained = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut warned = false;
    while let Ok(count) = reader.read(&mut buffer) {
        if count == 0 {
            break;
        }
        let keep = count.min((4 * 1024 * 1024usize).saturating_sub(retained.len()));
        if keep > 0 {
            retained.extend_from_slice(&buffer[..keep]);
            if sender
                .send((
                    stream.into(),
                    String::from_utf8_lossy(&buffer[..keep]).into_owned(),
                    false,
                ))
                .is_err()
            {
                break;
            }
        }
        if keep < count && !warned {
            if sender
                .send((
                    stream.into(),
                    "[package installation log truncated after 4 MiB]\n".into(),
                    true,
                ))
                .is_err()
            {
                break;
            }
            warned = true;
        }
    }
    retained
}

pub fn install_package_with_progress(
    action: &PackageAction,
    approved: bool,
    cancellation: &PackageInstallCancellation,
    progress: impl FnMut(PackageInstallProgress),
) -> Result<String, ServiceError> {
    install_package_with_progress_until(
        action,
        approved,
        cancellation,
        Duration::from_secs(10 * 60),
        progress,
    )
}

fn install_package_with_progress_until(
    action: &PackageAction,
    approved: bool,
    cancellation: &PackageInstallCancellation,
    timeout: Duration,
    mut progress: impl FnMut(PackageInstallProgress),
) -> Result<String, ServiceError> {
    if action.command.is_empty() || (action.requires_confirmation && !approved) {
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_DENIED",
            action.manual_instruction.clone(),
        ));
    }
    if cancellation.is_cancelled() {
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_CANCELED",
            "Package installation canceled",
        ));
    }
    let mut command = hidden_command(&action.command[0]);
    command
        .args(&action.command[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command
            .creation_flags(0x08000000 | windows_sys::Win32::System::Threading::CREATE_SUSPENDED);
    }
    let mut child = command
        .spawn()
        .map_err(|e| ServiceError::new("PACKAGE_INSTALL_FAILED", e.to_string()))?;
    #[cfg(windows)]
    let mut job = match WindowsToolJob::attach(&child) {
        Ok(job) => Some(job),
        Err(error) => {
            terminate_tree(&mut child);
            let _ = child.wait();
            return Err(ServiceError::new(
                "PACKAGE_INSTALL_FAILED",
                error.to_string(),
            ));
        }
    };
    #[cfg(windows)]
    if let Err(error) = resume_suspended_child(&child) {
        job.take();
        terminate_tree(&mut child);
        let _ = child.wait();
        return Err(ServiceError::new(
            "PACKAGE_INSTALL_FAILED",
            error.to_string(),
        ));
    }
    let (sender, receiver) = mpsc::sync_channel(32);
    let stdout_sender = sender.clone();
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let out_reader = thread::spawn(move || read_package_output(stdout, "stdout", stdout_sender));
    let err_reader = thread::spawn(move || read_package_output(stderr, "stderr", sender));
    let mut status = None;
    let mut canceled = false;
    let mut timed_out = false;
    let started = Instant::now();
    loop {
        if cancellation.is_cancelled() && !canceled {
            #[cfg(windows)]
            job.take();
            terminate_tree(&mut child);
            canceled = true;
        }
        if started.elapsed() >= timeout && !timed_out {
            #[cfg(windows)]
            job.take();
            terminate_tree(&mut child);
            timed_out = true;
        }
        if status.is_none() {
            status = match child.try_wait() {
                Ok(status) => status,
                Err(error) => {
                    #[cfg(windows)]
                    job.take();
                    terminate_tree(&mut child);
                    let _ = child.wait();
                    return Err(ServiceError::new(
                        "PACKAGE_INSTALL_FAILED",
                        error.to_string(),
                    ));
                }
            };
        }
        match receiver.recv_timeout(Duration::from_millis(20)) {
            Ok((stream, text, truncated)) => progress(PackageInstallProgress {
                package: action.package.clone(),
                stream,
                text,
                truncated,
            }),
            Err(mpsc::RecvTimeoutError::Disconnected) if status.is_some() => break,
            Err(_) => {}
        }
    }
    let out = out_reader.join().unwrap_or_default();
    let err = err_reader.join().unwrap_or_default();
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&out),
        String::from_utf8_lossy(&err)
    );
    if timed_out {
        Err(ServiceError::new(
            "PACKAGE_INSTALL_LIMIT",
            format!(
                "Package installation exceeded {} seconds",
                timeout.as_secs()
            ),
        ))
    } else if canceled {
        Err(ServiceError::new("PACKAGE_INSTALL_CANCELED", log))
    } else if status.is_some_and(|status| status.success()) {
        Ok(log)
    } else {
        Err(ServiceError::new(
            "PACKAGE_INSTALL_FAILED",
            format!("{log}\n{}", action.manual_instruction),
        ))
    }
}

pub fn install_package(action: &PackageAction, approved: bool) -> Result<String, ServiceError> {
    install_package_with_progress(
        action,
        approved,
        &PackageInstallCancellation::default(),
        |_| {},
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncPoint {
    pub file: String,
    pub line: u32,
    pub column: u32,
    pub page: u32,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug)]
struct BoundedToolOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

struct ToolErrorCodes {
    failed: &'static str,
    timeout: &'static str,
    input_limit: &'static str,
    output_limit: &'static str,
}

const SYNCTEX_CODES: ToolErrorCodes = ToolErrorCodes {
    failed: "SYNCTEX_FAILED",
    timeout: "SYNCTEX_TIMEOUT",
    input_limit: "SYNCTEX_INPUT_LIMIT",
    output_limit: "SYNCTEX_OUTPUT_LIMIT",
};
const FORMAT_CODES: ToolErrorCodes = ToolErrorCodes {
    failed: "FORMAT_FAILED",
    timeout: "FORMAT_TIMEOUT",
    input_limit: "FORMAT_INPUT_LIMIT",
    output_limit: "FORMAT_OUTPUT_LIMIT",
};
const PACKAGE_PROBE_CODES: ToolErrorCodes = ToolErrorCodes {
    failed: "PACKAGE_PROBE_FAILED",
    timeout: "PACKAGE_PROBE_FAILED",
    input_limit: "PACKAGE_PROBE_FAILED",
    output_limit: "PACKAGE_PROBE_FAILED",
};
const DISTRIBUTION_PROBE_CODES: ToolErrorCodes = ToolErrorCodes {
    failed: "TOOL_PROBE_FAILED",
    timeout: "TOOL_PROBE_FAILED",
    input_limit: "TOOL_PROBE_FAILED",
    output_limit: "TOOL_PROBE_FAILED",
};

#[cfg(windows)]
pub(crate) struct WindowsToolJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl WindowsToolJob {
    pub(crate) fn spawn(command: &mut Command) -> std::io::Result<(std::process::Child, Self)> {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};

        let mut child = command
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
            .spawn()?;
        let job = Self::attach(&child).and_then(|job| {
            resume_suspended_child(&child)?;
            Ok(job)
        });
        match job {
            Ok(job) => Ok((child, job)),
            Err(error) => {
                let _ = child.kill();
                Err(error)
            }
        }
    }

    fn attach(child: &std::process::Child) -> std::io::Result<Self> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let job = OwnedHandle::from_raw_handle(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            );
            if configured == 0
                || AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) == 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Self(job))
        }
    }

    pub(crate) fn terminate_and_wait(&self, timeout: Duration) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
            System::{
                JobObjects::{
                    JobObjectBasicAccountingInformation, QueryInformationJobObject,
                    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
                },
                Threading::WaitForSingleObject,
            },
        };
        let job = self.0.as_raw_handle();
        let processes = self.process_handles();
        if unsafe { TerminateJobObject(job, 1) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let deadline = Instant::now() + timeout;
        let timed_out = || {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Child processes did not stop before the timeout",
            )
        };
        // Job accounting can reach zero before a terminating process releases its files.
        for process in processes? {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let milliseconds = remaining.as_millis().min(u32::MAX as u128 - 1) as u32;
            match unsafe { WaitForSingleObject(process.as_raw_handle(), milliseconds) } {
                WAIT_OBJECT_0 => {}
                WAIT_TIMEOUT => return Err(timed_out()),
                _ => return Err(std::io::Error::last_os_error()),
            }
        }
        loop {
            let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // Termination is requested for the job, including descendants whose parent has exited.
            let queried = unsafe {
                QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    std::mem::size_of_val(&accounting) as u32,
                    std::ptr::null_mut(),
                )
            };
            if queried == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if accounting.ActiveProcesses == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(timed_out());
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn process_handles(&self) -> std::io::Result<Vec<std::os::windows::io::OwnedHandle>> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{
            Foundation::ERROR_INVALID_PARAMETER,
            System::{
                JobObjects::{
                    IsProcessInJob, JobObjectBasicProcessIdList, QueryInformationJobObject,
                },
                Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE},
            },
        };
        // The native list has a variable-length array of pointer-sized process IDs.
        #[repr(C)]
        struct JobProcessIds {
            assigned: u32,
            count: u32,
            ids: [usize; 128],
        }
        let mut list = JobProcessIds {
            assigned: 0,
            count: 0,
            ids: [0; 128],
        };
        let job = self.0.as_raw_handle();
        if unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicProcessIdList,
                (&mut list as *mut JobProcessIds).cast(),
                std::mem::size_of_val(&list) as u32,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let count = list.count as usize;
        if count > list.ids.len() || list.count != list.assigned {
            return Err(std::io::Error::other("Incomplete child process list"));
        }
        let mut processes = Vec::with_capacity(count);
        for pid in &list.ids[..count] {
            let handle = unsafe {
                OpenProcess(
                    PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                    0,
                    *pid as u32,
                )
            };
            if handle.is_null() {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                    continue;
                }
                return Err(error);
            }
            let process = unsafe { OwnedHandle::from_raw_handle(handle) };
            let mut is_member = 0;
            if unsafe { IsProcessInJob(process.as_raw_handle(), job, &mut is_member) } == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if is_member != 0 {
                processes.push(process);
            }
        }
        Ok(processes)
    }
}

#[cfg(windows)]
fn resume_suspended_child(child: &std::process::Child) -> std::io::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
        },
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let result = (|| {
            let mut entry = THREADENTRY32 {
                dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
                ..THREADENTRY32::default()
            };
            if Thread32First(snapshot, &mut entry) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            loop {
                if entry.th32OwnerProcessID == child.id() {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if thread.is_null() {
                        return Err(std::io::Error::last_os_error());
                    }
                    let previous = ResumeThread(thread);
                    let error = std::io::Error::last_os_error();
                    CloseHandle(thread);
                    return if previous == u32::MAX {
                        Err(error)
                    } else {
                        Ok(())
                    };
                }
                if Thread32Next(snapshot, &mut entry) == 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "Suspended child thread was not found",
                    ));
                }
            }
        })();
        CloseHandle(snapshot);
        result
    }
}

fn read_tool_stream(mut reader: impl Read, overflow: Arc<AtomicBool>) -> std::io::Result<Vec<u8>> {
    const LIMIT: usize = 8 * 1024 * 1024;
    let mut output = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            return Ok(output);
        }
        if count > LIMIT.saturating_sub(output.len()) {
            overflow.store(true, Ordering::SeqCst);
            return Ok(output);
        }
        output.extend_from_slice(&buffer[..count]);
    }
}

fn run_bounded_tool(
    mut command: Command,
    input: Option<&[u8]>,
    timeout: Duration,
    codes: &ToolErrorCodes,
) -> Result<BoundedToolOutput, ServiceError> {
    if input.is_some_and(|bytes| bytes.len() > 16 * 1024 * 1024) {
        return Err(ServiceError::new(
            codes.input_limit,
            "Tool input exceeds 16 MiB",
        ));
    }
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command
            .creation_flags(0x08000000 | windows_sys::Win32::System::Threading::CREATE_SUSPENDED);
    }
    let mut child = command
        .spawn()
        .map_err(|error| ServiceError::new(codes.failed, error.to_string()))?;
    #[cfg(windows)]
    let mut job = match WindowsToolJob::attach(&child) {
        Ok(job) => Some(job),
        Err(error) => {
            terminate_tree(&mut child);
            let _ = child.wait();
            return Err(ServiceError::new(codes.failed, error.to_string()));
        }
    };
    #[cfg(windows)]
    if let Err(error) = resume_suspended_child(&child) {
        job.take();
        terminate_tree(&mut child);
        let _ = child.wait();
        return Err(ServiceError::new(codes.failed, error.to_string()));
    }
    let overflow = Arc::new(AtomicBool::new(false));
    let stdout_flag = overflow.clone();
    let stderr_flag = overflow.clone();
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let stdout_reader = thread::spawn(move || read_tool_stream(stdout, stdout_flag));
    let stderr_reader = thread::spawn(move || read_tool_stream(stderr, stderr_flag));
    let writer = input.map(|bytes| {
        use std::io::Write;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let bytes = bytes.to_vec();
        thread::spawn(move || stdin.write_all(&bytes))
    });
    let started = Instant::now();
    let status = loop {
        if overflow.load(Ordering::SeqCst) {
            #[cfg(windows)]
            job.take();
            terminate_tree(&mut child);
            let _ = child.wait();
            return Err(ServiceError::new(
                codes.output_limit,
                "Tool output exceeds 8 MiB per stream",
            ));
        }
        if started.elapsed() >= timeout {
            #[cfg(windows)]
            job.take();
            terminate_tree(&mut child);
            let _ = child.wait();
            return Err(ServiceError::new(
                codes.timeout,
                format!("Tool did not finish within {} seconds", timeout.as_secs()),
            ));
        }
        let status = match child.try_wait() {
            Ok(status) => status,
            Err(error) => {
                #[cfg(windows)]
                job.take();
                terminate_tree(&mut child);
                let _ = child.wait();
                return Err(ServiceError::new(codes.failed, error.to_string()));
            }
        };
        if let Some(status) = status {
            if stdout_reader.is_finished()
                && stderr_reader.is_finished()
                && writer.as_ref().is_none_or(thread::JoinHandle::is_finished)
            {
                break status;
            }
        }
        thread::sleep(Duration::from_millis(20));
    };
    let stdout = stdout_reader
        .join()
        .map_err(|_| ServiceError::new(codes.failed, "stdout reader panicked"))?
        .map_err(|error| ServiceError::new(codes.failed, error.to_string()))?;
    let stderr = stderr_reader
        .join()
        .map_err(|_| ServiceError::new(codes.failed, "stderr reader panicked"))?
        .map_err(|error| ServiceError::new(codes.failed, error.to_string()))?;
    if let Some(writer) = writer {
        let written = writer
            .join()
            .map_err(|_| ServiceError::new(codes.failed, "stdin writer panicked"))?;
        if status.success() {
            written.map_err(|error| ServiceError::new(codes.failed, error.to_string()))?;
        }
    }
    Ok(BoundedToolOutput {
        status,
        stdout,
        stderr,
    })
}

pub fn synctex_forward(
    distribution: &Distribution,
    pdf: &Path,
    source: &Path,
    line: u32,
    column: u32,
) -> Result<Vec<SyncPoint>, ServiceError> {
    let mut last = Vec::new();
    for input in [
        source.to_path_buf(),
        short_windows_path(source),
        source.file_name().map(PathBuf::from).unwrap_or_default(),
    ] {
        let mut command = hidden_command(distribution.program("synctex")?);
        command.args([
            "view",
            "-i",
            &format!("{line}:{column}:{}", input.display()),
            "-o",
            &pdf.display().to_string(),
        ]);
        let output = run_bounded_tool(command, None, Duration::from_secs(15), &SYNCTEX_CODES)?;
        let response = if !output.status.success() && output.stdout.is_empty() {
            &output.stderr
        } else {
            &output.stdout
        };
        let points = parse_synctex(response, source, output.status.success())?;
        if !points.is_empty() {
            return Ok(points);
        }
        last = points;
    }
    Ok(last)
}
pub fn synctex_inverse(
    distribution: &Distribution,
    pdf: &Path,
    page: u32,
    x: f64,
    y: f64,
) -> Result<Vec<SyncPoint>, ServiceError> {
    let mut command = hidden_command(distribution.program("synctex")?);
    command.args(["edit", "-o", &format!("{page}:{x}:{y}:{}", pdf.display())]);
    let output = run_bounded_tool(command, None, Duration::from_secs(15), &SYNCTEX_CODES)?;
    let response = if !output.status.success() && output.stdout.is_empty() {
        &output.stderr
    } else {
        &output.stdout
    };
    parse_synctex(response, Path::new(""), output.status.success())
}
fn parse_synctex(
    bytes: &[u8],
    source: &Path,
    success: bool,
) -> Result<Vec<SyncPoint>, ServiceError> {
    let text = String::from_utf8_lossy(bytes);
    if !success {
        return Err(ServiceError::new("SYNCTEX_FAILED", text.to_string()));
    }
    let mut current = SyncPoint {
        file: source.display().to_string(),
        line: 0,
        column: 0,
        page: 0,
        x: 0.0,
        y: 0.0,
    };
    let mut points = Vec::new();
    let mut explicit_x = false;
    let mut explicit_y = false;
    for line in text.lines() {
        if line.starts_with("SyncTeX result begin") {
            current = SyncPoint {
                file: source.display().to_string(),
                line: 0,
                column: 0,
                page: 0,
                x: 0.0,
                y: 0.0,
            };
            explicit_x = false;
            explicit_y = false;
        }
        if let Some((key, value)) = line.split_once(':') {
            if (key == "Page" && current.page != 0)
                || (key == "Input" && !current.file.is_empty() && current.line != 0)
            {
                points.push(current.clone());
                current.page = 0;
                current.line = 0;
                current.column = 0;
                current.x = 0.0;
                current.y = 0.0;
                explicit_x = false;
                explicit_y = false;
            }
            match key {
                "Input" => current.file = value.into(),
                "Line" => current.line = value.parse().unwrap_or(0),
                "Column" => current.column = value.parse().unwrap_or(0),
                "Page" => current.page = value.parse().unwrap_or(0),
                "x" => {
                    if let Ok(x) = value.parse() {
                        current.x = x;
                        explicit_x = true;
                    }
                }
                "y" => {
                    if let Ok(y) = value.parse() {
                        current.y = y;
                        explicit_y = true;
                    }
                }
                "h" if !explicit_x => current.x = value.parse().unwrap_or(0.0),
                "v" if !explicit_y => current.y = value.parse().unwrap_or(0.0),
                _ => {}
            }
        }
        if line.starts_with("SyncTeX result end") && (current.page != 0 || current.line != 0) {
            points.push(current.clone());
        }
    }
    Ok(points)
}

#[cfg(test)]
mod synctex_coordinate_tests {
    use super::*;

    #[test]
    fn forward_points_prefer_explicit_coordinates_to_box_origin() {
        let output = b"SyncTeX result begin\nPage:1\nx:81.5\ny:92.5\nh:12\nv:34\nPage:2\nh:20\nv:30\nx:40\ny:50\nPage:3\nh:60\nv:70\nSyncTeX result end\n";
        let points = parse_synctex(output, Path::new("main.tex"), true).unwrap();
        assert_eq!(points.len(), 3);
        assert_eq!((points[0].page, points[0].x, points[0].y), (1, 81.5, 92.5));
        assert_eq!((points[1].page, points[1].x, points[1].y), (2, 40.0, 50.0));
        assert_eq!((points[2].page, points[2].x, points[2].y), (3, 60.0, 70.0));
    }
}

fn short_windows_path(path: &Path) -> PathBuf {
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
        let normal = path
            .to_string_lossy()
            .strip_prefix(r"\\?\")
            .map(PathBuf::from)
            .unwrap_or_else(|| path.to_path_buf());
        let wide: Vec<u16> = normal.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut buffer = vec![0u16; 32768];
        let count =
            unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
                as usize;
        if count > 0 && count < buffer.len() {
            return PathBuf::from(OsString::from_wide(&buffer[..count]));
        }
    }
    path.to_path_buf()
}

fn missing_perl_module(stderr: &str) -> Option<String> {
    stderr.lines().find_map(|line| {
        let (path, _) = line
            .trim()
            .strip_prefix("Can't locate ")?
            .split_once(" in @INC")?;
        let name = path.strip_suffix(".pm")?;
        if name.len() > 256
            || !name.split('/').all(|part| {
                part.as_bytes()
                    .first()
                    .is_some_and(|first| first.is_ascii_alphabetic() || *first == b'_')
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            })
        {
            return None;
        }
        Some(name.replace('/', "::"))
    })
}

fn formatter_result(output: BoundedToolOutput, text: &str) -> Result<String, ServiceError> {
    if output.status.success() {
        let formatted = String::from_utf8(output.stdout).map_err(|_| {
            ServiceError::new("FORMAT_FAILED", "latexindent returned invalid UTF-8")
        })?;
        if formatted.trim().is_empty() && !text.trim().is_empty() {
            return Err(ServiceError::new(
                "FORMAT_FAILED",
                "latexindent returned no text",
            ));
        }
        return Ok(formatted);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if let Some(module) = missing_perl_module(&stderr) {
        return Err(ServiceError::new("FORMAT_PERL_MODULE_MISSING", module));
    }
    // Some MiKTeX versions send the launcher error to stdout.
    if crate::build::missing_miktex_script_perl(&stderr, "latexindent")
        || crate::build::missing_miktex_script_perl(
            &String::from_utf8_lossy(&output.stdout),
            "latexindent",
        )
    {
        return Err(ServiceError::new(
            "FORMAT_PERL_MISSING",
            "MiKTeX requires Perl for latexindent",
        ));
    }
    let detail = stderr.trim();
    Err(ServiceError::new(
        "FORMAT_FAILED",
        if detail.is_empty() {
            format!("latexindent exited with {}", output.status)
        } else {
            detail.chars().take(4096).collect()
        },
    ))
}

fn run_formatter(
    mut command: Command,
    text: &str,
    timeout: Duration,
) -> Result<String, ServiceError> {
    let log = if cfg!(windows) {
        "-g=NUL"
    } else {
        "-g=/dev/null"
    };
    command.args(["-", "-l=", "-m", log]);
    let output = run_bounded_tool(command, Some(text.as_bytes()), timeout, &FORMAT_CODES)?;
    formatter_result(output, text)
}

pub fn format_latex(
    distribution: &Distribution,
    workspace: &Path,
    text: &str,
) -> Result<String, ServiceError> {
    const TIMEOUT: Duration = Duration::from_secs(45);
    let formatter = distribution.program("latexindent")?;
    #[cfg(windows)]
    if distribution.kind == DistributionKind::Miktex {
        let started = Instant::now();
        let inherited = std::env::var_os("PATH");
        let default_paths = crate::build::build_path_entries(
            distribution,
            workspace,
            false,
            false,
            inherited.as_deref(),
            Vec::new,
        );
        let run = |preferred: Option<&Path>| {
            let timeout = TIMEOUT.saturating_sub(started.elapsed());
            if timeout.is_zero() {
                return Err(ServiceError::new(
                    "FORMAT_TIMEOUT",
                    "latexindent exceeded 45 seconds",
                ));
            }
            let path = std::env::join_paths(
                preferred
                    .into_iter()
                    .chain(default_paths.iter().map(PathBuf::as_path)),
            )
            .map_err(|error| ServiceError::new("FORMAT_FAILED", error.to_string()))?;
            let mut command = hidden_command(formatter);
            command
                .env("PATH", path)
                .env("NoDefaultCurrentDirectoryInExePath", "1");
            run_formatter(command, text, timeout)
        };
        let perl_failure = |error: &ServiceError| {
            matches!(
                error.code.as_str(),
                "FORMAT_PERL_MISSING" | "FORMAT_PERL_MODULE_MISSING"
            )
        };
        let mut failure = match run(None) {
            Err(error) if perl_failure(&error) => error,
            result => return result,
        };
        for path in
            crate::build::alternate_perl_directories(distribution, workspace, &default_paths)
        {
            match run(Some(&path)) {
                Err(error) if perl_failure(&error) => {
                    if failure.code == "FORMAT_PERL_MISSING" {
                        failure = error;
                    }
                }
                result => return result,
            }
        }
        return Err(failure);
    }
    #[cfg(not(windows))]
    let _ = workspace;
    run_formatter(hidden_command(formatter), text, TIMEOUT)
}

#[cfg(test)]
mod formatter_tests {
    use super::missing_perl_module;

    #[test]
    fn extracts_only_a_valid_perl_module_name_from_stderr() {
        assert_eq!(
            missing_perl_module("perl: warning: Setting locale failed.\nCan't locate YAML/Tiny.pm in @INC (you may need to install the YAML::Tiny module) (@INC entries checked: C:/Example)"),
            Some("YAML::Tiny".into())
        );
        for unrelated in [
            "Can't locate C:/Private/Tool.pm in @INC",
            "Can't locate ./Tool.pm in @INC",
            "Can't locate YAML//Tiny.pm in @INC",
            "Can't locate latexindent.yaml in @INC",
            "Can't locate YAML/Tiny.pm in local settings",
        ] {
            assert_eq!(missing_perl_module(unrelated), None);
        }
    }
}

#[cfg(all(test, windows))]
mod bounded_tool_tests {
    use super::*;

    #[test]
    fn hung_stdin_and_nested_child_time_out_without_orphan() {
        let dir = tempfile::tempdir().unwrap();
        let child_script = dir.path().join("child.ps1");
        let parent_script = dir.path().join("parent.ps1");
        let marker = dir.path().join("orphan.txt");
        let child_text = format!(
            "Start-Sleep -Seconds 3; [IO.File]::WriteAllText('{}', 'orphan')",
            marker.display().to_string().replace("'", "''")
        );
        fs::write(&child_script, child_text).unwrap();
        fs::write(
            &parent_script,
            format!(
                "& pwsh -NoProfile -File '{}'",
                child_script.display().to_string().replace("'", "''")
            ),
        )
        .unwrap();
        let mut command = hidden_command("pwsh");
        command.args(["-NoProfile", "-File", parent_script.to_str().unwrap()]);
        let started = Instant::now();
        let input = vec![b'x'; 8 * 1024 * 1024];
        let error = run_bounded_tool(
            command,
            Some(&input),
            Duration::from_millis(800),
            &FORMAT_CODES,
        )
        .unwrap_err();
        assert_eq!(error.code, "FORMAT_TIMEOUT");
        assert!(started.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_secs(4));
        assert!(!marker.exists(), "Timed-out nested process survived");
    }

    #[test]
    fn exited_parent_cannot_leave_inherited_pipe_descendant() {
        let dir = tempfile::tempdir().unwrap();
        let child_script = dir.path().join("descendant.ps1");
        let parent_script = dir.path().join("launcher.ps1");
        let marker = dir.path().join("orphan-after-parent-exit.txt");
        fs::write(
            &child_script,
            format!(
                "[Console]::Out.WriteLine('descendant started'); Start-Sleep -Seconds 3; [IO.File]::WriteAllText('{}', 'orphan')",
                marker.display().to_string().replace("'", "''")
            ),
        )
        .unwrap();
        fs::write(
            &parent_script,
            format!(
                "$start = [Diagnostics.ProcessStartInfo]::new(); $start.FileName = 'pwsh'; $start.UseShellExecute = $false; $start.ArgumentList.Add('-NoProfile'); $start.ArgumentList.Add('-File'); $start.ArgumentList.Add('{}'); [Diagnostics.Process]::Start($start) | Out-Null; Stop-Process -Id $PID -Force",
                child_script.display().to_string().replace("'", "''")
            ),
        )
        .unwrap();
        let mut command = hidden_command("pwsh");
        command.args(["-NoProfile", "-File", parent_script.to_str().unwrap()]);
        let started = Instant::now();
        let error = run_bounded_tool(command, None, Duration::from_millis(900), &SYNCTEX_CODES)
            .unwrap_err();
        assert_eq!(error.code, "SYNCTEX_TIMEOUT");
        assert!(started.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_secs(4));
        assert!(!marker.exists(), "Descendant survived exited parent");
    }

    #[test]
    fn installer_timeout_kills_pipe_holding_descendant_after_parent_exits() {
        let dir = tempfile::tempdir().unwrap();
        let child_script = dir.path().join("installer-descendant.ps1");
        let parent_script = dir.path().join("installer-launcher.ps1");
        let marker = dir.path().join("installer-orphan.txt");
        fs::write(
            &child_script,
            format!(
                "[Console]::Out.WriteLine('descendant started'); Start-Sleep -Seconds 3; [IO.File]::WriteAllText('{}', 'orphan')",
                marker.display().to_string().replace("'", "''")
            ),
        )
        .unwrap();
        fs::write(
            &parent_script,
            format!(
                "$start = [Diagnostics.ProcessStartInfo]::new(); $start.FileName = 'pwsh'; $start.UseShellExecute = $false; $start.ArgumentList.Add('-NoProfile'); $start.ArgumentList.Add('-File'); $start.ArgumentList.Add('{}'); [Diagnostics.Process]::Start($start) | Out-Null; Stop-Process -Id $PID -Force",
                child_script.display().to_string().replace("'", "''")
            ),
        )
        .unwrap();
        let action = PackageAction {
            package: "fixture".into(),
            command: vec![
                "pwsh".into(),
                "-NoProfile".into(),
                "-File".into(),
                parent_script.display().to_string(),
            ],
            requires_confirmation: true,
            manual_instruction: "manual installation".into(),
        };
        let started = Instant::now();
        let error = install_package_with_progress_until(
            &action,
            true,
            &PackageInstallCancellation::default(),
            Duration::from_millis(900),
            |_| {},
        )
        .unwrap_err();
        assert_eq!(error.code, "PACKAGE_INSTALL_LIMIT");
        assert!(started.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_secs(4));
        assert!(!marker.exists(), "Installer descendant survived timeout");
    }

    #[test]
    fn flooded_output_is_bounded_and_terminates() {
        let mut command = hidden_command("pwsh");
        command.args([
            "-NoProfile",
            "-Command",
            "[Console]::Out.Write('x' * 10000000); Start-Sleep -Seconds 5",
        ]);
        let started = Instant::now();
        let error =
            run_bounded_tool(command, None, Duration::from_secs(5), &SYNCTEX_CODES).unwrap_err();
        assert_eq!(error.code, "SYNCTEX_OUTPUT_LIMIT");
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
