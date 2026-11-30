# Native/frontend development contract

This document records the Tauri 2 JSON wire contract used during implementation. Call `invoke` with the snake_case command name and a single camelCase `request` argument unless a command explicitly takes no arguments. Rust returns camelCase objects. Rejected promises contain `AppError` (`code`, `localizationKey`, optional `detail`, `retryable`). The frontend must narrow untrusted rejection values before rendering them. Paths in requests and responses are workspace-relative with `/` separators. The backend validates them again; no frontend plugin receives filesystem or shell permissions.

## Workspace and documents

| Command | `request` | Result |
| --- | --- | --- |
| `pick_workspace` | none | `WorkspaceInfo` or `null` on cancel |
| `pick_parent_directory` | none | `{path:string}` or `null` on cancel; selection has no workspace side effect |
| `open_workspace` | `{path:string}` | same workspace result; focuses an existing window for that canonical folder |
| `current_workspace` | none | `WorkspaceInfo` or `null`; used by a newly opened workspace window at startup |
| `create_workspace` | `{parentPath:string,name:string,template:"empty"\|"article"\|"report"\|"thesis"}` | workspace result |
| `close_workspace` | `{workspaceId}` | `{closed:true}` |
| `complete_window_close` | `{action:"close"|"cancel"}` | `{closed:boolean}`; native OS close is prevented until the frontend has awaited Save or Preserve Recovery and calls `close`; `cancel` keeps the window open |
| `list_tree` | `{workspaceId,directory?:string,cursor?:number,limit?:number}` | `{entries:TreeEntry[],nextCursor:number\|null,workspaceRevision}` |
| `read_document` | `{workspaceId,path}` | `{path,content,revision,workspaceRevision}`; `revision` is a disk content fingerprint; 4 MiB maximum. A missing file returns `FILE_NOT_FOUND`; other read failures retain `IO_ERROR`. |
| `read_workspace_asset` | `{workspaceId,path}` | `{mimeType,dataBase64,byteLength,revision}`; selected PDF/common image only; Base64 empty above 8 MiB |
| `read_workspace_asset_chunk` | `{workspaceId,path,revision,offset,length}` | `{offset,dataBase64,done}`; max 1 MiB and 512 MiB asset cap |
| `start_search` | `{workspaceId,query,caseSensitive?:boolean,limit?:number}` | `{requestId,caseSensitive}`; starts a bounded iterative scan and streams `searchProgress` |
| `cancel_search` | `{workspaceId,requestId}` | `{cancelled:boolean}` |
| `save_document` | `{workspaceId,path,content,expectedRevision:string}` | `{path,revision,workspaceRevision}`; `EXTERNAL_CHANGE` detail is JSON `{diskContent,diskRevision}` |
| `search_workspace` | `{workspaceId,query,caseSensitive?:boolean,limit?:number}` | `{matches:[{path,line,column,preview}],truncated}` |
| `create_entry` | `{workspaceId,path,kind:"file"\|"directory",content?:string}` | `{workspaceRevision}` |
| `copy_entry` | `{workspaceId,from,to}` | `{workspaceRevision}`. The native backend copies saved regular files and directories inside the owned workspace and publishes the destination only once the copy succeeds. It rejects an existing destination, a directory copied into itself, and links or special entries encountered during the copy. |
| `reveal_entry` | `{workspaceId,path}` | `{revealed:true}`. Reveals the entry in the system file manager. An empty path opens the workspace root. |
| `delete_entry` | `{workspaceId,path,expectedRevision?:string}` | `{workspaceRevision}` |
| `preview_move` | `{workspaceId,from,to}` | `{changes:[{path,before,after,expectedRevision}],warnings:string[]}` |
| `move_entry` | `{workspaceId,from,to,updates?:ReviewedChange[]}` | `{workspaceRevision}` |
| `apply_reviewed_changes` | `{workspaceId,changes:ReviewedChange[]}` | `{workspaceRevision}` |
| `list_recovery` | `{workspaceId}` | `{buffers:[{path,content,savedAt}]}` |
| `store_recovery` | `{workspaceId,path,content}` | `{saved:true}` |
| `clear_recovery` | `{workspaceId,path}` | `{cleared:true}` |

