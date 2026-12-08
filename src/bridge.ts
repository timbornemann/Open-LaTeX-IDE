import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Language } from "./i18n";
import type { Theme } from "./theme";
import { fixtureCall, fixtureEnabled } from "./fixture";

export type BuildTarget = "pdf" | "html";
export type BuildReason = "idle" | "save" | "interval" | "manual";
export type PdfEngine = "pdflatex" | "xelatex" | "lualatex";
export type PdfEngineResolution = {
  engine: PdfEngine;
  source: "directive" | "project" | "default";
};
export type TreeEntry = {
  path: string;
  name: string;
  kind: "file" | "directory";
  size?: number;
};
export type TreePage = {
  entries: TreeEntry[];
  nextCursor: number | null;
  workspaceRevision: number;
};
export type FigureImageSource =
  | { kind: "project"; path: string }
  | { kind: "dropped"; name: string; dataBase64: string };
export type ReviewedChange = {
  path: string;
  before: string;
  after: string;
  expectedRevision: string;
};
export type ZoteroBibliographyTargets = {
  paths: string[];
  configuredPath: string | null;
  partial: boolean;
};
export type ZoteroCitationCommand = "cite" | "parencite" | "textcite" | "autocite";
export type ZoteroPreviewInput = {
  workspaceId: string;
  itemKey: string;
  bibliographyPath: string;
  createBibliography?: boolean;
  citation?: {
    path: string;
    revision: string;
    line?: number;
    column?: number;
    command?: ZoteroCitationCommand;
  };
  onCollision?: "reuse" | "newKey";
  newKey?: string;
};
export type ZoteroPreviewResult = {
  changes: ReviewedChange[];
  citationKey?: string;
  bibtex?: string;
  citationText?: string;
  collision?: { existingKey: string; suggestedKey: string };
};
export type ProjectConfig = {
  schemaVersion: 1;
  mainDocument: string | null;
  bibliographyFile: string | null;
  documentLanguage: string;
  pdfEngineMode?: "auto" | "manual";
  pdfProfile:
    | { kind: "latexmk"; engine: PdfEngine }
    | { kind: "custom"; id: string };
  htmlProfile: { kind: "make4ht" } | { kind: "custom"; id: string };
  customProfiles: {
    id: string;
    target: BuildTarget;
    executable: string;
    args: string[];
    workingDirectory: string;
    environment: Record<string, string>;
    outputPath: string;
  }[];
  outputDirectory: string | null;
};
export type ProjectConfigUpdate = (config: ProjectConfig) => ProjectConfig;
export type MainDocumentResolution = {
  path: string;
  source: "project" | "detected";
};
type MainDocumentDiscovery = {
  mainDocumentResolution?: MainDocumentResolution | null;
  detectedMainDocument?: string | null;
  mainDocumentChoices?: string[];
  mainDocumentChoicesPartial?: boolean;
};
type ProjectConfigSnapshot = MainDocumentDiscovery & {
  workspaceRevision: number;
  projectConfig: ProjectConfig;
  pdfEngineResolution?: PdfEngineResolution | null;
  candidates?: string[];
};
export type LayoutSettings = {
  sidebarWidth: number;
  sidebarCollapsed?: boolean;
  workSplit: number;
  panelHeight: number;
  bottomOpen: boolean;
  sidebar: "explorer" | "search" | "outline";
  bottom: "problems" | "log" | "terminal";
  rightTab: BuildTarget;
};
export type GroupTab = { kind: "source" | "pdf" | "html" | "asset"; path?: string; pinned?: boolean };
export type EditorGroup = {
  id: string;
  tabs: GroupTab[];
  active: string | null;
};
export type WorkspaceSession = {
  tabs: string[];
  active: string | null;
  splitTabs: string[];
  splitActive: string | null;
  groups?: EditorGroup[];
  activeGroup?: string;
  groupSizes?: number[];
  explorerPins?: string[];
};
export type DictionaryLanguage =
  | "en-US"
  | "en-GB"
  | "de-DE"
  | "de-AT"
  | "de-CH";
