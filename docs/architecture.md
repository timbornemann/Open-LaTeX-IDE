# Application architecture

## Status and principles

This document specifies the application architecture while implementation is in progress. Accepted decisions are recorded in [the ADR index](adr/README.md); the [product specification](product.md) defines user-visible behavior.

The application has a React/TypeScript frontend in a Tauri 2 webview and a Rust backend. CodeMirror 6 owns text editing state, while shared React components own the application shell. The Rust side owns operating-system access and long-running work. There is one workspace folder per window. A process-wide single-instance handler dispatches later launches to the first process, and a serialized backend owner map focuses the existing window for the same canonical folder. All paths stored in project files are relative to that folder.

Design principles:

1. Keep typing and navigation independent of TeX, grammar, network, or build process latency.
2. Keep document content local. External update checks request metadata only; TeX package installation uses the user's chosen policy.
3. Treat the workspace as user data. Preserve original files, make destructive edits reviewable, and retain the last successful preview.
4. Use bounded, typed backend operations. The webview cannot invoke arbitrary executables or read arbitrary disk paths.
5. Keep platform-specific behavior behind backend adapters for the Windows and Linux x64 release targets.

## Runtime shape

~~~mermaid
flowchart LR
  UI["React shell and design system"]
  Editor["CodeMirror 6 editor groups"]
  Views["PDF.js / isolated HTML views"]
  Bridge["Typed Tauri command and event bridge"]
  Workspace["Rust workspace, files, index, settings"]
  Build["Rust build scheduler and toolchain adapters"]
  Services["Rust LSP, SyncTeX, Zotero, terminal, updater"]
  TeX["Installed MiKTeX or TeX Live"]
  Sidecars["Bundled TexLab and LTeX+"]

  UI --- Editor
  UI --- Views
  UI --> Bridge
  Editor --> Bridge
  Views --> Bridge
  Bridge --> Workspace
  Bridge --> Build
  Bridge --> Services
  Build --> TeX
  Services --> TeX
  Services --> Sidecars
~~~

The frontend is split into feature modules for workspace navigation, editor groups, search, previews, diagnostics, bibliography, assistants, settings, and the terminal. Shared UI primitives and tokens are specified in [the design system](design-system.md). Feature modules never call Tauri filesystem or shell plugins directly; they use a single typed application bridge.

Rust services:

| Service | Responsibility |
| --- | --- |
| Workspace and document | Open one folder, normalize paths, read/write atomically, watch external changes, track buffer revisions, restore recovery copies |
| Project index | Incrementally discover files, roots, image and bibliography links; stream search and tree results without blocking the UI |
| Build coordinator | Select toolchain/profile, coalesce and serialize requests, spawn and cancel process trees, parse logs, promote successful artifacts |
| TeX adapters | Detect MiKTeX or TeX Live/TinyTeX, inspect available programs, manage missing packages according to policy |
| Language-service supervisor | Run bundled TexLab and LTeX+ over LSP/stdio, restart on failure, merge source-tagged diagnostics |
| Preview and SyncTeX | Expose approved build artifacts; map source/PDF coordinates through the distribution's `synctex` utility |
| Local integrations | Read-only Zotero HTTP client, user-opened project terminal, signed update metadata and install flow |

## Persistence and precedence

The shareable file `.open-latex-ide/project.json` uses a versioned schema. Version 1 contains `schemaVersion`, `mainDocument`, a selected PDF engine/profile, optional `pdfEngineMode`, an HTML profile, an optional bibliography file, a document language override, custom build profiles, and an optional output-directory override. Paths are project-relative and validated when loaded. Unknown future fields are preserved when possible. An invalid file is left untouched and reported with a repair action.

After opening a workspace, the native host creates `.open-latex-ide/README.md` if it is missing. This also covers existing workspaces on their next open or automatic restoration. The README contains a short project introduction and a link to the public repository. Existing files are preserved. A workspace can still open if the README cannot be written.

A null `mainDocument` selects automatic detection. The backend scans saved project sources within bounds and exposes the effective path and its origin separately from the explicit setting. The same resolution is used for build validation, language completion, and PDF engine selection. Discovery leaves the project file untouched. A missing explicit source remains available to repair in the settings and has no effective path.

Generated output defaults to `.open-latex-ide/build/pdf/` and `.open-latex-ide/build/html/`. The IDE creates `.open-latex-ide/.gitignore` to ignore only the build directory, without editing the project's root ignore rules. Output folders are hidden from the normal tree but can be revealed on request.