`TreeEntry` is `{path,name,kind:"file"|"directory",size?:number}`. `ReviewedChange` is `{path,before,after,expectedRevision}`. For a new file, `before` is empty and `expectedRevision` is the literal `"absent"`; the backend checks that the file remains absent before creating it. `apply_reviewed_changes` stages every replacement, checks every precondition, and rolls back if a commit fails. It accepts at most 100 files and 16 MiB of combined before/after text. Oversized document, recovery, or config input returns `FILE_TOO_LARGE`. Destructive operations require a frontend confirmation; the backend still checks path containment.

`WorkspaceInfo` is `{workspaceId,rootName,rootPath,workspaceRevision,projectConfig,pdfEngineResolution?:PdfEngineResolution,projectConfigError:{code:"CONFIG_INVALID",detail?:string}|null,candidates:string[],focusedElsewhere:boolean,windowLabel:string}`. A malformed or future-schema project file leaves the workspace open with a safe default config for rendering, `projectConfigError` set, and builds disabled until repair. If `focusedElsewhere` is true, the invoking window must not load that workspace; the already owned or newly created window receives focus and loads it through `current_workspace`. `open_workspace` accepts only a root previously selected through a native picker or a backend-maintained recent-project record. `create_workspace` accepts only a parent selected through the dedicated native picker, rejects Windows reserved names before writing, and creates a new directory without replacing an existing one. An unsuccessful create keeps that parent selection for a corrected retry; successful creation consumes it.

The native process accepts only `--open <existing folder>` as a launch argument. A later app activation is dispatched to the first process: the same canonical folder focuses its owning window, another folder opens its own window, and an activation without a folder focuses an existing window. Tree pages share a validated directory snapshot for one workspace revision; disk scans run on the blocking pool and each IPC reply remains bounded.

## Configuration and trust

| Command | `request` | Result |
| --- | --- | --- |
| `get_project_config` | `{workspaceId}` | `{workspaceRevision,projectConfig:ProjectConfigV1,pdfEngineResolution?:PdfEngineResolution}` as defined in architecture.md |
| `read_project_config_source` | `{workspaceId}` | `{content:string|null,revision:string}` for the owned workspace's `.open-latex-ide/project.json`, including malformed or future-schema source |
| `repair_project_config` | `{workspaceId,content:string,expectedRevision:string}` | `{workspaceRevision,projectConfig,pdfEngineResolution?:PdfEngineResolution}` after schema/path validation and atomic revision-checked replacement; failure leaves the raw source unchanged |
| `set_project_config` | `{workspaceId,config:ProjectConfigV1}` | `{workspaceRevision,projectConfig,pdfEngineResolution?:PdfEngineResolution}` |
| `get_user_settings` | none | `UserSettings` |
| `set_user_settings` | `{settings:UserSettings}` | `UserSettings` |
| `grant_project_trust` | `{workspaceId,recipeFingerprint}` | `{trusted:true}` |
| `revoke_project_trust` | `{workspaceId}` | `{trusted:false}` |
| `get_project_trust` | `{workspaceId,recipeFingerprint}` | `{trusted:boolean}` |
| `import_theme` | none | `{theme}` or `null` on dialog cancel |
| `list_themes` | none | `{themes:Theme[],selectedTheme:string|null,fallback:boolean}`; scans at most 100 valid app-data themes of at most 1 MiB each, skips invalid files, and sets `fallback:true` if a saved selection is missing/invalid |
| `export_theme` | `{theme}` | `{saved:boolean}` |

`ProjectConfigV1` accepts optional `pdfEngineMode: "auto"|"manual"` for a built-in PDF profile. `PdfEngineResolution` is `{engine:"pdflatex"|"xelatex"|"lualatex",source:"directive"|"project"|"default"}`. Workspace and configuration snapshots include it when a built-in PDF profile is active.

Trust stores up to 32 approved content fingerprints per workspace, migrates the old single-fingerprint record, and `revoke_project_trust` removes all recipes for that workspace. A changed executable recipe has a different fingerprint and needs fresh review.