export type UserSettings = {
  schemaVersion: 1;
  settingsRevision?: string;
  language: Language;
  appearance: "system" | "light" | "dark";
  accent: string;
  autoSave: boolean;
  restoreLastWorkspace: boolean;
  previewMode: "idle" | "save" | "interval" | "manual";
  previewIdleMs: number;
  previewIntervalSeconds: number;
  packageInstallMode: "confirm" | "automatic" | "never";
  formatOnSave: boolean;
  texBinPath: string | null;
  selectedTheme: string | null;
  editorFontSize: number;
  editorLineWrapping: boolean;
  density: "comfortable" | "compact";
  personalDictionary: Partial<Record<DictionaryLanguage, string[]>>;
  layout: LayoutSettings;
  keybindings: Record<string, string>;
  workspaceSessions: Record<string, WorkspaceSession>;
};
export const defaultSettings: UserSettings = {
  schemaVersion: 1,
  language: "en",
  appearance: "system",
  accent: "#4E5B66",
  autoSave: true,
  restoreLastWorkspace: true,
  previewMode: "idle",
  previewIdleMs: 1200,
  previewIntervalSeconds: 30,
  packageInstallMode: "confirm",
  formatOnSave: false,
  texBinPath: null,
  selectedTheme: null,
  editorFontSize: 14,
  editorLineWrapping: true,
  density: "comfortable",
  personalDictionary: {},
  layout: {
    sidebarWidth: 19,
    sidebarCollapsed: false,
    workSplit: 55,
    panelHeight: 72,
    bottomOpen: false,
    sidebar: "explorer",
    bottom: "problems",
    rightTab: "pdf",
  },
  keybindings: {},
  workspaceSessions: {},
};
export type Workspace = MainDocumentDiscovery & {
  workspaceId: string;
  rootName: string;
  rootPath: string;
  workspaceRevision: number;
  projectConfig: ProjectConfig;
  pdfEngineResolution?: PdfEngineResolution | null;
  projectConfigError?: { code: string; detail: string };
  candidates: string[];
  focusedElsewhere?: boolean;
  windowLabel?: string;
  requestedFile?: { requestId: string; path: string } | null;
  sessionWarning?: AppError | null;
};
export type PreparedWorkspaceOpen = {
  token: string;
  target: { rootName: string; rootPath: string; requestedFile: string | null };
  replacesCurrent: boolean;
  currentWorkspaceId: string | null;
  focusedElsewhere: boolean;
  windowLabel: string | null;
};
export type DocumentData = {
  path: string;
  content: string;
  revision: string;
  workspaceRevision: number;
};
export type ZoteroSort = "recent" | "title" | "creator" | "year";
export type ZoteroSearchOptions = {
  start?: number;
  limit?: number;
  collectionKey?: string;
  itemType?: string;
  sort?: ZoteroSort;
};
export type ZoteroItem = {
  key: string;
  title: string;
  creators: string;
  date: string;
  year: string;
  itemType: string;
  publication: string;
  doi: string;
  abstract: string;
};
export type ZoteroPage = { items: ZoteroItem[]; total: number; nextStart: number | null };
export type ZoteroCollection = { key: string; name: string; parentKey: string | null };
export type ZoteroCollectionPage = {
  collections: ZoteroCollection[];
  total: number;
  nextStart: number | null;
};
export type Diagnostic = {
  source: "texlab" | "ltex" | "latexmk" | "make4ht";
  uri: string | null;
  externalLocation?: { path: string; line?: number };
  buildTarget?: BuildTarget;
  range?: {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  };
  severity: "error" | "warning" | "information";
  message: string;
  lspCode?: string | number;
};
export type BuildStage = {
  phase: "typesetting" | "bibliography" | "indexing";
  pass?: number;
};
export type BuildEvent = {
  workspaceId: string;
  buildId: string;
  workspaceRevision: number;
  target: BuildTarget;
  profileId: string;
  pdfEngineResolution?: PdfEngineResolution | null;
  state:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "canceled"
    | "superseded";
  artifactId?: string;
  stage?: BuildStage;
  logSequence?: number;
  errorCode?: string;
  message?: string;
};
export type SearchProgress = {
  workspaceId: string;
  requestId: string;
  caseSensitive: boolean;
  matches: { path: string; line: number; column: number; preview: string }[];
  scannedFiles: number;
  scannedDirectories: number;
  totalMatches: number;
  truncated: boolean;
  scopeLimited: boolean;
  done: boolean;
  cancelled: boolean;
};
export type Artifact = {
  artifactId: string;
  target: BuildTarget;
  mimeType: string;
  dataBase64: string;
  byteLength?: number;
  stale: boolean;
  buildId: string;
  workspaceRevision: number;
  assets?: Record<string, { mimeType: string; dataBase64: string }>;
};
export type AppError = {
  code: string;
  localizationKey: string;
  detail?: string;
  retryable: boolean;
};
export type CompletionBufferSnapshot = { path: string; version: number; text: string };
export type ProjectCompletionSymbol = { name: string; kind: "command" | "environment"; signature: string; requiredArguments: number | null; source: string };
export type ProjectCommandDefinition = { path: string; line: number; column: number; preview: string };
export type ProjectCompletionSnapshot = { workspaceId: string; activePath: string; activeVersion: number; mainPath?: string; buffers: CompletionBufferSnapshot[]; excludedPaths: string[]; documentVersions: { path: string; version: number }[] | null; partial: boolean; scope: string };
export type ProjectOutlineSnapshot = { workspaceId: string; mainPath: string; buffers: CompletionBufferSnapshot[]; excludedPaths: string[]; partial: boolean; scope: string };
export type ProjectOutlineNode = { name: string; path: string; line: number; column: number; kind: "heading" | "file" | "figure" | "table"; children: ProjectOutlineNode[] };
export type ProjectOutlineResult = { nodes: ProjectOutlineNode[]; partial: boolean };
export function asAppError(value: unknown): AppError {
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (typeof v.code === "string" && typeof v.localizationKey === "string")
      return {
        code: v.code,
        localizationKey: v.localizationKey,
        detail: typeof v.detail === "string" ? v.detail : undefined,
        retryable: v.retryable === true,
      };
  }
  return {
    code: "UNKNOWN",
    localizationKey: "operationFailed",
    detail: value instanceof Error ? value.message : String(value),
    retryable: true,
  };
}
const call = <T>(name: string, request?: object): Promise<T> =>
  fixtureEnabled
    ? fixtureCall<T>(name, request as Record<string, unknown>)
    : invoke<T>(name, request ? { request } : undefined);