The host records the last successful PDF for each main document in its managed PDF output directory. On reopening a project, it checks that record and can recover a compatible PDF from older build directories. Recovery validates the file and keeps it within the workspace's configured output. Recovered disk artifacts use historical revision zero and the usual preview and export channels. The editor reveals the restored PDF without an initial idle build, then uses the normal build triggers after startup.

User app data holds the selected TeX installation path, preview mode and timing, auto-save setting, package-install mode, UI language, theme, keybindings, window layout, recent projects, recovery buffers, and trust decisions. An explicit IDE project profile takes precedence over a detected default. A project `.latexmkrc` is executable Perl and is loaded only after content-bound trust; an output or engine conflict is shown before the first trusted build, with the IDE's explicit project choice taking precedence. Assistant edits to `.latexmkrc` are reviewed as diffs. See [ADR 0010](adr/0010-executable-project-recipes.md).

The Settings dialog groups the existing controls by task. Personal choices use the user settings commands. The Project page uses the active workspace's project configuration and trust commands, with personal trust decisions still stored in user app data. Project settings writes are applied in order to the latest saved configuration so rapid edits to different controls are retained. The selected page is transient frontend state.

The File menu, command palette, and global shortcuts use the same application actions and enabled states. The palette receives localized groups and search metadata from the shell and keeps recent action identities in window memory. Selecting a source search command routes it to the active editor group through a one-shot request. Project search reveals the sidebar and focuses its search field. The selected sidebar view and collapsed state use the existing user layout settings.

Editor groups store tab order, active identities, and optional pin state in the personal workspace session. Tab identity excludes the pin state. The application closes views by group and tab identity, and releases a source buffer only if its last view closes. A bulk request collects one unsaved-change decision and revalidates its scope and document revisions before removing any view.

The personal, versioned `resume.json` identifies one last-used workspace independently of the recent list and per-workspace editor sessions. When absent it migrates the newest legacy recent entry once; an explicit null remains empty. `restoreLastWorkspace` defaults to true. Only the first main window attempts an asynchronous ordinary-start restoration, and an explicit `--open` or newer manual choice takes precedence. An invalid or unavailable target leaves welcome visible with a recoverable localized error. A successful open or project-window activation updates the target; explicit project close selects the most recently active remaining project or null. Normal window close preserves it. See [ADR 0013](adr/0013-workspace-resume-and-file-menu.md).

File menu opening uses `prepare_workspace_open` for a native folder/file selection or a known recent root, then `complete_workspace_open` after the frontend handles dirty buffers; `cancel_workspace_open` discards the token. Preparation changes no owner. Tokens bind to the calling window and its current workspace, and completion revalidates paths. Current-window replacement is the default; `new` always creates a separate window for an unowned target. A file inside the current canonical workspace opens there; another file selects its immediate parent. For a target already owned elsewhere, the existing window is focused. Its pending file request has an ID, is available through `current_workspace`, and remains until `acknowledge_requested_file` confirms the tab was opened. Watcher readiness and target preflight precede ownership replacement; old services are cleaned up after activation.

Auto-save is enabled and the default preview mode uses a 1,200 ms writing pause. The optional interval mode defaults to 30 seconds. Missing-package mode defaults to `confirm`, format-on-save is disabled, appearance follows the system with a graphite accent, and update checks request metadata automatically. The preview and auto-save policies are personal settings. Manual build remains available.

## Typed application contract

The frontend and backend share generated or checked request/response types. Every command returns a typed success result or an `AppError` with stable code, user-facing localization key, optional diagnostic detail, and retryability. Rust validates requests independently of frontend validation.

Core identifiers are `WorkspaceId`, `DocumentUri`, `DocumentRevision`, `WorkspaceRevision`, `BuildId`, `ArtifactId`, and `ProfileId`. A document revision changes when one buffer changes. A workspace revision increases whenever any project file relevant to a build changes and advances when the same canonical folder is reopened in the running app. Events carry the workspace and relevant revision/build ID so the UI can reject stale messages. The minimum wire contract is:

~~~ts
type BuildTarget = "pdf" | "html";
type BuildReason = "idle" | "save" | "interval" | "manual";
type PdfEngine = "pdflatex" | "xelatex" | "lualatex";
type PackageInstallMode = "confirm" | "automatic" | "never";