`UserSettings` is `{settingsRevision:string,schemaVersion:1,language:"de"|"en",appearance:"system"|"light"|"dark",accent:string,autoSave:boolean,previewMode:"idle"|"save"|"interval"|"manual",previewIdleMs:number,previewIntervalSeconds:number,packageInstallMode:"confirm"|"automatic"|"never",formatOnSave:boolean,texBinPath:string|null,selectedTheme:string|null,editorFontSize:number,density:"comfortable"|"compact",layout:LayoutSettings,keybindings:Record<string,string>,personalDictionary:Record<string,string[]>,workspaceSessions:Record<string,WorkspaceSession>}`. `editorFontSize` defaults to 14 and accepts 11–24. `settingsRevision` is an opaque compare-and-swap token returned by `get_user_settings` and `set_user_settings`; stale writes return `SETTINGS_CONFLICT`, so the caller must reload and reapply its changed fields. `LayoutSettings` is `{sidebarWidth,sidebarCollapsed,workSplit,panelHeight,bottomOpen,sidebar,bottom,rightTab}`; `sidebarCollapsed` defaults to false for older settings. A `WorkspaceSession` retains `{tabs,active,splitTabs,splitActive}` for migration and adds `{groups:[{id,tabs:[{kind:"source"|"pdf"|"html"|"asset",path?:string,pinned?:boolean}],active:string|null}],activeGroup:string,groupSizes:number[]}`. `asset` tabs represent user-selected project PDF/image files and require a bounded workspace-relative `path`; generated previews retain their own `pdf`/`html` kinds. Tabs without `pinned` are unpinned. The editor keeps pinned tabs first and retains their order in the session. A single group has `groupSizes:[100]`; multiple groups must sum to 100 and each have 10–90. Unknown user and project config fields are retained on rewrite. A malformed config is left unchanged and returned as `CONFIG_INVALID`. The shared JSON wire fixture is [native-contract.json](wire-fixtures/native-contract.json).

## TeX, language, research, preview

The native host integrates `latex-services` and owns the bounded command facade. The service crate may refine result internals without giving the webview general process or disk access.