export const api = {
  prepareWorkspaceOpen: (kind: "folder" | "file" | "recent", mode: "current" | "new", path?: string) =>
    call<PreparedWorkspaceOpen | null>("prepare_workspace_open", { kind, mode, path }),
  completeWorkspaceOpen: (token: string) =>
    call<Workspace>("complete_workspace_open", { token }),
  cancelWorkspaceOpen: (token: string) =>
    call<{ canceled: boolean }>("cancel_workspace_open", { token }),
  restoreLastWorkspace: () => call<Workspace | null>("restore_last_workspace"),
  listRecentWorkspaces: () =>
    call<{ workspaces: { path: string; rootName: string }[] }>("list_recent_workspaces"),
  acknowledgeRequestedFile: (workspaceId: string, requestId: string) =>
    call<{ acknowledged: boolean }>("acknowledge_requested_file", { workspaceId, requestId }),
  pickWorkspace: () => call<Workspace | null>("pick_workspace"),
  currentWorkspace: () => call<Workspace | null>("current_workspace"),
  openWorkspace: (path: string) => call<Workspace>("open_workspace", { path }),
  pickParentDirectory: () =>
    call<{ path: string } | null>("pick_parent_directory"),
  createWorkspace: (
    parentPath: string,
    name: string,
    template: "empty" | "article" | "report" | "thesis",
    expectedCurrentWorkspaceId: string | null = null,
  ) => call<Workspace>("create_workspace", { parentPath, name, template, mode: "current", expectedCurrentWorkspaceId }),
  closeWorkspace: (workspaceId: string) =>
    call<{ closed: boolean }>("close_workspace", { workspaceId }),
  listTree: (workspaceId: string, directory = "", cursor = 0, limit = 200) =>
    call<TreePage>("list_tree", { workspaceId, directory, cursor, limit }),
  readDocument: (workspaceId: string, path: string) =>
    call<DocumentData>("read_document", { workspaceId, path }),
  readWorkspaceAsset: async (workspaceId: string, path: string) => {
    const asset = await call<{
      mimeType: string;
      dataBase64: string;
      byteLength: number;
      revision: string;
    }>("read_workspace_asset", { workspaceId, path });
    if (asset.dataBase64 || !asset.byteLength) return asset;
    const chunks: string[] = [];
    for (let offset = 0; offset < asset.byteLength; offset += 768 * 1024) {
      const result = await call<{
        offset: number;
        dataBase64: string;
        done: boolean;
      }>("read_workspace_asset_chunk", {
        workspaceId,
        path,
        revision: asset.revision,
        offset,
        length: Math.min(768 * 1024, asset.byteLength - offset),
      });
      if (result.offset !== offset)
        throw new Error("Asset changed during transfer");
      chunks.push(result.dataBase64);
    }
    const bytes = chunks.map((chunk) =>
      Uint8Array.from(atob(chunk), (character) => character.charCodeAt(0)),
    );
    const combined = new Uint8Array(asset.byteLength);
    let position = 0;
    for (const item of bytes) {
      combined.set(item, position);
      position += item.length;
    }
    let binary = "";
    for (let index = 0; index < combined.length; index += 0x8000)
      binary += String.fromCharCode(
        ...combined.subarray(index, index + 0x8000),
      );
    return { ...asset, dataBase64: btoa(binary) };
  },
  saveDocument: (
    workspaceId: string,
    path: string,
    content: string,
    expectedRevision: string,
  ) =>
    call<{ path: string; revision: string; workspaceRevision: number }>(
      "save_document",
      { workspaceId, path, content, expectedRevision },
    ),
  searchWorkspace: (workspaceId: string, query: string, limit = 500) =>
    call<{
      matches: {
        path: string;
        line: number;
        column: number;
        preview: string;
      }[];
      truncated: boolean;
    }>("search_workspace", { workspaceId, query, limit }),
  startSearch: (
    workspaceId: string,
    query: string,
    caseSensitive = false,
    limit = 500,
  ) =>
    call<{ requestId: string; caseSensitive: boolean }>("start_search", {
      workspaceId,
      query,
      caseSensitive,
      limit,
    }),
  cancelSearch: (workspaceId: string, requestId: string) =>
    call<{ cancelled: boolean }>("cancel_search", { workspaceId, requestId }),
  createEntry: (
    workspaceId: string,
    path: string,
    kind: "file" | "directory",
    content?: string,
  ) =>
    call<{ workspaceRevision: number }>("create_entry", {
      workspaceId,
      path,
      kind,
      content,
    }),
  copyEntry: (workspaceId: string, from: string, to: string) =>
    call<{ workspaceRevision: number }>("copy_entry", {
      workspaceId,
      from,
      to,
    }),
  prepareFigureImage: (workspaceId: string, source: FigureImageSource) =>
    call<{ path: string; workspaceRevision: number; imported: boolean }>(
      "prepare_figure_image",
      { workspaceId, source },
    ),
  revealEntry: (workspaceId: string, path: string) =>
    call<{ revealed: boolean }>("reveal_entry", { workspaceId, path }),
  deleteEntry: (workspaceId: string, path: string, expectedRevision?: string) =>
    call<{ workspaceRevision: number }>("delete_entry", {
      workspaceId,
      path,
      expectedRevision,
    }),
  previewMove: (workspaceId: string, from: string, to: string) =>
    call<{ changes: ReviewedChange[]; warnings: string[] }>("preview_move", {
      workspaceId,
      from,
      to,
    }),
  moveEntry: (
    workspaceId: string,
    from: string,
    to: string,
    updates?: ReviewedChange[],
  ) =>
    call<{ workspaceRevision: number }>("move_entry", {
      workspaceId,
      from,
      to,
      updates,
    }),
  applyChanges: (workspaceId: string, changes: ReviewedChange[]) =>
    call<{ workspaceRevision: number }>("apply_reviewed_changes", {
      workspaceId,
      changes,
    }),
  listRecovery: (workspaceId: string) =>
    call<{ buffers: { path: string; content: string; savedAt: string }[] }>(
      "list_recovery",
      { workspaceId },
    ),
  storeRecovery: (workspaceId: string, path: string, content: string) =>
    call("store_recovery", { workspaceId, path, content }),
  clearRecovery: (workspaceId: string, path: string) =>
    call("clear_recovery", { workspaceId, path }),
  setProjectConfig: (workspaceId: string, config: ProjectConfig) =>
    call<ProjectConfigSnapshot>(
      "set_project_config",
      { workspaceId, config },
    ),
  getProjectConfig: (workspaceId: string) =>
    call<ProjectConfigSnapshot>(
      "get_project_config",
      { workspaceId },
    ),
  readProjectConfigSource: (workspaceId: string) =>
    call<{ content: string; revision: string }>("read_project_config_source", {
      workspaceId,
    }),
  repairProjectConfig: (
    workspaceId: string,
    content: string,
    expectedRevision: string,
  ) =>
    call<ProjectConfigSnapshot>(
      "repair_project_config",
      { workspaceId, content, expectedRevision },
    ),
  getUserSettings: () => call<UserSettings>("get_user_settings"),
  setUserSettings: (settings: UserSettings) =>
    call<UserSettings>("set_user_settings", { settings }),
  grantTrust: (workspaceId: string, recipeFingerprint: string) =>
    call("grant_project_trust", { workspaceId, recipeFingerprint }),
  revokeTrust: (workspaceId: string) =>
    call<{ trusted: false }>("revoke_project_trust", { workspaceId }),
  getBuildTrustFingerprint: (request: {
    workspaceId: string;
    mainDocument: string;
    target: BuildTarget;
    profileId: string;
    reason: BuildReason;
    workspaceRevision: number;
  }) =>
    call<{
      recipeFingerprint: string | null;
      trusted: boolean;
      reviewText?: string;
      profileId?: string;
      pdfEngineResolution?: PdfEngineResolution | null;
    }>("get_build_trust_fingerprint", request),
  importTheme: () => call<{ theme: Theme } | null>("import_theme"),
  listThemes: () =>
    call<{ themes: Theme[]; selectedTheme: string | null; fallback: boolean }>(
      "list_themes",
    ),
  exportTheme: (theme: Theme) =>
    call<{ saved: boolean }>("export_theme", { theme }),
  detectTex: () =>
    call<{
      installations: {
        kind: string;
        binPath: string;
        latexmk: boolean;
        make4ht: boolean;
        synctex: boolean;
      }[];
      selected: string | null;
    }>("detect_tex"),
  startBuild: (request: {
    workspaceId: string;
    mainDocument: string;
    target: BuildTarget;
    profileId: string;
    reason: BuildReason;
    workspaceRevision: number;
  }) =>
    call<{
      buildId: string;
      state: "queued" | "running";
      profileId?: string;
      pdfEngineResolution?: PdfEngineResolution | null;
    }>(
      "start_build",
      request,
    ),
  cancelBuild: (workspaceId: string, buildId: string) =>
    call<{ canceled: boolean }>("cancel_build", { workspaceId, buildId }),
  getBuild: (workspaceId: string, buildId: string) =>
    call<
      BuildEvent & {
        log: string;
        logSequence?: number;
        diagnostics: Diagnostic[];
        missingPackage?: string | null;
      }
    >("get_build", { workspaceId, buildId }),
  preparePackageInstall: (
    workspaceId: string,
    packageName: string,
    mainDocument: string,
    workspaceRevision: number,
  ) =>
    call<{
      token: string;
      packages: string[];
      missingFiles: string[];
      unresolvedFiles: string[];
      canInstall: boolean;
      requiresConfirmation: boolean;
      manualInstruction: string;
      dynamicReferencesSkipped: boolean;
    }>("prepare_package_install", {
      workspaceId,
      package: packageName,
      mainDocument,
      workspaceRevision,
    }),
  installPackage: (workspaceId: string, token: string, approved: boolean) =>
    call<{ installed: boolean; packages: string[]; log: string }>("install_package", {
      workspaceId,
      token,
      approved,
    }),
  cancelPackageInstall: (workspaceId: string, token: string) =>
    call<{ canceled: boolean }>("cancel_package_install", {
      workspaceId,
      token,
    }),
  getArtifact: async (workspaceId: string, target: BuildTarget) => {
    const artifact = await call<Artifact | null>("get_artifact", {
      workspaceId,
      target,
    });
    if (!artifact || artifact.dataBase64 || !artifact.byteLength)
      return artifact;
    const chunks: string[] = [];
    for (let offset = 0; offset < artifact.byteLength; offset += 768 * 1024) {
      const result = await call<{
        artifactId: string;
        offset: number;
        dataBase64: string;
        done: boolean;
      }>("read_artifact_chunk", {
        workspaceId,
        target,
        artifactId: artifact.artifactId,
        offset,
        length: Math.min(768 * 1024, artifact.byteLength - offset),
      });
      if (result.artifactId !== artifact.artifactId || result.offset !== offset)
        throw new Error("Artifact changed during transfer");
      chunks.push(result.dataBase64);
    }
    const bytes = chunks.map((chunk) =>
      Uint8Array.from(atob(chunk), (character) => character.charCodeAt(0)),
    );
    const combined = new Uint8Array(
      bytes.reduce((sum, item) => sum + item.length, 0),
    );
    let position = 0;
    for (const item of bytes) {
      combined.set(item, position);
      position += item.length;
    }
    let binary = "";
    for (let index = 0; index < combined.length; index += 0x8000)
      binary += String.fromCharCode(
        ...combined.subarray(index, index + 0x8000),
      );
    return { ...artifact, dataBase64: btoa(binary) };
  },
  exportArtifact: (workspaceId: string, target: BuildTarget) =>
    call<{ saved: false } | { saved: true; format: "pdf" | "zip" }>(
      "export_artifact",
      { workspaceId, target },
    ),
  printArtifact: (workspaceId: string) =>
    call<{ opened: boolean }>("print_artifact", { workspaceId, target: "pdf" }),
  openArtifactExternal: (workspaceId: string, target: BuildTarget) =>
    call<{ opened: boolean }>("open_artifact_external", {
      workspaceId,
      target,
    }),
  synctexForward: (
    workspaceId: string,
    path: string,
    line: number,
    column: number,
    expectedArtifactId?: string,
  ) =>
    call<{ page: number; x: number; y: number } | null>("synctex_forward", {
      workspaceId,
      path,
      line,
      column,
      expectedArtifactId,
    }),
  synctexForwardCandidates: (
    workspaceId: string,
    path: string,
    line: number,
    column: number,
    expectedArtifactId: string,
  ) => call<{ candidates: { page: number; x: number; y: number }[] } | null>("synctex_forward", {
    workspaceId, path, line, column, expectedArtifactId, includeCandidates: true,
  }),
  synctexInverse: (
    workspaceId: string,
    page: number,
    x: number,
    y: number,
    expectedArtifactId?: string,
  ) =>
    call<{ path: string; line: number; column: number } | null>(
      "synctex_inverse",
      { workspaceId, page, x, y, expectedArtifactId },
    ),
  formatDocument: (workspaceId: string, path: string, content: string) =>
    call<{ content: string }>("format_document", {
      workspaceId,
      path,
      content,
    }),
  lspOpenDocument: (
    workspaceId: string,
    path: string,
    languageId: string,
    text: string,
    version: number,
  ) =>
    call<{ opened: boolean }>("lsp_open_document", {
      workspaceId,
      path,
      languageId,
      text,
      version,
    }),
  lspChangeDocument: (
    workspaceId: string,
    path: string,
    text: string,
    version: number,
  ) =>
    call<{ changed: boolean }>("lsp_change_document", {
      workspaceId,
      path,
      text,
      version,
    }),
  lspCloseDocument: (workspaceId: string, path: string) =>
    call<{ closed: boolean }>("lsp_close_document", { workspaceId, path }),
  lspSetLanguage: (
    workspaceId: string,
    language: "auto" | DictionaryLanguage,
  ) => call("lsp_set_language", { workspaceId, language }),
  restartLanguageService: (workspaceId: string, server: "texlab" | "ltex") =>
    call<{ state: "starting"; server: "texlab" | "ltex" }>(
      "restart_language_service",
      { workspaceId, server },
    ),
  lspPoll: (workspaceId: string, server: "texlab" | "ltex") =>
    call<{ events: unknown[]; ready: boolean }>("lsp_poll", { workspaceId, server }),
  lspRequest: (
    workspaceId: string,
    server: "texlab" | "ltex",
    method: string,
    path: string | undefined,
    params: unknown,
    documentVersion?: number,
    documentVersions?: { path: string; version: number }[],
  ) =>
    call<{ requestId: number }>("lsp_request", {
      workspaceId,
      server,
      method,
      path,
      params,
      documentVersion,
      documentVersions,
    }),
  projectCompletionSymbols: (snapshot: ProjectCompletionSnapshot) =>
    call<{ symbols: ProjectCompletionSymbol[]; partial: boolean; activeVersion: number }>("project_completion_symbols", {
      workspaceId: snapshot.workspaceId, activePath: snapshot.activePath, buffers: snapshot.buffers, excludedPaths: snapshot.excludedPaths, partial: snapshot.partial,
    }),
  projectCommandDefinitions: (snapshot: ProjectCompletionSnapshot, commandName: string) =>
    call<{ definitions: ProjectCommandDefinition[]; partial: boolean; activeVersion: number }>("project_completion_symbols", {
      workspaceId: snapshot.workspaceId, activePath: snapshot.activePath, buffers: snapshot.buffers, excludedPaths: snapshot.excludedPaths, partial: snapshot.partial, commandName,
    }),
  projectOutline: ({ workspaceId, mainPath, buffers, excludedPaths, partial }: ProjectOutlineSnapshot) =>
    call<ProjectOutlineResult>("project_outline", { workspaceId, mainPath, buffers, excludedPaths, partial }),
  zoteroSearch: (query: string, options?: ZoteroSearchOptions) =>
    call<ZoteroPage>("zotero_search", { ...options, query }),
  zoteroCollections: (start = 0) =>
    call<ZoteroCollectionPage>("zotero_collections", { start }),
  zoteroBibliographies: (workspaceId: string) =>
    call<ZoteroBibliographyTargets>("zotero_bibliographies", { workspaceId }),
  zoteroPreviewImport: (request: ZoteroPreviewInput) =>
    call<ZoteroPreviewResult>("zotero_preview_import", request),
  zoteroPreview: (
    workspaceId: string,
    itemKey: string,
    bibliographyPath: string,
    citationPath: string,
    citationRevision: string,
    line?: number,
    column?: number,
    onCollision?: "reuse" | "newKey",
    newKey?: string,
  ) =>
    call<ZoteroPreviewResult>("zotero_preview_import", {
      workspaceId,
      itemKey,
      bibliographyPath,
      citationPath,
      citationRevision,
      line,
      column,
      onCollision,
      newKey,
    }),
  assistantPreview: (
    workspaceId: string,
    kind: "index" | "glossary" | "nomenclature",
    mainDocument: string,
    entryKey?: string,
    entryName?: string,
    description?: string,
  ) =>
    call<{ changes: ReviewedChange[]; notes: string[] }>("assistant_preview", {
      workspaceId,
      kind,
      mainDocument,
      entryKey,
      entryName,
      description,
    }),
  openTerminal: (workspaceId: string, cols: number, rows: number) =>
    call<{ terminalId: string }>("open_terminal", { workspaceId, cols, rows }),
  writeTerminal: (workspaceId: string, terminalId: string, data: string) =>
    call("write_terminal", { workspaceId, terminalId, data }),
  resizeTerminal: (
    workspaceId: string,
    terminalId: string,
    cols: number,
    rows: number,
  ) => call("resize_terminal", { workspaceId, terminalId, cols, rows }),
  closeTerminal: (workspaceId: string, terminalId: string) =>
    call("close_terminal", { workspaceId, terminalId }),
  checkUpdate: () =>
    call<{ available: boolean; version?: string; notes?: string }>(
      "check_update",
    ),
  installUpdate: (version: string) =>
    call<{ installed: boolean; readyToInstall?: boolean; token?: string }>(
      "install_update",
      { version },
    ),
  completeUpdateInstall: (token: string, action: "install" | "cancel") =>
    call<{ installed: boolean }>("complete_update_install", { token, action }),
  completeWindowClose: (action: "close" | "cancel") =>
    call<{ closed: boolean }>("complete_window_close", { action }),
};
export function onNative<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  if (fixtureEnabled) return Promise.resolve(() => {});
  return listen<T>(event, (value) => handler(value.payload));
}
export async function requestLsp<T>(
  workspaceId: string,
  server: "texlab" | "ltex",
  method: string,
  path: string,
  params: unknown,
  documentVersion?: number,
  signal?: AbortSignal,
  documentVersions?: { path: string; version: number }[],
): Promise<T> {
  if (signal?.aborted) throw new DOMException("Request canceled", "AbortError");
  let requestId: number | null = null;
  const early = new Map<number, { result: T | null; error: unknown | null }>();
  let resolveResponse!: (value: T) => void;
  let rejectResponse!: (error: unknown) => void;
  const response = new Promise<T>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const deliver = (event: { result: T | null; error: unknown | null }) => {
    if (event.error) rejectResponse(event.error);
    else resolveResponse(event.result as T);
  };
  let active = true;
  let cancel!: (reason: unknown) => void;
  const canceled = new Promise<never>((_, reject) => { cancel = reject; });
  const abort = () => cancel(new DOMException("Request canceled", "AbortError"));
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => cancel(new Error("Language service timed out")), 8000);
  const listening = onNative<{
    workspaceId: string;
    server: string;
    requestId: number;
    result: T | null;
    error: unknown | null;
  }>("lspResponse", (event) => {
    if (!active || event.workspaceId !== workspaceId || event.server !== server) return;
    if (requestId === null) {
      if (early.size >= 16) early.delete(early.keys().next().value!);
      early.set(event.requestId, event);
    } else if (event.requestId === requestId) deliver(event);
  });
  let stop: UnlistenFn | undefined;
  try {
    stop = await Promise.race([listening, canceled]);
    const requested = await Promise.race([api.lspRequest(
      workspaceId,
      server,
      method,
      path,
      params,
      documentVersion,
      documentVersions,
    ), canceled]);
    requestId = requested.requestId;
    const buffered = early.get(requestId);
    if (buffered) deliver(buffered);
    return await Promise.race([response, canceled]);
  } finally {
    active = false;
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    if (stop) stop();
    else void listening.then((unlisten) => unlisten()).catch(() => {});
  }
}