interface CustomProfile {
  id: string;
  target: BuildTarget;
  executable: string;
  args: string[];
  workingDirectory: string; // relative to workspace
  environment: Record<string, string>;
  outputPath: string; // relative to workspace
}

interface ProjectConfigV1 {
  schemaVersion: 1;
  mainDocument: string | null;
  bibliographyFile: string | null;
  documentLanguage: "auto" | string;
  pdfProfile: { kind: "latexmk"; engine: PdfEngine } | { kind: "custom"; id: string };
  htmlProfile: { kind: "make4ht" } | { kind: "custom"; id: string };
  customProfiles: CustomProfile[];
  outputDirectory: string | null; // null means .open-latex-ide/build
}

interface BuildRequest {
  workspaceId: string;
  mainDocument: string; // relative to workspace
  target: BuildTarget;
  profileId: string; // latexmk:pdflatex, latexmk:xelatex, latexmk:lualatex, make4ht, or a custom ID
  reason: BuildReason;
  workspaceRevision: number;
}

interface BuildEvent {
  workspaceId: string;
  buildId: string;
  workspaceRevision: number;
  target: BuildTarget;
  profileId: string;
  state: "queued" | "running" | "succeeded" | "failed" | "canceled" | "superseded";
  artifactId?: string;
  errorCode?: string; // stable failure code, when a specific cause is known
  message?: string;
}

interface Diagnostic {
  source: "texlab" | "ltex" | "latexmk" | "make4ht";
  uri: string;
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  severity: "error" | "warning" | "information";
  message: string;
}

interface AppError {
  code: string; // stable code from the list below
  localizationKey: string;
  detail?: string;
  retryable: boolean;
}

interface PreparePackageInstallRequest {
  workspaceId: string;
  package: string; // missing file reported by the failed build
  mainDocument: string;
  workspaceRevision: number;
}

interface PreparedPackageInstall {
  token: string; // opaque, single use, bound to the owning workspace and source snapshot
  packages: string[]; // exact deduplicated package-manager owner IDs
  missingFiles: string[];
  unresolvedFiles: string[];
  canInstall: boolean;
  requiresConfirmation: boolean;
  manualInstruction: string;
  dynamicReferencesSkipped: boolean;
}

interface PackageInstallProgress {
  workspaceId: string;
  token: string;
  package: string;
  packageIndex: number; // one based
  packageCount: number;
  stream: "status" | "stdout" | "stderr";
  text: string;
  truncated: boolean;
}
~~~

The exact transport may follow Tauri conventions, but these fields and meanings must remain stable across the frontend/backend boundary. Versioned project configuration is the only shareable persistence schema; personal preview timing and package-install mode are not copied into it.

| Command group | Operations |
| --- | --- |
| Workspace | open/focus/close, get tree page, search, read document, save revision, apply reviewed multi-file edit, create/rename/move/copy/delete, reveal in the system file manager |
| Project and settings | read/update versioned project config, read/update user settings, record/revoke project trust, import/export theme |
| Build and preview | start/cancel build, get build log/diagnostics/artifact, SyncTeX forward/inverse, open/export/print PDF, export a validated HTML ZIP bundle with local assets |
| Research | browse and search local Zotero items and collections, discover project bibliography targets, preview Zotero imports with optional citations, preview/apply index/glossary/nomenclature changes |
| Terminal and update | create/resize/close a user-opened PTY, check/download/install signed update |

The corresponding events include `treeChanged`, `externalDocumentChanged`, `buildProgress`, `buildFinished`, `diagnosticsChanged`, `artifactReady`, `languageServiceState`, `terminalOutput`, and `updateAvailable`. A build result identifies target (`pdf` or `html`), source revision, profile, status, artifact path, and diagnostics. A diagnostic identifies source (`texlab`, `ltex`, `latexmk`, or `make4ht`), file, range when available, severity, and message.

Document saves use a revision precondition: if the on-disk version changed since read, the backend returns `EXTERNAL_CHANGE` with both versions instead of overwriting. Reviewed multi-file edits validate all preconditions, stage changes, and either commit every file or leave the originals intact. The backend refuses workspace-relative paths that resolve outside the folder for ordinary file operations; explicit external resources require a separate user selection.

