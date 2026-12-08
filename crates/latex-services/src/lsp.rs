#[cfg(windows)]
use crate::tools::WindowsToolJob;
use crate::{
    grammar_latex::{ltex_latex_text, MaskedSpan},
    ServiceError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LanguageServer {
    Texlab,
    LtexPlus,
}

/// Owns a local LSP child. The host forwards typed editor messages and merges diagnostics.
pub struct LspSupervisor {
    kind: LanguageServer,
    executable: PathBuf,
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<WindowsToolJob>,
    incoming: Option<Receiver<Result<Value, ServiceError>>>,
    outgoing: Option<SyncSender<Vec<u8>>>,
    outbound_pending: Arc<Mutex<VecDeque<Instant>>>,
    outbound_failed: Arc<AtomicBool>,
    stderr: Arc<Mutex<Vec<u8>>>,
}
impl LspSupervisor {
    pub fn new(kind: LanguageServer, executable: impl AsRef<Path>) -> Self {
        Self {
            kind,
            executable: executable.as_ref().to_owned(),
            child: None,
            #[cfg(windows)]
            job: None,
            incoming: None,
            outgoing: None,
            outbound_pending: Arc::new(Mutex::new(VecDeque::new())),
            outbound_failed: Arc::new(AtomicBool::new(false)),
            stderr: Arc::new(Mutex::new(Vec::new())),
        }
    }
    pub fn kind(&self) -> LanguageServer {
        self.kind
    }
    pub fn start(&mut self) -> Result<(), ServiceError> {
        self.shutdown_checked()?;
        self.stderr.lock().unwrap().clear();
        let mut command = Command::new(&self.executable);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if self.kind == LanguageServer::LtexPlus {
            // Let the bundled launcher select its own Java runtime.
            command.env_remove("JAVA_HOME").env_remove("JAVACMD");
        }
        #[cfg(windows)]
        let (mut child, job) = WindowsToolJob::spawn(&mut command)
            .map_err(|e| ServiceError::new("LSP_UNAVAILABLE", e.to_string()))?;
        #[cfg(not(windows))]
        let mut child = command
            .spawn()
            .map_err(|e| ServiceError::new("LSP_UNAVAILABLE", e.to_string()))?;
        let mut stdin = child.stdin.take().unwrap();
        let (out_tx, out_rx) = mpsc::sync_channel::<Vec<u8>>(4);
        self.outbound_pending = Arc::new(Mutex::new(VecDeque::new()));
        self.outbound_failed = Arc::new(AtomicBool::new(false));
        let pending = self.outbound_pending.clone();
        let failed = self.outbound_failed.clone();
        thread::spawn(move || {
            while let Ok(frame) = out_rx.recv() {
                if stdin.write_all(&frame).and_then(|_| stdin.flush()).is_err() {
                    failed.store(true, Ordering::SeqCst);
                    break;
                }
                pending.lock().unwrap().pop_front();
            }
        });
        let stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let diagnostic_buffer = self.stderr.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut buffer = diagnostic_buffer.lock().unwrap();
                if buffer.len() < 64 * 1024 {
                    let count = n.min(64 * 1024 - buffer.len());
                    buffer.extend_from_slice(&chunk[..count]);
                }
            }
        });
        let (tx, rx) = mpsc::sync_channel(256);
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut length = None;
                let mut header_bytes = 0usize;
                loop {
                    let line = match read_capped_line(&mut reader, 8192) {
                        Ok(Some(line)) => line,
                        Ok(None) => return,
                        Err(error) => {
                            let _ = tx.send(Err(error));
                            return;
                        }
                    };
                    header_bytes += line.len();
                    if header_bytes > 16 * 1024 {
                        let _ = tx.send(Err(ServiceError::new(
                            "LSP_PROTOCOL",
                            "Oversized message headers",
                        )));
                        return;
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse::<usize>().ok();
                    }
                }
                let Some(length) = length.filter(|n| *n <= 8 * 1024 * 1024) else {
                    let _ = tx.send(Err(ServiceError::new(
                        "LSP_PROTOCOL",
                        "Invalid message length",
                    )));
                    return;
                };
                let mut body = vec![0; length];
                if reader.read_exact(&mut body).is_err() {
                    return;
                }
                let parsed = serde_json::from_slice(&body)
                    .map_err(|e| ServiceError::new("LSP_PROTOCOL", e.to_string()));
                if tx.send(parsed).is_err() {
                    return;
                }
            }
        });
        self.child = Some(child);
        #[cfg(windows)]
        {
            self.job = Some(job);
        }
        self.incoming = Some(rx);
        self.outgoing = Some(out_tx);
        Ok(())
    }
    pub fn send(&mut self, message: &Value) -> Result<(), ServiceError> {
        if !self.is_alive() {
            return Err(ServiceError::new(
                "LSP_UNAVAILABLE",
                "Language server stopped; session must resynchronize",
            ));
        }
        if self.child.is_none() {
            return Err(ServiceError::new(
                "LSP_UNAVAILABLE",
                "Language server is stopped",
            ));
        }
        let bytes = serde_json::to_vec(message)
            .map_err(|e| ServiceError::new("LSP_PROTOCOL", e.to_string()))?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(ServiceError::new(
                "LSP_MESSAGE_TOO_LARGE",
                "LSP message exceeds 8 MiB",
            ));
        }
        let mut frame = format!("Content-Length: {}\r\n\r\n", bytes.len()).into_bytes();
        frame.extend_from_slice(&bytes);
        self.outbound_pending
            .lock()
            .unwrap()
            .push_back(Instant::now());
        match self
            .outgoing
            .as_ref()
            .ok_or_else(|| ServiceError::new("LSP_UNAVAILABLE", "No language server stdin"))?
            .try_send(frame)
        {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Full(_)) => {
                self.outbound_pending.lock().unwrap().pop_back();
                Err(ServiceError::new(
                    "LSP_BUSY",
                    "Language server input queue is full",
                ))
            }
            Err(mpsc::TrySendError::Disconnected(_)) => {
                self.outbound_pending.lock().unwrap().pop_back();
                Err(ServiceError::new(
                    "LSP_UNAVAILABLE",
                    "Language server input closed",
                ))
            }
        }
    }
    pub fn try_receive(&self) -> Option<Result<Value, ServiceError>> {
        self.incoming.as_ref()?.try_recv().ok()
    }
    pub fn is_alive(&mut self) -> bool {
        if self.outgoing.is_none() {
            return false;
        }
        let stalled = self.outbound_failed.load(Ordering::SeqCst)
            || self
                .outbound_pending
                .lock()
                .unwrap()
                .front()
                .is_some_and(|sent| sent.elapsed() > Duration::from_secs(3));
        if stalled {
            self.shutdown();
            return false;
        }
        let alive = self
            .child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
        if !alive {
            self.shutdown();
        }
        alive
    }
    pub fn process_id(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }
    pub fn stderr_tail(&self) -> String {
        String::from_utf8_lossy(&self.stderr.lock().unwrap()).into_owned()
    }
    pub fn shutdown(&mut self) {
        let _ = self.shutdown_checked();
    }
    fn shutdown_checked(&mut self) -> Result<(), ServiceError> {
        self.incoming = None;
        self.outgoing = None;
        self.outbound_pending.lock().unwrap().clear();
        self.stop_processes()
            .map_err(|error| ServiceError::new("LSP_UNAVAILABLE", error.to_string()))
    }

    #[cfg(windows)]
    fn stop_processes(&mut self) -> std::io::Result<()> {
        // Job accounting may retain exited processes until our process handle is closed.
        self.child = None;
        if let Some(job) = self.job.as_ref() {
            job.terminate_and_wait(Duration::from_secs(4))?;
        }
        self.job = None;
        Ok(())
    }

    #[cfg(not(windows))]
    fn stop_processes(&mut self) -> std::io::Result<()> {
        if let Some(child) = self.child.as_mut() {
            if child.try_wait()?.is_none() {
                child.kill()?;
            }
            let deadline = Instant::now() + Duration::from_secs(4);
            while child.try_wait()?.is_none() {
                if Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "Language server did not stop before the timeout",
                    ));
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
        self.child = None;
        Ok(())
    }
}
fn read_capped_line(
    reader: &mut impl BufRead,
    limit: usize,
) -> Result<Option<String>, ServiceError> {
    let mut bytes = Vec::new();
    loop {
        let mut one = [0u8; 1];
        match reader.read(&mut one) {
            Ok(0) if bytes.is_empty() => return Ok(None),
            Ok(0) => return Err(ServiceError::new("LSP_PROTOCOL", "Truncated header")),
            Err(e) => return Err(e.into()),
            Ok(_) => {}
        }
        bytes.push(one[0]);
        if bytes.len() > limit {
            return Err(ServiceError::new("LSP_PROTOCOL", "Oversized header"));
        }
        if one[0] == b'\n' {
            return String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| ServiceError::new("LSP_PROTOCOL", e.to_string()));
        }
    }
}
impl Drop for LspSupervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(all(test, windows))]
mod windows_supervision_tests {
    use super::*;
    use std::fs::{self, File};