| Command | `request` | Result |
| --- | --- | --- |
| `detect_tex` | none | `{installations:[{kind,binPath,latexmk,make4ht,synctex}],selected:string|null}` |
| `get_support_diagnostics` | none | Local app/OS/TeX/sidecar/update capability summary; excludes document text and paths |
| `get_build_trust_fingerprint` | `BuildRequest` from architecture.md | `{recipeFingerprint:string|null,trusted:boolean,reviewText:string,profileId,pdfEngineResolution?:PdfEngineResolution}`; the backend recomputes the fingerprint at grant time and shows a native trust confirmation |
| `start_build` | `BuildRequest` from architecture.md | `{buildId,state:"queued",profileId,pdfEngineResolution?:PdfEngineResolution}`; events may arrive before this response |
| `cancel_build` | `{workspaceId,buildId}` | `{canceled:boolean}` |
| `get_build` | `{workspaceId,buildId}` | `BuildEvent` plus `{log:string,logSequence:number,logTruncated?:boolean,diagnostics:Diagnostic[]}`; the current log snapshot is capped at 1 MiB |
| `get_artifact` | `{workspaceId,target:"pdf"|"html"}` | `{artifactId,target,mimeType,dataBase64,byteLength,assets?:Record<string,{mimeType,dataBase64}>,stale,buildId,workspaceRevision}` or `null`; `dataBase64` is empty above 8 MiB, with a 512 MiB artifact ceiling |
| `read_artifact_chunk` | `{workspaceId,target,artifactId,offset:number,length:number}` | `{artifactId,offset,dataBase64,done}`; max chunk 1 MiB and only current last-good artifact ID |
| `prepare_package_install` | `{workspaceId,package}` | `{token,package,requiresConfirmation,manualInstruction}`; the package is validated and the token is bound to the workspace |
| `install_package` | `{workspaceId,token,approved:boolean}` | `{installed:true,log}`; a confirm-mode action also displays a parented native confirmation dialog and consumes the token once. `PACKAGE_ACTION_STALE` requires a new preview when package policy or selected TeX distribution changed after preparation. |
| `cancel_package_install` | `{workspaceId,token}` | `{canceled:boolean}`; only the owning workspace can cancel its active installation |
| `export_artifact` | `{workspaceId,target:"pdf"|"html"}` | `{saved:false}` if canceled; otherwise `{saved:true,format:"pdf"|"zip"}`. PDF defaults to `<artifact-stem>.pdf` with a PDF filter. HTML defaults to `<artifact-stem>-html.zip` with a ZIP filter and includes referenced, validated local HTML, CSS, image, and font assets with their relative paths. HTML export is bounded to 4,096 scanned entries, 20,000 reference occurrences, 1,024 referenced files, and 128 MiB; PDF export is bounded to 512 MiB. Streaming copies enforce byte caps even if an artifact grows after validation. Existing destination files are never replaced; missing or escaping local references fail before the bundle is written. |
| `open_artifact_external` | `{workspaceId,target}` | `{opened:boolean}` |
| `print_artifact` | `{workspaceId,target:"pdf"}` | `{opened:boolean,printRequested:boolean}`; requests the registered PDF application's OS `print` verb and does not confirm that a print job was sent |
| `synctex_forward` | `{workspaceId,path,line,column,expectedArtifactId?:string,includeCandidates?:boolean}` | `{page,x,y}` or `null`; with `includeCandidates:true`, `{candidates:[{page,x,y}]}` or `null`, bounded to 64 valid points. When an expected PDF artifact ID is supplied, the backend checks it before and after mapping and returns `ARTIFACT_STALE` if the last-good PDF changed. Calls without the optional fields retain the existing first-point behavior. Explicit SyncTeX `x`/`y` coordinates take precedence over the bounding box's `h`/`v`. |
| `synctex_inverse` | `{workspaceId,page,x,y,expectedArtifactId?:string}` | `{path,line,column}` or `null`. The viewer supplies the displayed PDF artifact ID. The backend checks it before and after mapping and returns `ARTIFACT_STALE` if the last-good PDF changed. |
| `format_document` | `{workspaceId,path,content}` | `{content}` |
| `lsp_open_document` | `{workspaceId,path,languageId:"latex"|"bibtex"|"tex"|"plaintext",text,version}` | `{opened:true}`; TexLab and LTeX+ start lazily and cache the document |
| `lsp_change_document` | `{workspaceId,path,text,version}` | `{changed:true}`; version increases monotonically |
| `lsp_close_document` | `{workspaceId,path}` | `{closed:true}` |
| `lsp_set_language` | `{workspaceId,language:"auto"|"en-US"|"en-GB"|"de-DE"|"de-AT"|"de-CH"}` | `{language}`; `auto` clears the prior explicit dialect |
| `restart_language_service` | `{workspaceId,server:"texlab"|"ltex"}` | `{state:"starting",server}`; explicit retry resets the crash budget and replays open documents after initialization |
| `lsp_poll` | `{workspaceId,server:"texlab"|"ltex"}` | `{events:LspEvent[],ready:boolean}`; poll while the workspace is active to receive readiness, diagnostics and responses. `ready` is a snapshot even when another poll consumed the readiness event. |
| `lsp_request` | `{workspaceId,server:"texlab"|"ltex",method,path?:string,params,documentVersion?:number,documentVersions?:[{path,version}]}` | `{requestId:number}` with a response through the `lspResponse` event. Allowed methods are completion, hover, definition, references, documentSymbol, codeAction, and workspace/symbol. The backend replaces the document URI from the owned `path` and rejects requests before readiness. For completion, documentSymbol, and codeAction, optional positive `documentVersion` requires the exact cached revision to have been sent. An unsynchronized revision returns retryable `LSP_DOCUMENT_NOT_SYNCHRONIZED`. Completion alone accepts up to 128 owned `documentVersions` to guard included open buffers. |
| `project_completion_symbols` | `{workspaceId,activePath,buffers:[{path,version,text}],excludedPaths?:string[],partial?:boolean}` | `{symbols:[{name,kind:"command"|"environment",signature,requiredArguments:number|null,source}],partial:boolean,activeVersion:number}`. Paths are owned-workspace relative. Open text overrides disk, and excluded open paths are never read from disk. Only the connected static graph is scanned. The operation runs on the blocking pool, caches unchanged parses by content hash, and limits requests to 128 buffers, 1 MiB per buffer, 8 MiB total, and 512 excluded paths; graph traversal is bounded to 128 files, 16 levels, 2,000 symbols, and 512 edges per file. `COMPLETION_BUSY` and `COMPLETION_STALE` are retryable; malformed, oversized, and escaping requests are rejected. |
| `zotero_search` | `{query,start?:number,limit?:number,collectionKey?:string,itemType?:string,sort?:"recent"|"title"|"creator"|"year"}` | `{items:[{key,title,creators,year,date,itemType,publication,doi,abstract}],total,nextStart:number|null}` for personal bibliographic sources. |
| `zotero_collections` | `{start?:number}` | `{collections:[{key,name,parentKey:string|null}],total,nextStart:number|null}`. |
| `zotero_bibliographies` | `{workspaceId}` | `{paths:string[],configuredPath:string|null,partial:boolean}` for bibliography targets in the project. |
| `zotero_preview_import` | `{workspaceId,itemKey,bibliographyPath,createBibliography?:boolean,citation?:{path,revision,line?:number,column?:number,command?:"cite"|"parencite"|"textcite"|"autocite"},onCollision?:"reuse"|"newKey",newKey?:string}` | A read-only proposal with `changes:ReviewedChange[]`, `citationKey`, `citationText`, and `bibtex` when adding an entry. A key collision instead returns `{collision:{existingKey,suggestedKey},changes:[]}`. The position is a 1-based line and UTF-16 column. A new bibliography is staged with an `absent` revision precondition. Key choices recheck the target on preview. |
| `assistant_preview` | `{workspaceId,kind:"index"|"glossary"|"nomenclature",mainDocument,entryKey:string,entryName:string,description?:string}` | `{changes:ReviewedChange[],notes:string[]}`; includes reviewed `.latexmkrc` build dependency |