The Explorer caches directory pages by relative path and refreshes affected branches while keeping their last visible rows. The view uses relative paths as row identities and anchors scroll to a visible entry. Explorer drag and drop is scoped to the current workspace session. It uses the same workspace-relative move preview and reviewed transaction as cut and paste, then remaps open source and asset tabs. Copy, move, and reveal validate workspace ownership in the backend. A copy is published only after its contents have been staged. Copy and move preserve existing destinations.

A drop on the LaTeX editor can use an image from the Explorer session or read a file explicitly dropped by the system file manager. The Rust host validates the image and workspace. A system file drop supplies the filename and bounded bytes through the webview, so the host can reuse a matching project file by comparing its name and contents. Otherwise it stages an import in the project root's `figures/` folder and publishes it without replacing any existing path. The editor uses the returned workspace-relative path to build a reference from the effective main document's directory. It applies the snippet to the originating editor session.

Explorer pins are workspace-relative paths stored in the project's personal workspace session. The tree keeps folder order and groups pinned files ahead of the other files in the same directory. Successful Explorer moves and renames remap pinned paths, including descendants. Deleting an entry in the Explorer removes its pins. Pinning does not change project files or editor tab pins.

Stable error codes include `NO_TEX_DISTRIBUTION`, `TOOL_MISSING`, `MIKTEX_PERL_MISSING`, `PACKAGE_INSTALL_DENIED`, `PACKAGE_INSTALL_FAILED`, `PROJECT_UNTRUSTED`, `PATH_OUTSIDE_WORKSPACE`, `EXTERNAL_CHANGE`, `BUILD_FAILED`, `BUILD_CANCELED`, `STALE_BUILD`, `LSP_UNAVAILABLE`, `ZOTERO_UNAVAILABLE`, `THEME_INVALID`, and `UPDATE_SIGNATURE_INVALID`. `MIKTEX_PERL_MISSING` is emitted only for a failed built-in MiKTeX latexmk PDF build when MiKTeX reports that Perl is unavailable as its script engine. Errors retain technical logs for inspection and offer a localized next action.

## Build and preview data flow

1. CodeMirror reports a document revision. Further editing restarts the writing pause. When auto-save is enabled, the existing atomic save path writes the changed buffers. Optional format-on-save attempts to format the same revision of a LaTeX or BibTeX document before writing. A formatter failure leaves the original text eligible to save and reports the formatting warning after a successful write. Live preview can submit as soon as the writes finish and uses the resulting workspace revision. A watcher detects outside edits and triggers conflict handling when needed. Unresolved conflicts keep the affected buffers dirty and pause automatic builds.
2. In idle mode, a visible empty PDF preview with a resolved main document requests its first build even before an edit. The frontend scopes requests to the current workspace session and visible generated previews. Each request includes workspace, main document, target, saved workspace revision, and profile. The newest pending revision supersedes earlier requests for that target. Only one compiler process tree runs at a time per workspace. If both previews need refresh, PDF is queued first. See [ADR 0016](adr/0016-live-compile-and-autosave.md).
3. The coordinator resolves the selected distribution and profile. Built-in PDF profiles invoke `latexmk` with SyncTeX and the chosen engine; `latexmk` handles BibTeX/Biber as needed. HTML invokes `make4ht`. Custom profiles receive explicit executable and argument arrays, working directory, environment, and declared output path. No shell string interpolation is used.

   For a built-in automatic PDF profile, Rust reads a bounded header of the saved, selected main file. It resolves a supported `% !TeX program` directive before checking the recipe and scheduling the build. The configured engine is the fallback. New projects default to automatic mode. Older projects with the former pdfLaTeX default and no mode use automatic selection. Older XeLaTeX and LuaLaTeX selections remain manual. Explicit manual mode and custom profiles take precedence. The actual engine travels with the build and workspace snapshots. See [ADR 0015](adr/0015-main-document-pdf-engine.md).

   On Windows, a built-in MiKTeX latexmk build first uses a Perl runtime already present on its filtered inherited `PATH`. If none is available, the backend reads the registered machine and user `PATH` values and appends only one existing Perl directory to that child process's `PATH`, after excluding workspace paths and competing TeX bins. It does not change the IDE or system environment. Custom profiles and TeX Live/TinyTeX builds do not use this fallback.