    #[test]
    fn shutdown_releases_descendant_file_lock_after_launcher_exits() {
        let workspace = tempfile::tempdir().unwrap();
        let launcher = workspace.path().join("launcher.bat");
        let runtime_file = workspace.path().join("runtime.dll");
        let marker = workspace.path().join("locked");
        fs::write(&runtime_file, b"fixture").unwrap();
        let quoted = |path: &Path| {
            path.to_string_lossy()
                .replace('%', "%%")
                .replace('\'', "''")
        };
        fs::write(
            &launcher,
            format!(
                "@echo off\r\nstart \"\" /b powershell.exe -NoProfile -NonInteractive -Command \"$file = [IO.File]::Open('{}', 'Open', 'Read', 'None'); [IO.File]::WriteAllText('{}', 'ready'); Start-Sleep -Seconds 30; $file.Dispose()\"\r\nexit /b 0\r\n",
                quoted(&runtime_file),
                quoted(&marker),
            ),
        )
        .unwrap();

        let mut supervisor = LspSupervisor::new(LanguageServer::LtexPlus, &launcher);
        supervisor.start().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !marker.exists()
            || supervisor
                .child
                .as_mut()
                .unwrap()
                .try_wait()
                .unwrap()
                .is_none()
        {
            assert!(
                Instant::now() < deadline,
                "Fixture did not lock the runtime and exit its launcher: {}",
                supervisor.stderr_tail(),
            );
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            File::open(&runtime_file).unwrap_err().raw_os_error(),
            Some(windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION as i32),
        );

        supervisor.shutdown_checked().unwrap();
        File::open(&runtime_file)
            .expect("The descendant must release the file before shutdown returns");
    }
}