For a built-in PDF build, the request's `profileId` identifies the configured engine or automatic fallback. The native host validates that choice before resolving the effective engine. The `profileId` in the start response and build events identifies the engine actually used. Built-in PDF build events, build snapshots, and trust previews include `pdfEngineResolution`.

Artifact bytes are returned only for validated last-good artifacts; PDF.js consumes the bounded Base64 result. HTML is rendered with an isolated sandboxed iframe using `srcdoc`, no scripts, no same-origin permission and an asset resolver that serves only validated artifact-relative assets. Remote network loads are blocked by its CSP. There is no generic file URL/protocol and no arbitrary artifact path command.

## Terminal and lifecycle

| Command | `request` | Result |
| --- | --- | --- |
| `open_terminal` | `{workspaceId,cols,rows}` | `{terminalId}`; only called from a direct user gesture |
| `write_terminal` | `{workspaceId,terminalId,data}` | `{written:true}` |
| `resize_terminal` | `{workspaceId,terminalId,cols,rows}` | `{resized:true}` |
| `close_terminal` | `{workspaceId,terminalId}` | `{closed:true}` |
| `check_update` | none | `{available:boolean,version?:string,notes?:string}`; checks are serialized and cached across windows for five minutes |
| `install_update` | `{version:string}` | After native consent and signed download, `{installed:false,readyToInstall:true,token:string}`; native cancel returns `{installed:false}`. `UPDATE_NOT_CONFIGURED` applies until a release public key is embedded. |
| `complete_update_install` | `{token:string,action:"install"|"cancel"}` | Scoped to the initiating window. `cancel` returns `{installed:false}`. On Windows, `install` stops bundled language services before launching the signed installer and can return retryable `UPDATE_RESOURCES_BUSY` if they do not stop. A successful handoff exits the Windows app. On Linux, successful installation returns `{installed:true}` and restarts the app. The token expires after 15 minutes, and no other workspace window may be open. |