4. Logs stream to the build panel and are mapped into diagnostics. When a build reports a missing TeX file, the backend can scan the selected main document and bounded literal local includes for TeX file dependencies, check availability in the selected distribution, resolve exact package owners, and deduplicate one install queue. The scan is read-only and does not execute TeX or project macros. TeX Live owner resolution may fetch package-catalog metadata from its configured repository before installation confirmation. It sends file names only. An opaque single-use token binds the queue to the owning workspace, failed build and main file, workspace revision, source fingerprints, distribution, and policy. Installation rejects stale context. In `confirm` mode, a manual build can open the IDE dialog for the exact package owners. Background builds surface confirmation and trust requirements without opening those dialogs. In `automatic` mode, the exact queue for a current failure can run with visible indexed progress. In `never` mode, the app provides manual instructions and performs no installation or remote owner lookup. Unknown owners and dynamic dependencies are disclosed. A later genuinely dynamic missing dependency needs fresh review. The native package manager must not prompt again for installation approval. See [ADR 0012](adr/0012-batch-package-installation.md) and [ADR 0016](adr/0016-live-compile-and-autosave.md).
5. On success, the coordinator atomically promotes the validated artifact. Before updating the viewer, the frontend checks the workspace session, artifact and build identities, and the source freshness. The prior successful preview stays visible with a stale marker when a build fails, is canceled, or finishes after a newer edit. The PDF viewer waits for the replacement to load before swapping it in.

Recognized `latexmk` stdout pass markers provide the PDF build's observed stage and per-rule pass number. The native parser is bounded and scoped to the built-in PDF profile. The host publishes changed stages on existing running build events and includes the latest stage in the build snapshot. The frontend matches workspace, build ID, and revision, and orders running updates by log sequence. The viewer shows indeterminate progress because further passes depend on compiler output. It indicates local PDF loading separately after a successful build.

Each PDF tab can display the embedded outline from its current PDF.js document in a resizable panel to the right of the page stack. Read and bound the bookmark tree when the sidebar first opens. Resolve named or explicit internal destinations on demand using that document's page references and viewport. Scroll through the existing continuous page stack using the current zoom. A replacement PDF invalidates older bookmark responses and keeps the previous outline only while its PDF is still displayed. Sidebar visibility and divider position belong to the tab during the current session. Bookmark navigation does not execute PDF actions or resolve external targets.
6. PDF.js renders approved PDF bytes. One scroll container lays out the pages in order and reserves their space as it renders canvases and text layers in and near the viewport. When a new build replaces the displayed PDF, the viewer restores a page-relative reading position where possible. Forward and inverse search use the installed `synctex` tool and map coordinates against the target page's own geometry. Both directions bind requests to the displayed artifact so replacement builds can invalidate earlier jumps. An inverse jump focuses an adjacent source editor and decorates the returned line. The HTML view can load only the generated output directory and bundled assets; it blocks remote requests and arbitrary scripts. HTML conversion limitations are shown as make4ht diagnostics rather than presented as PDF-equivalent fidelity.

Build diagnostics preserve bounded multi-line messages. The parser folds identical repetitions across compilation passes and retains distinct findings by tool, file, position, and text. The wire contract allows a workspace-relative navigable location, a display-only location outside the workspace, or a build-wide finding. Problems keeps PDF and HTML build findings separately and filters and sorts the combined view with language-service findings.

The editor uses the same tool names as Problems and includes the LSP diagnostic code when present. The packaged TexLab builds use a source-level parser patch for multiple macros in label arguments, so both views receive the corrected diagnostics from the server. Missing closing braces still produce diagnostics.

Custom commands, project `.latexmkrc`, make4ht `.mk4`/`.make4ht` scripts, and shell escape are disabled without a matching trust decision. Built-in profiles keep shell escape off by default. Trust is tied to the normalized folder and executable recipe and script-content fingerprint so an altered recipe asks again. The integrated terminal opens only by a direct user action, starts in the project folder, and never auto-runs project instructions.

## Language and research data flow

The source editor uses CodeMirror selection, history, and search transactions. A themed search panel shares that editor's current query and replacement state. The context menu requests code actions for diagnostics at the clicked or focused position, scoped to the exact open-document version. A single-file replacement is range-validated against the same editor buffer and uses its undo history. Edits across files use the existing reviewed transaction with saved-file revision checks.

Each open document owns one in-memory CodeMirror undo and redo history. The history survives editor view replacement, ordinary saves, and tab switches. Simultaneous views share it while keeping their own selection and navigation state. Known in-session text transforms such as formatting map the history onto the new text. Replacing the document with different disk content creates a fresh history. Closing the last tab or ending the workspace session releases the history along with the open buffer. History is session state and is not included in recovery or settings files.