pub fn merge_diagnostics(messages: &[(LanguageServer, Value)]) -> Vec<Value> {
    messages
        .iter()
        .filter_map(|(source, message)| {
            if message.get("method")?.as_str()? != "textDocument/publishDiagnostics" {
                return None;
            }
            let mut params = message.get("params")?.clone();
            if let Some(diags) = params.get_mut("diagnostics").and_then(Value::as_array_mut) {
                for diag in diags {
                    diag["source"] = Value::String(
                        match source {
                            LanguageServer::Texlab => "texlab",
                            LanguageServer::LtexPlus => "ltex",
                        }
                        .into(),
                    );
                }
            }
            Some(params)
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LspEvent {
    Ready,
    Restarted,
    Response {
        id: u64,
        method: String,
        result: Option<Value>,
        error: Option<Value>,
    },
    Diagnostics {
        uri: String,
        diagnostics: Vec<Value>,
    },
    ServerNotification {
        method: String,
        params: Value,
    },
}
struct OpenDocument {
    uri: String,
    language_id: String,
    text: String,
    masked_ranges: Vec<MaskedSpan>,
    version: i64,
}

/// Project-scoped LSP session with document replay after a child crash.
pub struct LspSession {
    supervisor: LspSupervisor,
    workspace: PathBuf,
    next_id: u64,
    initializing: Option<u64>,
    ready: bool,
    pending: HashMap<u64, String>,
    documents: HashMap<PathBuf, OpenDocument>,
    replay_pending: VecDeque<PathBuf>,
    sent_versions: HashMap<PathBuf, i64>,
    pending_closes: VecDeque<String>,
    language: Option<String>,
    dictionary: HashMap<String, Vec<String>>,
    restart_attempts: u32,
    next_restart: Instant,
    ready_since: Option<Instant>,
}
impl LspSession {
    pub fn new(
        kind: LanguageServer,
        executable: impl AsRef<Path>,
        workspace: impl AsRef<Path>,
    ) -> Result<Self, ServiceError> {
        let workspace = workspace.as_ref().canonicalize()?;
        if !workspace.is_dir() {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                "LSP workspace is not a directory",
            ));
        }
        Ok(Self {
            supervisor: LspSupervisor::new(kind, executable),
            workspace,
            next_id: 1,
            initializing: None,
            ready: false,
            pending: HashMap::new(),
            documents: HashMap::new(),
            replay_pending: VecDeque::new(),
            sent_versions: HashMap::new(),
            pending_closes: VecDeque::new(),
            language: None,
            dictionary: HashMap::new(),
            restart_attempts: 0,
            next_restart: Instant::now(),
            ready_since: None,
        })
    }
    pub fn start(&mut self) -> Result<(), ServiceError> {
        self.restart_attempts = 0;
        self.next_restart = Instant::now();
        self.start_child()
    }
    fn start_child(&mut self) -> Result<(), ServiceError> {
        self.supervisor.start()?;
        self.ready = false;
        self.ready_since = None;
        self.pending.clear();
        self.sent_versions.clear();
        self.replay_pending.clear();
        self.pending_closes.clear();
        let id = self.next_id;
        self.next_id += 1;
        self.initializing = Some(id);
        self.supervisor.send(&json!({"jsonrpc":"2.0","id":id,"method":"initialize","params":{"processId":null,"rootUri":path_uri(&self.workspace),"capabilities":{"textDocument":{"publishDiagnostics":{},"completion":{"completionItem":{"snippetSupport":true,"insertReplaceSupport":true}},"documentSymbol":{"hierarchicalDocumentSymbolSupport":true}}}}}))
    }
    pub fn did_open(
        &mut self,
        relative_path: &Path,
        language_id: &str,
        text: &str,
        version: i64,
    ) -> Result<(), ServiceError> {
        validate_document_size(text)?;
        if !matches!(language_id, "latex" | "bibtex" | "tex" | "plaintext") {
            return Err(ServiceError::new("LSP_LANGUAGE_INVALID", language_id));
        }
        let absolute = self.resolve(relative_path)?;
        let (text, masked_ranges) =
            language_service_text(self.supervisor.kind(), language_id, text);
        let document = OpenDocument {
            uri: path_uri(&absolute),
            language_id: language_id.into(),
            text,
            masked_ranges,
            version,
        };
        self.documents.insert(relative_path.to_owned(), document);
        if self.ready && !self.supervisor.is_alive() {
            self.ready = false;
        }
        if self.ready {
            self.queue_document(relative_path);
            self.flush_documents()?;
        }
        Ok(())
    }
    pub fn did_change(
        &mut self,
        relative_path: &Path,
        text: &str,
        version: i64,
    ) -> Result<(), ServiceError> {
        validate_document_size(text)?;
        let doc = self.documents.get_mut(relative_path).ok_or_else(|| {
            ServiceError::new("LSP_DOCUMENT_NOT_OPEN", relative_path.display().to_string())
        })?;
        if version <= doc.version {
            return Err(ServiceError::new(
                "LSP_STALE_CHANGE",
                "Document version must increase",
            ));
        }
        doc.version = version;
        (doc.text, doc.masked_ranges) =
            language_service_text(self.supervisor.kind(), &doc.language_id, text);
        if self.ready && !self.supervisor.is_alive() {
            self.ready = false;
        }
        if self.ready {
            self.queue_document(relative_path);
            self.flush_documents()?;
        }
        Ok(())
    }
    pub fn did_close(&mut self, relative_path: &Path) -> Result<(), ServiceError> {
        let doc = self.documents.remove(relative_path).ok_or_else(|| {
            ServiceError::new("LSP_DOCUMENT_NOT_OPEN", relative_path.display().to_string())
        })?;
        if self.ready && !self.supervisor.is_alive() {
            self.ready = false;
        }
        self.replay_pending.retain(|path| path != relative_path);
        if self.sent_versions.remove(relative_path).is_some() && self.ready {
            self.pending_closes.push_back(doc.uri);
            self.flush_documents()?;
        }
        Ok(())
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<u64, ServiceError> {
        if !matches!(
            method,
            "textDocument/completion"
                | "textDocument/hover"
                | "textDocument/definition"
                | "textDocument/references"
                | "textDocument/documentSymbol"
                | "textDocument/codeAction"
                | "workspace/symbol"
        ) {
            return Err(ServiceError::new("LSP_METHOD_DENIED", method));
        }
        if !self.supervisor.is_alive() {
            self.ready = false;
            return Err(ServiceError::new(
                "LSP_UNAVAILABLE",
                "Language server stopped; poll to restart and resynchronize",
            ));
        }
        if !self.ready {
            return Err(ServiceError::new(
                "LSP_UNAVAILABLE",
                "Language server is initializing",
            ));
        }
        if method.starts_with("textDocument/") {
            let uri = params
                .pointer("/textDocument/uri")
                .and_then(Value::as_str)
                .ok_or_else(|| ServiceError::new("LSP_DOCUMENT_INVALID", "Missing document URI"))?;
            if !self.documents.values().any(|doc| doc.uri == uri) {
                return Err(ServiceError::new("PATH_OUTSIDE_WORKSPACE", uri));
            }
        }
        if self.pending.len() >= 128 {
            return Err(ServiceError::new(
                "LSP_BUSY",
                "Too many pending language requests",
            ));
        }
        let id = self.next_id;
        self.next_id += 1;
        self.supervisor
            .send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        self.pending.insert(id, method.into());
        Ok(id)
    }
    /// Return the URI registered with the server for a still-authorized open document.
    pub fn document_uri(&self, relative_path: &Path) -> Result<&str, ServiceError> {
        let uri = path_uri(&self.resolve(relative_path)?);
        self.documents
            .values()
            .find(|document| document.uri == uri)
            .map(|document| document.uri.as_str())
            .ok_or_else(|| ServiceError::new("PATH_OUTSIDE_WORKSPACE", uri))
    }

    /// Prevent a document-scoped request from observing an older queued edit or replay.
    pub fn ensure_document_version(
        &self,
        relative_path: &Path,
        version: i64,
    ) -> Result<(), ServiceError> {
        let current = self.documents.get(relative_path).map(|doc| doc.version);
        let sent = self.sent_versions.get(relative_path).copied();
        if self.ready && current == Some(version) && sent == Some(version) {
            Ok(())
        } else {
            Err(ServiceError::new(
                "LSP_DOCUMENT_NOT_SYNCHRONIZED",
                "The requested document version has not been sent to the language server",
            ))
        }
    }
    pub fn poll(&mut self) -> Result<Vec<LspEvent>, ServiceError> {
        let mut events = Vec::new();
        if !self.supervisor.is_alive() {
            if self.restart_attempts >= 3 {
                return Err(ServiceError::new(
                    "LSP_UNAVAILABLE",
                    "Language server crashed repeatedly; restart manually",
                ));
            }
            if Instant::now() < self.next_restart {
                return Ok(events);
            }
            self.restart_attempts += 1;
            self.next_restart = Instant::now() + Duration::from_secs(1 << self.restart_attempts);
            self.start_child()?;
            events.push(LspEvent::Restarted);
            return Ok(events);
        }
        if self
            .ready_since
            .map(|at| at.elapsed() > Duration::from_secs(30))
            .unwrap_or(false)
        {
            self.restart_attempts = 0;
        }
        let mut consumed = 0usize;
        while consumed < 64 {
            let Some(message) = self.supervisor.try_receive() else {
                break;
            };
            consumed += 1;
            let message = message?;
            if let Some(id_value) = message.get("id") {
                if let Some(method) = message.get("method").and_then(Value::as_str) {
                    let result = match method {
                        "workspace/configuration" => {
                            let items = message
                                .pointer("/params/items")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            Value::Array(items.iter().map(|item| {
                                let section = item.get("section").and_then(Value::as_str).unwrap_or("");
                                if section == "ltex" { json!({"language":self.language.as_deref().unwrap_or("auto"),"enabled":true,"languageToolHttpServerUri":null,"dictionary":self.dictionary}) }
                                else if section == "texlab" { json!({"build":{"onSave":false,"forwardSearchAfter":false},"chktex":{"onOpenAndSave":false,"onEdit":false}}) }
                                else if section == "texlab.build" { json!({"onSave":false,"forwardSearchAfter":false}) }
                                else if section == "texlab.build.onSave" || section == "texlab.build.forwardSearchAfter" { json!(false) }
                                else if section == "ltex.language" { json!(self.language.as_deref().unwrap_or("auto")) }
                                else if section == "ltex.dictionary" { json!(self.dictionary) }
                                else if section == "ltex.languageToolHttpServerUri" { Value::Null }
                                else { json!({}) }
                            }).collect())
                        }
                        "client/registerCapability" | "window/workDoneProgress/create" => {
                            Value::Null
                        }
                        "workspace/workspaceFolders" => {
                            json!([{"uri":path_uri(&self.workspace),"name":self.workspace.file_name().and_then(|n| n.to_str()).unwrap_or("workspace")}])
                        }
                        _ => {
                            self.supervisor.send(&json!({"jsonrpc":"2.0","id":id_value,"error":{"code":-32601,"message":"Unsupported server request"}}))?;
                            continue;
                        }
                    };
                    self.supervisor
                        .send(&json!({"jsonrpc":"2.0","id":id_value,"result":result}))?;
                    continue;
                }
                let Some(id) = id_value.as_u64() else {
                    continue;
                };
                if self.initializing == Some(id) {
                    self.initializing = None;
                    if let Some(error) = message.get("error") {
                        return Err(ServiceError::new("LSP_UNAVAILABLE", error.to_string()));
                    }
                    self.supervisor
                        .send(&json!({"jsonrpc":"2.0","method":"initialized","params":{}}))?;
                    self.ready = true;
                    self.ready_since = Some(Instant::now());
                    self.send_safe_configuration()?;
                    let mut paths = self.documents.keys().cloned().collect::<Vec<_>>();
                    paths.sort();
                    self.replay_pending.extend(paths);
                    events.push(LspEvent::Ready);
                } else if let Some(method) = self.pending.remove(&id) {
                    let mut result = message.get("result").cloned();
                    if self.supervisor.kind() == LanguageServer::LtexPlus
                        && method == "textDocument/codeAction"
                    {
                        if let Some(actions) = result.as_mut().and_then(Value::as_array_mut) {
                            actions.retain(|action| !self.ltex_action_touches_code(action));
                        }
                    }
                    events.push(LspEvent::Response {
                        id,
                        method,
                        result,
                        error: message.get("error").cloned(),
                    });
                }
            } else if let Some(method) = message.get("method").and_then(Value::as_str) {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                if method == "textDocument/publishDiagnostics" {
                    let uri = params
                        .get("uri")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let mut diagnostics = params
                        .get("diagnostics")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let source = match self.supervisor.kind() {
                        LanguageServer::Texlab => "texlab",
                        LanguageServer::LtexPlus => "ltex",
                    };
                    for diagnostic in &mut diagnostics {
                        diagnostic["source"] = json!(source);
                    }
                    events.push(LspEvent::Diagnostics { uri, diagnostics });
                } else {
                    events.push(LspEvent::ServerNotification {
                        method: method.into(),
                        params,
                    });
                }
            }
        }
        self.flush_documents()?;
        Ok(events)
    }
    pub fn shutdown(&mut self) {
        let _ = self.shutdown_checked();
    }
    /// Wait for the language service to stop while retaining the document replay cache.
    pub fn shutdown_checked(&mut self) -> Result<(), ServiceError> {
        self.ready = false;
        self.supervisor.shutdown_checked()
    }
    pub fn set_language(&mut self, language: &str) -> Result<(), ServiceError> {
        if !matches!(
            language,
            "auto" | "en-US" | "en-GB" | "de-DE" | "de-AT" | "de-CH"
        ) {
            return Err(ServiceError::new("LSP_LANGUAGE_INVALID", language));
        }
        self.language = if language == "auto" {
            None
        } else {
            Some(language.into())
        };
        if self.ready {
            self.send_safe_configuration()?;
        }
        Ok(())
    }
    pub fn set_dictionary(
        &mut self,
        dictionary: HashMap<String, Vec<String>>,
    ) -> Result<(), ServiceError> {
        let total: usize = dictionary.values().map(Vec::len).sum();
        if total > 5000 {
            return Err(ServiceError::new(
                "LSP_DICTIONARY_INVALID",
                "Personal dictionary exceeds 5000 words",
            ));
        }
        for (language, words) in &dictionary {
            if !matches!(
                language.as_str(),
                "en-US" | "en-GB" | "de-DE" | "de-AT" | "de-CH"
            ) {
                return Err(ServiceError::new("LSP_DICTIONARY_INVALID", language));
            }
            if words.iter().any(|word| {
                word.is_empty() || word.chars().count() > 128 || word.chars().any(char::is_control)
            }) {
                return Err(ServiceError::new(
                    "LSP_DICTIONARY_INVALID",
                    "Dictionary contains an invalid word",
                ));
            }
        }
        self.dictionary = dictionary;
        if self.ready {
            self.send_safe_configuration()?;
        }
        Ok(())
    }
    pub fn is_ready(&self) -> bool {
        self.ready
    }
    pub fn language(&self) -> &str {
        self.language.as_deref().unwrap_or("auto")
    }
    pub fn process_id(&self) -> Option<u32> {
        self.supervisor.process_id()
    }
    pub fn stderr_tail(&self) -> String {
        self.supervisor.stderr_tail()
    }
    fn ltex_action_touches_code(&self, action: &Value) -> bool {
        let unversioned = action
            .pointer("/edit/changes")
            .and_then(Value::as_object)
            .is_some_and(|changes| {
                changes
                    .iter()
                    .any(|(uri, edits)| self.ltex_edits_touch_code(uri, edits))
            });
        unversioned
            || action
                .pointer("/edit/documentChanges")
                .and_then(Value::as_array)
                .is_some_and(|changes| {
                    changes.iter().any(|change| {
                        change
                            .pointer("/textDocument/uri")
                            .and_then(Value::as_str)
                            .is_some_and(|uri| self.ltex_edits_touch_code(uri, &change["edits"]))
                    })
                })
    }

    fn ltex_edits_touch_code(&self, uri: &str, edits: &Value) -> bool {
        let Some(document) = self.documents.values().find(|doc| doc.uri == uri) else {
            return false;
        };
        let Some(edits) = edits.as_array() else {
            return false;
        };
        edits.iter().any(|edit| {
            let Some(start) = lsp_coordinates(&edit["range"]["start"]) else {
                return false;
            };
            let Some(end) = lsp_coordinates(&edit["range"]["end"]) else {
                return false;
            };
            // A grammar correction may join words separated by masked LaTeX.
            let index = document
                .masked_ranges
                .partition_point(|range| range.end <= start);
            document
                .masked_ranges
                .get(index)
                .is_some_and(|range| range.start < end)
        })
    }

    fn queue_document(&mut self, relative_path: &Path) {
        if !self.replay_pending.iter().any(|path| path == relative_path) {
            self.replay_pending.push_back(relative_path.to_owned());
        }
    }
    fn flush_documents(&mut self) -> Result<(), ServiceError> {
        if !self.ready {
            return Ok(());
        }
        while let Some(uri) = self.pending_closes.front() {
            let message = json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}});
            match self.supervisor.send(&message) {
                Ok(()) => {
                    self.pending_closes.pop_front();
                }
                Err(error) if error.code == "LSP_BUSY" => return Ok(()),
                Err(error) if error.code == "LSP_UNAVAILABLE" => {
                    self.ready = false;
                    return Ok(());
                }
                Err(error) => {
                    self.ready = false;
                    return Err(error);
                }
            }
        }
        while let Some(path) = self.replay_pending.front().cloned() {
            let Some(doc) = self.documents.get(&path) else {
                self.replay_pending.pop_front();
                continue;
            };
            let sent = self.sent_versions.get(&path).copied();
            if sent.is_some_and(|version| version >= doc.version) {
                self.replay_pending.pop_front();
                continue;
            }
            let message = if sent.is_some() {
                json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":doc.uri,"version":doc.version},"contentChanges":[{"text":doc.text}]}})
            } else {
                json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":doc.uri,"languageId":doc.language_id,"version":doc.version,"text":doc.text}}})
            };
            match self.supervisor.send(&message) {
                Ok(()) => {
                    self.sent_versions.insert(path, doc.version);
                    self.replay_pending.pop_front();
                }
                Err(error) if error.code == "LSP_BUSY" => return Ok(()),
                Err(error) if error.code == "LSP_UNAVAILABLE" => {
                    self.ready = false;
                    return Ok(());
                }
                Err(error) => {
                    self.ready = false;
                    return Err(error);
                }
            }
        }
        Ok(())
    }
    fn send_safe_configuration(&mut self) -> Result<(), ServiceError> {
        let language = self.language.as_deref().unwrap_or("auto");
        self.supervisor.send(&json!({"jsonrpc":"2.0","method":"workspace/didChangeConfiguration","params":{"settings":{"texlab":{"build":{"onSave":false,"forwardSearchAfter":false},"chktex":{"onOpenAndSave":false,"onEdit":false}},"ltex":{"language":language,"enabled":true,"languageToolHttpServerUri":null,"dictionary":self.dictionary}}}}))
    }
    fn resolve(&self, relative: &Path) -> Result<PathBuf, ServiceError> {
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
        let full = self.workspace.join(relative);
        let resolved = full.canonicalize()?;
        if !resolved.starts_with(&self.workspace) {
            return Err(ServiceError::new(
                "PATH_OUTSIDE_WORKSPACE",
                relative.display().to_string(),
            ));
        }
        Ok(resolved)
    }
}
fn language_service_text(
    server: LanguageServer,
    language_id: &str,
    text: &str,
) -> (String, Vec<MaskedSpan>) {
    if server == LanguageServer::LtexPlus && matches!(language_id, "latex" | "tex") {
        let (text, ranges) = ltex_latex_text(text);
        return (text.into_owned(), ranges);
    }
    (text.to_owned(), Vec::new())
}