`searchProgress` carries `{workspaceId,requestId,caseSensitive,matches:[{path,line,column,preview}],scannedFiles,scannedDirectories,totalMatches,truncated,scopeLimited,done,cancelled}`. It emits at most 64 matches per batch, a heartbeat every 256 files, or a time-bound heartbeat while scanning lines. File and directory caps are 20,000 each; the match cap is at most 2,000. Files over 4 MiB are skipped with `scopeLimited:true`. Line and column are 1-based with UTF-16 columns. The older `search_workspace` snapshot command remains temporarily for bridge migration; new UI should use `start_search`.

The backend emits owner-window-only `treeChanged` `{workspaceId,workspaceRevision,paths,changeKind?:"documentSaved"}`, `externalDocumentChanged` `{workspaceId,path,diskRevision,content}`, `buildProgress`/`buildFinished` `BuildEvent` (finished includes `log`, `diagnostics`, `missingPackage`, and a stable `errorCode` for service-level failures), `diagnosticsChanged` `{workspaceId,server,uri,diagnostics}`, `lspResponse` `{workspaceId,server,requestId,method,result,error}`, `languageServiceState` `{workspaceId,server,state}`, `terminalOutput` `{workspaceId,terminalId,dataBase64}`, `updateAvailable`, `updateProgress`, and `updateReadyToInstall` `{token}`. `PACKAGE_POLICY_UNSAFE` is a failed build with actionable detail when a selected MiKTeX HTML helper could install packages despite Confirm/Never; the last-good preview remains available. Build diagnostics have `{source,uri,range?:{startLine,startColumn,endLine,endColumn},externalLocation?:{path,line?:number},severity,message}`. A workspace-relative `uri` can carry zero-based editor coordinates. An `externalLocation` uses a display-only path and optional one-based line. The `uri` is `null` for external and build-wide findings. Messages can contain line breaks. LSP `diagnosticsChanged.uri` is also workspace-relative; its `diagnostics` entries remain raw LSP diagnostics. Definition responses normalize to `{path,range}` (or an array) and code actions to reviewed `{title,kind?,isPreferred?,edits:[{path,range,newText,expectedVersion?}]}`. `get_artifact.buildId` is the public host build ID from `buildFinished`, while `artifactId` is the service artifact identity. The native save command marks its own tree event with `changeKind:"documentSaved"`; other tree changes invalidate project-completion graph results, while an unchanged open buffer remains valid across its own save. No event is authoritative without matching workspace/revision identifiers.

`packageInstallProgress` carries `{workspaceId,token,package,stream:"stdout"|"stderr",text,truncated}` to the owning window while a package manager runs. Output is bounded to 4 MiB per stream; `install_package` returns the final log or a typed `PACKAGE_INSTALL_CANCELED`/`PACKAGE_INSTALL_FAILED` error. Closing the workspace cancels its active package-manager process tree.

During a running build, `buildLog` carries `{workspaceId,buildId,workspaceRevision,stream:"stdout"|"stderr",text:string,truncated:boolean,sequence:number}` in bounded chunks. `sequence` increases once per chunk for each public build ID. After accepting a `get_build` snapshot, a client sets its cursor to `logSequence` and ignores delayed chunks at or below that cursor; a gap requires a fresh snapshot. The queued record is stored before launch, and `running` is stored/emitted only after the selected runner child starts. The UI filters by build ID and revision, reconciles events received before `start_build` returns, and can recover the current status/log through `get_build`. Native OS close first emits `windowCloseRequested` `{windowLabel}` only to that window while destruction is prevented. The frontend chooses Save, Preserve Recovery, or Cancel; after awaited writes it invokes `complete_window_close`. Failure or no response leaves the window open. `Destroyed` then cancels builds and stops terminal/LSP process trees. For an update, the frontend locks editing before `install_update`, keeps it locked through download, flushes pending saves or recovery after `updateReadyToInstall`, then invokes `complete_update_install` with `install` or `cancel`. Native rejects a second workspace window and blocks closing the initiating window until the pending update is canceled or completed.

Native file dialogs are invoked only by dedicated commands. A user-selected root or export location is never accepted as a path from arbitrary webview content. The only exception to workspace path validation is the selected root for `open_workspace` or `create_workspace`, and the backend checks that it is a real directory.