The personal line wrapping setting reconfigures CodeMirror in place for each source editor. Reflow follows the pane width and preserves source offsets, line numbers, selections, and undo history.

The editor synchronizes recognized LaTeX and BibTeX source buffers with the language services. Other text files use the editor's plain-text mode. The LTeX+ session caches a prose-oriented copy of each open LaTeX buffer for synchronization and replay. It blanks recognized expl3 identifiers, balanced key definitions, message identifiers, and braced control sequence names while preserving line breaks and UTF-16 columns. Captions and message text remain available to LTeX+. The session rejects corrections whose edits overlap the excluded code. TexLab receives the full source for LaTeX diagnostics and editing assistance.

TexLab starts for an opened workspace and receives open/change/save notifications. It supplies cross-file completion, labels, citations, references, symbols, and diagnostics. Document requests reuse the URI registered when the validated workspace path was opened. LTeX+ is bundled with a hash-verified curated local runtime that excludes the Crimean Tatar module and dictionary. The complete pinned upstream archive is retained separately for provenance. The child uses the bundled Java runtime independently of inherited Java launcher overrides. The curated runtime starts lazily when a supported text document opens, checks open documents incrementally, and cannot block editor input. Its German/English language setting follows LaTeX hints unless overridden. If either server stops, the editor and build remain usable and the UI shows a restart action. The formatter runs through the selected TeX installation. On Windows, MiKTeX's `latexindent` can retry with Perls available through the inherited or registered system paths if its first run fails with a dependency error. The retry adjusts only the formatter child's `PATH` and shares the original timeout. See [ADR 0011](adr/0011-curated-offline-language-runtime.md).

Completion merges local commands and snippets, TexLab results, and a bounded static project index. The owned-workspace backend follows literal input/include/import/subimport and local class/package references, preferring the selected main graph when it contains the active file, and otherwise the active file's graph. Versioned open buffers override disk; omitted oversized or excess open buffers are explicitly excluded so older disk text cannot replace them. The index caches parsed files by content hash, runs on a blocking worker, detects cycles, and bounds paths, files, depth, bytes, declarations, and edges. It does not execute TeX or expand macros. It recognizes common command declarations, simple `def` forms, xparse signatures with `m`, `o`, `s`, and `O{...}`, and custom environments; comments and literal examples are skipped. Conflicting or complex signatures insert only the name. Required arguments get editable snippet fields; optional arguments are omitted. Results can be partial for unsupported, missing, or bounded inputs.

A local signature catalog supplies semantic labels and required braces for common LaTeX commands. CodeMirror shows the active argument using the surrounding delimiters. The same context selects workspace path completion for recognized file arguments. Path completion uses bounded directory pages through the validated native tree command, normally relative to the effective main document's directory. It filters files by argument type and preserves other arguments. It remains available when TexLab is unavailable.

Exact command definition lookup uses that same graph and versioned open text. It returns bounded original declaration excerpts and UTF-16 source positions for matching declarations. The editor discards results when the token or source snapshot changes. The explicit definition action can fall back to TexLab for other supported symbols.

TexLab completion requests guard the expected version of the active file and all included open buffers, including the interval before coalesced edits are sent. Bounded retries wait for synchronization; workspace, file, buffer, and service-generation changes invalidate pending results and their listeners. A document save does not invalidate completion by itself. The Windows watcher suppresses redundant parent-directory modification events from atomic writes and continues to report actual file changes and directory structure changes. When formatting on save changes whitespace before the active command, the editor can request suggestions at the mapped position with fresh replacement ranges. Completion respects LSP replacement ranges and keeps reference, citation, and bibliography results. The information panel combines localized help for common commands with available plain-text TexLab metadata and project signatures and sources. Completion neither saves documents nor starts builds. Plain local suggestions and safe project metadata remain available if the language service is unavailable.

The project outline starts at the effective main document even when that file is closed. A bounded workspace-owned backend scan follows literal `input`, `include`, `import`, `subimport`, and `subfile` targets in document order and joins section levels across files. It reports source positions using one-based lines and UTF-16 columns, recognizes figure and table captions, and provides file targets for included sources without outline entries. Dirty open text overrides disk. Omitted dirty paths are excluded from disk fallback. The scan does not run TeX or require a language server. The host checks ownership, the effective main document, and the workspace revision. The view coalesces edits and accepts only results for its current workspace session, root, and source snapshot. It retains the previous hierarchy during a same-root refresh. Unsupported dynamic inclusions and scan limits can leave partial results. The tree describes the project's literal includes even when `includeonly` restricts a build.