fn lsp_coordinates(position: &Value) -> Option<(u32, u32)> {
    Some((
        position["line"].as_u64()?.try_into().ok()?,
        position["character"].as_u64()?.try_into().ok()?,
    ))
}

fn validate_document_size(text: &str) -> Result<(), ServiceError> {
    if text.len() > 8 * 1024 * 1024 {
        Err(ServiceError::new(
            "LSP_MESSAGE_TOO_LARGE",
            "Document exceeds 8 MiB",
        ))
    } else {
        Ok(())
    }
}
fn path_uri(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    let normal = text
        .strip_prefix(r"\\?\")
        .unwrap_or(&text)
        .replace('\\', "/");
    #[cfg(not(windows))]
    let normal = text;
    #[cfg(windows)]
    let prefix = "file:///";
    #[cfg(not(windows))]
    let prefix = "file://";
    let encoded: String = normal
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"/:-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    format!("{prefix}{encoded}")
}

#[cfg(test)]
mod grammar_code_action_tests {
    use super::*;

    #[test]
    fn refuses_grammar_edits_across_masked_code_and_keeps_prose_edits() {
        let directory = tempfile::tempdir().unwrap();
        let path = Path::new("main.tex");
        let text = r"Das \tl_new:N Beispil.";
        std::fs::write(directory.path().join(path), text).unwrap();
        let mut session =
            LspSession::new(LanguageServer::LtexPlus, "unused", directory.path()).unwrap();
        session.did_open(path, "latex", text, 1).unwrap();
        let uri = session.document_uri(path).unwrap();
        let edit = |start, end| json!({"range":{"start":{"line":0,"character":start},"end":{"line":0,"character":end}},"newText":"Beispiel"});
        let prose = edit(14, 21);
        let crossing = edit(0, 18);
        let inside = edit(10, 10);
        for unsafe_edit in [crossing, inside] {
            assert!(
                session.ltex_action_touches_code(&json!({"edit":{"changes":{uri:[unsafe_edit]}}}))
            );
        }
        assert!(session.ltex_action_touches_code(&json!({
            "edit":{"documentChanges":[{"textDocument":{"uri":uri,"version":1},"edits":[prose, edit(5, 6)]}]}
        })));
        assert!(!session.ltex_action_touches_code(&json!({
            "edit":{"documentChanges":[{"textDocument":{"uri":uri,"version":1},"edits":[prose]}]}
        })));
    }
}

#[cfg(all(test, unix))]
mod path_uri_tests {
    use super::*;

    #[test]
    fn unix_document_uri_preserves_absolute_paths_and_reserved_characters() {
        assert_eq!(
            path_uri(Path::new("/tmp/LaTeX #/draft\\notes%.tex")),
            "file:///tmp/LaTeX%20%23/draft%5Cnotes%25.tex"
        );
    }
}