Document tools still request TexLab's hierarchical symbols for the active file at the exact synchronized LSP version. They show LaTeX sections, figures and tables, or bibliography entries. If TexLab finds no sections, a bounded local scan can show titled lists and simple one-argument item wrappers. The separate file outline retains its same-file loading and stale-result checks.

Selecting an outline entry scrolls its source editor first. If a built PDF is available, the frontend requests up to 64 forward SyncTeX candidates for that artifact and reveals the PDF in another editor group while keeping the source group active; if necessary it creates a second group. When several points are returned, the viewer examines local PDF text on up to eight candidate pages and selects a nearby match for the clicked title. If matching text is unavailable, it uses the first candidate. The request identifies the expected artifact, which the backend checks both before and after the local SyncTeX process. The frontend discards points and pending text matches for earlier clicks, workspaces, sessions, artifacts, or source-group selections. Missing PDF or SyncTeX data never blocks source navigation, and the action does not save or build. A stale PDF reflects the last successful build, so unsaved source positions may not map precisely.

The Zotero client talks only to `http://localhost:23119/api/`, after the user enables Zotero's local API. It uses paged read requests for personal collections and top-level bibliographic items. Attachments, notes, and annotations are excluded. Only the selected item is exported. Before import the backend discovers project `.bib` paths, checks the target, and builds a read-only preview. The transaction checks the bibliography revision or expected absence, plus the optional source revision and captured UTF-16 position. Confirmation writes only the reviewed files. The citation browser leaves Zotero data and LaTeX preambles unchanged. If Zotero is closed or its local API is disabled, ordinary `.bib` editing and citation completion continue.

Index, glossary, and nomenclature assistants operate on a project snapshot. They propose package declarations, definition/use/print commands, and build-profile steps; the user sees a file-by-file diff and can accept or cancel. Existing custom macros or incompatible package choices cause an explanation rather than an automatic rewrite.

## Operational and release constraints

The Windows x64 NSIS installer and Linux x64 AppImage bundle TexLab and the curated offline grammar runtime. TeX is installed separately. Grammar starts after the editor is usable. Before the first release, review licenses and attribution for bundled code and binaries.

A stable GitHub Release published by a maintainer triggers two native builds at the release tag. The tag supplies the package version. After both builds succeed, the workflow attaches the signed packages and corresponding source, then publishes a shared `latest.json` asset containing the Windows and Linux download URLs and updater signatures. The updater checks that manifest through the latest stable GitHub Release URL and downloads the signed NSIS executable or AppImage directly. Release builds embed the same public key across versions. The corresponding private key stays outside the repository.

Update checks request version metadata only. After explicit consent, the backend downloads and verifies the package and coordinates a final save before installation. On Windows, the app stops its language-service processes and prevents IPC from starting them again before Tauri launches NSIS and exits the app. The app starts each bundled Windows language service inside its own kill-on-close job, including children spawned by script launchers. If the updater fails to start, language-service sessions can restart from their cached documents. Windows packages place the current services in `sidecars-v2/` so an older JVM holding files in `sidecars/` cannot block the upgrade. The installer preflights its current runtime destination before writing package files and disallows skipping an overwrite error. On Linux, the updater replaces the running AppImage and restarts the app. Logs and diagnostics are local and omit document text from update requests. See [ADR 0014](adr/0014-release-automation-and-linux.md), [ADR 0017](adr/0017-windows-language-runtime-upgrade.md), and the [implementation plan](implementation-plan.md).

## Primary references

- [Tauri 2 architecture and security](https://v2.tauri.app/concept/architecture/)
- [Tauri Windows installer](https://v2.tauri.app/distribute/windows-installer/) and [updater](https://v2.tauri.app/plugin/updater/)
- [TexLab language server](https://github.com/latex-lsp/texlab) and [LTeX+ language server](https://github.com/ltex-plus/ltex-ls-plus)
- [PDF.js viewer guidance](https://mozilla.github.io/pdf.js/getting_started/), [SyncTeX manual](https://texdoc.org/serve/synctex.man1.pdf/0), and [make4ht documentation](https://ctan.org/tex-archive/support/make4ht?lang=en)
- [Zotero Local API](https://www.zotero.org/support/dev/web_api/v3/local_api)
