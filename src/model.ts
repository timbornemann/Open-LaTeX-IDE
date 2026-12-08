import {
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  api,
  asAppError,
  type Artifact,
  type BuildEvent,
  type BuildReason,
  type BuildTarget,
  type CompletionBufferSnapshot,
  type Diagnostic,
  type DocumentData,
  type ProjectCompletionSnapshot,
  type ProjectConfigUpdate,
  type ProjectOutlineSnapshot,
  type ReviewedChange,
  type TreeEntry,
  type UserSettings,
  type Workspace,
  onNative,
} from "./bridge";
import {
  normalizeBuildDiagnostics,
  normalizeLspDiagnostics,
} from "./diagnostics";
import { t } from "./i18n";
import { displayAppError, displayErrorCode } from "./errorMessages";
import { EditorDocumentHistory } from "./editorHistory";
import { containsEntry, parentDirectory } from "./explorerPaths";
import { effectiveMainDocument } from "./mainDocumentState";
import type { AutoPreviewState } from "./livePreview";
import { sourceLanguage } from "./sourceLanguage";

export type OpenDocument = DocumentData & {
  dirty: boolean;
  editVersion: number;
  documentHistory?: EditorDocumentHistory;
  formattedSaveVersion?: number;
  conflict?: { diskContent: string; diskRevision: string };
  recovered?: boolean;
};

type OpenSource = [string, OpenDocument];

function boundedSourceBuffers(entries: OpenSource[], preferredPath: string, versionFor: (path: string, document: OpenDocument) => number) {
  const buffers: CompletionBufferSnapshot[] = [];
  const excludedPaths: string[] = [];
  const encoder = new TextEncoder();
  let total = 0;
  const ordered = [...entries].sort(([a], [b]) => Number(b === preferredPath) - Number(a === preferredPath) || a.localeCompare(b));
  for (const [path, document] of ordered) {
    const version = versionFor(path, document);
    if (!version || document.content.length > 1024 * 1024 || total >= 8 * 1024 * 1024 || buffers.length >= 128) {
      excludedPaths.push(path);
      continue;
    }
    const bytes = encoder.encode(document.content).length;
    if (bytes > 1024 * 1024 || total + bytes > 8 * 1024 * 1024) {
      excludedPaths.push(path);
      continue;
    }
    total += bytes;
    buffers.push({ path, version, text: document.content });
  }
  return { buffers, excludedPaths };
}

function dirtyOutlineBuffers(documents: Record<string, OpenDocument>) {
  return Object.entries(documents).filter(([, document]) => document.dirty);
}

function outlineScope(workspaceId: string, mainPath: string, session: number, graph: number, entries: OpenSource[]) {
  return JSON.stringify([workspaceId, mainPath, session, graph,
    entries.map(([path, document]) => [path, document.editVersion]),
  ]);
}

export type Review = {
  title: string;
  changes: ReviewedChange[];
  warnings?: string[];
  apply: () => Promise<void>;
};

type AutomaticReason = Exclude<BuildReason, "manual">;
type AutoPreviewConfiguration = { epoch: number; enabled: boolean; targets: readonly BuildTarget[] };
type AutomaticAttempt = { key: string; revision: number; edits: number; reason: AutomaticReason; settingsKey: string; packageRetry?: boolean };

function buildEnvironment(settings: UserSettings): string {
  return JSON.stringify([settings.texBinPath, settings.packageInstallMode]);
}

function hasUnsavedDocuments(documents: Record<string, OpenDocument>): boolean {
  return Object.values(documents).some((document) => document.dirty || document.conflict);
}

function workspaceWithProjectConfig(
  workspace: Workspace,
  snapshot: Awaited<ReturnType<typeof api.getProjectConfig>>,
): Workspace {
  return {
    ...workspace,
    projectConfig: snapshot.projectConfig,
    projectConfigError: undefined,
    pdfEngineResolution: snapshot.pdfEngineResolution,
    mainDocumentResolution: snapshot.mainDocumentResolution,
    detectedMainDocument: snapshot.detectedMainDocument,
    mainDocumentChoices: snapshot.mainDocumentChoices,
    mainDocumentChoicesPartial: snapshot.mainDocumentChoicesPartial,
    candidates: snapshot.candidates ?? workspace.candidates,
    workspaceRevision: Math.max(workspace.workspaceRevision, snapshot.workspaceRevision),
  };
}
export type MissingRecovery = {
  path: string;
  content: string;
  savedAt: string;
};

export type PackageProposal = {
  workspaceId: string;
  initialMissingFile: string;
  mainDocument: string;
  workspaceRevision: number;
  packages: string[];
  missingFiles: string[];
  unresolvedFiles: string[];
  dynamicReferencesSkipped: boolean;
  token: string;
  manualInstruction: string;
  target: BuildTarget;
  canInstall: boolean;
  installLog?: string;
  installTruncated?: boolean;
  priorInstallError?: "failed" | "canceled";
};
export type PackagePreparation = {
  workspaceId: string;
  initialMissingFile: string;
};
export type PackageInstallation = {
  workspaceId: string;
  token: string;
  packages: string[];
  packageIndex: number;
  packageCount: number;
  log: string;
  truncated: boolean;
  canceling: boolean;
  background?: boolean;
};

type BuildLogEvent = {
  workspaceId: string;
  buildId: string;
  workspaceRevision: number;
  stream: "stdout" | "stderr";
  text: string;
  truncated: boolean;
  sequence?: number;
};

type EarlyBuildActivity = {
  workspaceRevision: number;
  target?: BuildTarget;
  progress?: BuildEvent;
  finished?: BuildEvent;
  log: string;
  logSequence: number;
  needsSnapshot?: boolean;
};

function terminalBuild(state: BuildEvent["state"]): boolean {
  return ["succeeded", "failed", "canceled", "superseded"].includes(state);
}

function buildProgressRank(state: BuildEvent["state"]): number {
  return state === "queued" ? 0 : state === "running" ? 1 : 2;
}

function advancesBuildProgress(incoming: BuildEvent, current?: BuildEvent): boolean {
  if (!current) return true;
  const difference = buildProgressRank(incoming.state) - buildProgressRank(current.state);
  if (difference) return difference > 0;
  // Pass numbers belong to individual rules. The log sequence orders those rules.
  return incoming.state === "running" && incoming.stage !== undefined &&
    (incoming.logSequence ?? -1) > (current.logSequence ?? -1);
}

function earlyActivity(
  activity: Record<string, EarlyBuildActivity>,
  buildId: string,
  workspaceRevision: number,
  target?: BuildTarget,
): EarlyBuildActivity {
  const existing = activity[buildId];
  if (existing && existing.workspaceRevision === workspaceRevision) {
    if (target) existing.target = target;
    return existing;
  }
  const created = { workspaceRevision, target, log: "", logSequence: 0 };
  activity[buildId] = created;
  const ids = Object.keys(activity);
  if (ids.length > 8) delete activity[ids[0]];
  return created;
}

function treeDirectoryVisible(
  path: string,
  expanded: Record<string, boolean>,
): boolean {
  for (let directory = path; directory; directory = parentDirectory(directory)) {
    if (expanded[directory] !== true) return false;
  }
  return true;
}

function sameTreeEntries(left: TreeEntry[], right: TreeEntry[]): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const next = right[index];
      return entry.path === next.path && entry.name === next.name &&
        entry.kind === next.kind && entry.size === next.size;
    })
  );
}

export function useWorkspace(
  settings: UserSettings,
  report: (message: string) => void,
) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const treeSnapshots = useRef(new Map<string, TreeEntry[]>());
  const loadedDirectories = useRef(new Set<string>());
  const treeRequests = useRef(new Map<string, symbol>());
  const [expanded, setExpandedState] = useState<Record<string, boolean>>({
    "": true,
  });
  const expandedRef = useRef(expanded);
  const setExpanded = useCallback(
    (update: SetStateAction<Record<string, boolean>>) => {
      const next = typeof update === "function" ? update(expandedRef.current) : update;
      expandedRef.current = next;
      setExpandedState(next);
    },
    [],
  );
  const [documents, setDocuments] = useState<Record<string, OpenDocument>>({});
  const [missingRecovery, setMissingRecovery] = useState<MissingRecovery[]>([]);
  const missingRecoveryPaths = useRef(new Set<string>());
  const documentsRef = useRef(documents);
  documentsRef.current = documents;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [tabs, setTabs] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [builds, setBuilds] = useState<
    Partial<Record<BuildTarget, BuildEvent>>
  >({});
  const [logs, setLogs] = useState<Partial<Record<BuildTarget, string>>>({});
  const [artifacts, setArtifacts] = useState<
    Partial<Record<BuildTarget, Artifact>>
  >({});
  const [review, setReview] = useState<Review | null>(null);
  const [buildSaveRequest, setBuildSaveRequest] = useState<BuildTarget | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [trustRequest, setTrustRequest] = useState<{
    request: {
      workspaceId: string;
      mainDocument: string;
      target: BuildTarget;
      profileId: string;
      reason: BuildReason;
      workspaceRevision: number;
    };
    fingerprint: string;
    reviewText: string;
  } | null>(null);
  const [packageRequest, setPackageRequest] = useState<PackageProposal | null>(null);
  const [packagePreparation, setPackagePreparation] = useState<PackagePreparation | null>(null);
  const [packageInstall, setPackageInstall] = useState<PackageInstallation | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [autoConfiguration, setAutoConfiguration] = useState<AutoPreviewConfiguration>({ epoch: 0, enabled: true, targets: [] });
  const autoConfigurationRef = useRef(autoConfiguration);
  const [autoPreview, setAutoPreview] = useState<Partial<Record<BuildTarget, AutoPreviewState>>>({});
  const [checkedArtifacts, setCheckedArtifacts] = useState<Partial<Record<BuildTarget, boolean>>>({});
  const artifactRestores = useRef(new Map<BuildTarget, { revision: number; found: Promise<boolean> }>());
  const [scheduleTick, setScheduleTick] = useState(0);
  const wakeBuildSchedule = useCallback(() => setScheduleTick((tick) => tick + 1), []);
  const autoAttempts = useRef<Partial<Record<BuildTarget, AutomaticAttempt>>>({});
  const manualAttempts = useRef<Partial<Record<BuildTarget, string>>>({});
  const automaticPreparation = useRef<AutomaticAttempt | null>(null);
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveEdits = useRef(new Map<string, number>());
  const composingDocuments = useRef(new Set<string>());
  const lastEditAt = useRef(Number.NEGATIVE_INFINITY);
  const editGeneration = useRef(0);
  const lastEditorSave = useRef<number | null>(null);
  const intervalRevision = useRef<number | null>(null);
  const recoveryTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>(
    {},
  );
  const recoveryPending = useRef<
    Record<string, { workspaceId: string; content: string }>
  >({});
  const recoveryWrites = useRef<Partial<Record<string, Promise<void>>>>({});
  const editVersions = useRef<Record<string, number>>({});
  const diskRevisions = useRef<Record<string, string>>({});
  const lspVersions = useRef<Record<string, number>>({});
  const texlabGeneration = useRef(0);
  const [texlabEpoch, setTexlabEpoch] = useState(0);
  const completionGraphGeneration = useRef(0);
  const [completionGraphEpoch, setCompletionGraphEpoch] = useState(0);
  const lspTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const sessionEpoch = useRef(0);
  const openLanguageDocument = useCallback((workspaceId: string, path: string, content: string) => {
    const language = sourceLanguage(path);
    if (!language) return;
    lspVersions.current[path] = 1;
    void api.lspOpenDocument(workspaceId, path, language, content, 1).catch(() => {});
  }, []);
  const syncLanguageDocument = useCallback((workspaceId: string, path: string, content: string, delay = 0) => {
    const previousVersion = lspVersions.current[path];
    if (previousVersion === undefined) return;
    clearTimeout(lspTimers.current[path]);
    const version = previousVersion + 1;
    lspVersions.current[path] = version;
    const epoch = sessionEpoch.current;
    const send = () => {
      if (sessionEpoch.current === epoch && workspaceRef.current?.workspaceId === workspaceId &&
          lspVersions.current[path] === version) {
        delete lspTimers.current[path];
        void api.lspChangeDocument(workspaceId, path, content, version).catch(() => {});
      }
    };
    if (delay) lspTimers.current[path] = setTimeout(send, delay);
    else send();
    return version;
  }, []);
  const closeLanguageDocument = useCallback((workspaceId: string | undefined, path: string) => {
    clearTimeout(lspTimers.current[path]);
    delete lspTimers.current[path];
    if (lspVersions.current[path] === undefined) return;
    delete lspVersions.current[path];
    if (workspaceId) void api.lspCloseDocument(workspaceId, path).catch(() => {});
  }, []);
  const configureAutoPreview = useCallback((targets: readonly BuildTarget[], enabled: boolean) => {
    const current = autoConfigurationRef.current;
    const epoch = sessionEpoch.current;
    if (current.epoch === epoch && current.enabled === enabled &&
      current.targets.length === targets.length && current.targets.every((target, index) => target === targets[index])) return;
    const next = { epoch, enabled, targets };
    autoConfigurationRef.current = next;
    if (!enabled) clearTimeout(autoSaveTimer.current);
    setAutoConfiguration(next);
  }, []);
  const setAutoPreviewState = useCallback((target: BuildTarget, state?: AutoPreviewState) => {
    setAutoPreview((old) => old[target] === state ? old : { ...old, [target]: state });
  }, []);
  const setDocumentComposing = useCallback((path: string, composing: boolean) => {
    if (composing === composingDocuments.current.has(path)) return;
    if (composing) {
      composingDocuments.current.add(path);
      clearTimeout(autoSaveTimer.current);
    } else {
      composingDocuments.current.delete(path);
      lastEditAt.current = Date.now();
    }
    wakeBuildSchedule();
  }, [wakeBuildSchedule]);
  const completionSnapshot = useCallback((path: string, includeBuffers = true): ProjectCompletionSnapshot | null => {
    const w = workspaceRef.current;
    const activeVersion = lspVersions.current[path];
    if (!w || !documentsRef.current[path] || !activeVersion) return null;
    const mainPath = effectiveMainDocument(w) || undefined;
    const entries = Object.entries(documentsRef.current)
      .filter(([name]) => sourceLanguage(name) !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const scope = JSON.stringify([w.workspaceId, sessionEpoch.current, completionGraphGeneration.current,
      mainPath, texlabGeneration.current,
      entries.map(([name, doc]) => [name, lspVersions.current[name], doc.editVersion])]);
    const versions = entries.map(([name]) => ({ path: name, version: lspVersions.current[name] }));
    const documentVersions = versions.length <= 128 && versions.every((item) => item.version > 0) ? versions : null;
    const { buffers, excludedPaths } = includeBuffers
      ? boundedSourceBuffers(entries, path, (name) => lspVersions.current[name])
      : { buffers: [], excludedPaths: [] };
    return { workspaceId: w.workspaceId, activePath: path, activeVersion, mainPath, buffers, excludedPaths, documentVersions, partial: excludedPaths.length > 0, scope };
  }, []);
  const projectOutlineSnapshot = useCallback((includeBuffers = true): ProjectOutlineSnapshot | null => {
    const w = workspaceRef.current;
    const mainPath = effectiveMainDocument(w);
    if (!w || !mainPath) return null;
    const entries = dirtyOutlineBuffers(documentsRef.current);
    const scope = outlineScope(w.workspaceId, mainPath, sessionEpoch.current, completionGraphGeneration.current, entries);
    if (!includeBuffers) return { workspaceId: w.workspaceId, mainPath, buffers: [], excludedPaths: [], partial: false, scope };
    const { buffers, excludedPaths } = boundedSourceBuffers(entries, mainPath, (_path, doc) => doc.editVersion + 1);
    if (excludedPaths.length > 512) {
      return { workspaceId: w.workspaceId, mainPath, buffers: [], excludedPaths: [mainPath], partial: true, scope };
    }
    return { workspaceId: w.workspaceId, mainPath, buffers, excludedPaths, partial: false, scope };
  }, []);
  const projectOutlineMain = effectiveMainDocument(workspace);
  const projectOutlineKey = workspace && projectOutlineMain
    ? outlineScope(workspace.workspaceId, projectOutlineMain, sessionEpoch.current, completionGraphEpoch, dirtyOutlineBuffers(documents))
    : "";
  // Active edits are handled by CodeMirror; changes elsewhere invalidate an open list.
  const completionContextKey = (path: string) => JSON.stringify([
    workspace?.workspaceId, sessionEpoch.current, completionGraphEpoch,
    effectiveMainDocument(workspace), texlabEpoch,
    Object.entries(documents)
      .filter(([name]) => name !== path && sourceLanguage(name) !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, doc]) => [name, lspVersions.current[name], doc.editVersion]),
  ]);
  const pendingSaves = useRef<Partial<Record<string, Promise<void>>>>({});
  const pendingProjectConfig = useRef<{ epoch: number; write: Promise<Workspace | null> } | null>(null);
  const buildRequests = useRef<Record<BuildTarget, number>>({
    pdf: 0,
    html: 0,
  });
  const activeBuildIds = useRef<Partial<Record<BuildTarget, string>>>({});
  const activeBuildMainDocuments = useRef<Partial<Record<BuildTarget, string>>>({});
  const activeBuildInputs = useRef<Partial<Record<BuildTarget, { edits: number; automatic?: AutomaticAttempt; settingsKey: string }>>>({});
  const preparationSequence = useRef(0);
  const installInFlight = useRef<string | null>(null);
  const cancelingInstallTokens = useRef(new Set<string>());
  const pendingBuildRequests = useRef<Record<BuildTarget, boolean>>({
    pdf: false,
    html: false,
  });
  const pendingBuildRevisions = useRef<Partial<Record<BuildTarget, number>>>({});
  const activeBuildRevisions = useRef<Partial<Record<BuildTarget, number>>>({});
  const earlyBuildActivity = useRef<Record<string, EarlyBuildActivity>>({});
  const logCursors = useRef<
    Partial<Record<BuildTarget, { buildId: string; revision: number; sequence: number }>>
  >({});
  const logRefreshes = useRef(new Set<string>());
  const handleFinished = useRef<(event: BuildEvent) => void>(() => {});
  const artifactRequests = useRef<Record<BuildTarget, number>>({
    pdf: 0,
    html: 0,
  });
  const artifactStale = useRef<Record<BuildTarget, boolean>>({
    pdf: false,
    html: false,
  });
  const successfulBuildIds = useRef<Partial<Record<BuildTarget, string>>>({});
  const processedBuildIds = useRef<Set<string>>(new Set());

  const automaticCurrent = useCallback((target: BuildTarget, attempt: AutomaticAttempt, epoch: number) => {
    const configuration = autoConfigurationRef.current;
    return epoch === sessionEpoch.current && configuration.epoch === epoch && configuration.enabled &&
      configuration.targets.includes(target) && autoAttempts.current[target] === attempt &&
      settingsRef.current.previewMode === attempt.reason && buildEnvironment(settingsRef.current) === attempt.settingsKey &&
      workspaceRef.current?.workspaceRevision === attempt.revision &&
      editGeneration.current === attempt.edits && !composingDocuments.current.size &&
      !hasUnsavedDocuments(documentsRef.current) && Object.keys(pendingSaves.current).length === 0;
  }, []);

  const markArtifactStale = useCallback((target?: BuildTarget) => {
    const targets: BuildTarget[] = target ? [target] : ["pdf", "html"];
    for (const item of targets) artifactStale.current[item] = true;
    setArtifacts((old) => {
      if (!targets.some((item) => old[item] && !old[item]!.stale)) return old;
      const next = { ...old };
      for (const item of targets)
        if (next[item]) next[item] = { ...next[item]!, stale: true };
      return next;
    });
  }, []);

  const applyLogSnapshot = useCallback(
    (
      target: BuildTarget,
      buildId: string,
      revision: number,
      log: string,
      sequence?: number,
    ) => {
      const cursor = logCursors.current[target];
      if (
        !cursor ||
        cursor.buildId !== buildId ||
        cursor.revision !== revision ||
        typeof sequence !== "number" ||
        sequence < cursor.sequence
      )
        return;
      cursor.sequence = sequence;
      setLogs((old) => ({ ...old, [target]: log }));
    },
    [],
  );

  const applyBuildProgress = useCallback((event: BuildEvent) => {
    setBuilds((old) => {
      const current = old[event.target];
      return current?.buildId === event.buildId && !advancesBuildProgress(event, current)
        ? old
        : { ...old, [event.target]: event };
    });
  }, []);

  const applyBuildSnapshot = useCallback((
    target: BuildTarget,
    buildId: string,
    revision: number,
    snapshot: Awaited<ReturnType<typeof api.getBuild>>,
  ) => {
    if (
      snapshot.workspaceId !== workspaceRef.current?.workspaceId ||
      snapshot.target !== target ||
      snapshot.buildId !== buildId ||
      snapshot.workspaceRevision !== revision ||
      activeBuildIds.current[target] !== buildId ||
      activeBuildRevisions.current[target] !== revision ||
      processedBuildIds.current.has(buildId)
    ) return;
    if (terminalBuild(snapshot.state)) {
      handleFinished.current(snapshot);
      return;
    }
    applyBuildProgress(snapshot);
    applyLogSnapshot(target, buildId, revision, snapshot.log, snapshot.logSequence);
  }, [applyBuildProgress, applyLogSnapshot]);

  const flushRecovery = useCallback(async (path: string): Promise<void> => {
    clearTimeout(recoveryTimers.current[path]);
    delete recoveryTimers.current[path];
    const pending = recoveryPending.current[path];
    if (!pending) {
      await recoveryWrites.current[path];
      return;
    }
    delete recoveryPending.current[path];
    const previous = recoveryWrites.current[path];
    const task = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(() => api.storeRecovery(pending.workspaceId, path, pending.content))
      .then(() => undefined);
    recoveryWrites.current[path] = task;
    try {
      await task;
    } finally {
      if (recoveryWrites.current[path] === task)
        delete recoveryWrites.current[path];
    }
  }, []);

  const dropRecovery = useCallback(async (path: string): Promise<void> => {
    clearTimeout(recoveryTimers.current[path]);
    delete recoveryTimers.current[path];
    delete recoveryPending.current[path];
    await recoveryWrites.current[path];
  }, []);

  const updateTreeDirectory = useCallback(
    (folder: string, entries: TreeEntry[], complete: boolean) => {
      const previous = treeSnapshots.current.get(folder);
      if (previous && sameTreeEntries(previous, entries)) return;
      if (complete && previous) {
        const directories = new Set(
          entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
        );
        const removed = previous.filter(
          (entry) => entry.kind === "directory" && !directories.has(entry.path),
        );
        if (removed.length) {
          const isRemoved = (path: string) =>
            removed.some((entry) => containsEntry(entry.path, path));
          for (const cached of treeSnapshots.current.keys()) {
            if (isRemoved(cached)) treeSnapshots.current.delete(cached);
          }
          for (const loaded of loadedDirectories.current) {
            if (isRemoved(loaded)) loadedDirectories.current.delete(loaded);
          }
          for (const pending of treeRequests.current.keys()) {
            if (isRemoved(pending)) treeRequests.current.delete(pending);
          }
          const withoutRemoved = (state: Record<string, boolean>) =>
            Object.fromEntries(Object.entries(state).filter(([path]) => !isRemoved(path)));
          setTreeLoading(withoutRemoved);
          setExpanded(withoutRemoved);
        }
      }
      treeSnapshots.current.set(folder, entries);
      setTree(Array.from(treeSnapshots.current.values()).flat());
    },
    [setExpanded],
  );

  const readTreeDirectory = useCallback(
    async (folder: string, firstPageReady?: () => void) => {
      const w = workspaceRef.current;
      if (!w) return;
      const epoch = sessionEpoch.current;
      const request = Symbol(folder);
      const isCurrent = () =>
        workspaceRef.current?.workspaceId === w.workspaceId &&
        sessionEpoch.current === epoch &&
        treeRequests.current.get(folder) === request;
      treeRequests.current.set(folder, request);
      loadedDirectories.current.delete(folder);
      const hasSnapshot = treeSnapshots.current.has(folder);
      if (!hasSnapshot) {
        setTreeLoading((old) => old[folder] === true ? old : { ...old, [folder]: true });
      }
      // A new directory loads progressively. An existing directory keeps its
      // current rows until the replacement pages describe one whole snapshot.
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const entries: TreeEntry[] = [];
          let revision: number | undefined;
          let cursor: number | null = 0;
          while (cursor !== null) {
            const page = await api.listTree(w.workspaceId, folder, cursor);
            if (!isCurrent()) return;
            if (
              page.workspaceRevision < w.workspaceRevision ||
              (revision !== undefined && page.workspaceRevision !== revision)
            ) break;
            if (
              page.nextCursor !== null &&
              (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor)
            ) {
              throw new Error("Invalid directory cursor");
            }
            revision = page.workspaceRevision;
            entries.push(...page.entries);
            cursor = page.nextCursor;
            if (cursor === null || (!hasSnapshot && attempt === 0)) {
              updateTreeDirectory(folder, [...entries], cursor === null);
            }
            if (firstPageReady) {
              firstPageReady();
              firstPageReady = undefined;
            }
          }
          if (cursor === null) {
            loadedDirectories.current.add(folder);
            return;
          }
        }
      } catch (error) {
        if (isCurrent()) report(displayAppError(error, settings.language));
      } finally {
        if (isCurrent()) {
          treeRequests.current.delete(folder);
          setTreeLoading((old) => old[folder] === true ? { ...old, [folder]: false } : old);
        }
      }
    },
    [report, settings.language, updateTreeDirectory],
  );
  const refreshTree = useCallback(
    async (directory?: string) => {
      const epoch = sessionEpoch.current;
      const current = expandedRef.current;
      const directories = directory !== undefined
        ? [directory]
        : ["", ...Object.keys(current).filter((path) => path && current[path] === true)];
      for (const folder of directories) {
        if (sessionEpoch.current !== epoch) return;
        if (directory !== undefined || treeDirectoryVisible(folder, expandedRef.current)) {
          await readTreeDirectory(folder);
        }
      }
    },
    [readTreeDirectory],
  );
  const ensureTree = useCallback(
    async (directory: string) => {
      const epoch = sessionEpoch.current;
      const descendants = Object.keys(expandedRef.current).filter((path) =>
        path && path !== directory && (!directory || containsEntry(directory, path)),
      );
      for (const folder of [directory, ...descendants]) {
        if (sessionEpoch.current !== epoch) return;
        if (folder !== directory && !treeDirectoryVisible(folder, expandedRef.current)) continue;
        if (!loadedDirectories.current.has(folder) && !treeRequests.current.has(folder)) {
          await readTreeDirectory(folder);
        }
      }
    },
    [readTreeDirectory],
  );
  const cancelTreeLoad = useCallback((directory: string) => {
    const canceled = Array.from(treeRequests.current.keys()).filter((path) =>
      !directory || containsEntry(directory, path),
    );
    if (!canceled.length) return;
    for (const path of canceled) treeRequests.current.delete(path);
    const canceledLoading = Object.fromEntries(canceled.map((path) => [path, false]));
    setTreeLoading((old) => ({ ...old, ...canceledLoading }));
  }, []);
  const refreshChangedTree = useCallback(
    async (paths?: string[]) => {
      if (!paths?.length) {
        await refreshTree();
        return;
      }
      const changes = paths.filter((path) => path && !path.split("/").includes(".open-latex-ide"));
      if (!changes.length) return;
      const folders = new Set(changes.map(parentDirectory));
      // A directory can be replaced as a whole without events for its files.
      for (const folder of [...treeSnapshots.current.keys(), ...treeRequests.current.keys()]) {
        if (changes.some((path) => containsEntry(path, folder))) folders.add(folder);
      }
      const epoch = sessionEpoch.current;
      for (const folder of Array.from(folders).sort((a, b) => a.length - b.length)) {
        if (sessionEpoch.current !== epoch) return;
        loadedDirectories.current.delete(folder);
        if (treeRequests.current.has(folder) || treeDirectoryVisible(folder, expandedRef.current)) {
          await readTreeDirectory(folder);
        }
      }
    },
    [readTreeDirectory, refreshTree],
  );

  const loadWorkspace = useCallback(
    async (w: Workspace | null) => {
      clearTimeout(autoSaveTimer.current);
      await Promise.all(
        Object.keys(recoveryPending.current).map(flushRecovery),
      );
      await Promise.all(Object.values(recoveryWrites.current));
      sessionEpoch.current += 1;
      const epoch = sessionEpoch.current;
      Object.values(lspTimers.current).forEach(clearTimeout);
      saveEdits.current.clear();
      composingDocuments.current.clear();
      lastEditAt.current = Number.NEGATIVE_INFINITY;
      editGeneration.current = 0;
      lastEditorSave.current = null;
      intervalRevision.current = null;
      autoAttempts.current = {};
      manualAttempts.current = {};
      automaticPreparation.current = null;
      const configuration = { epoch, enabled: autoConfigurationRef.current.enabled, targets: [] };
      autoConfigurationRef.current = configuration;
      setAutoConfiguration(configuration);
      setAutoPreview({});
      setCheckedArtifacts({});
      artifactRestores.current.clear();
      recoveryTimers.current = {};
      recoveryPending.current = {};
      recoveryWrites.current = {};
      lspTimers.current = {};
      pendingSaves.current = {};
      activeBuildIds.current = {};
      activeBuildRevisions.current = {};
      pendingBuildRequests.current = { pdf: false, html: false };
      pendingBuildRevisions.current = {};
      earlyBuildActivity.current = {};
      logCursors.current = {};
      logRefreshes.current.clear();
      buildRequests.current = { pdf: 0, html: 0 };
      activeBuildMainDocuments.current = {};
      activeBuildInputs.current = {};
      preparationSequence.current += 1;
      installInFlight.current = null;
      cancelingInstallTokens.current.clear();
      artifactRequests.current = { pdf: 0, html: 0 };
      artifactStale.current = { pdf: false, html: false };
      successfulBuildIds.current = {};
      processedBuildIds.current.clear();
      setWorkspace(w);
      workspaceRef.current = w;
      setTree([]);
      treeSnapshots.current.clear();
      loadedDirectories.current.clear();
      treeRequests.current.clear();
      setTreeLoading({});
      setExpanded({ "": true });
      documentsRef.current = {};
      setDocuments({});
      setMissingRecovery([]);
      missingRecoveryPaths.current.clear();
      editVersions.current = {};
      diskRevisions.current = {};
      lspVersions.current = {};
      texlabGeneration.current += 1;
      setTabs([]);
      setActive(null);
      setDiagnostics([]);
      setBuilds({});
      setBuildSaveRequest(null);
      setArtifacts({});
      setTrustRequest(null);
      setPackageRequest(null);
      setPackagePreparation(null);
      setPackageInstall(null);
      if (!w) return;
      try {
        await new Promise<void>((resolve) => {
          void readTreeDirectory("", resolve).then(resolve);
        });
        if (
          workspaceRef.current?.workspaceId !== w.workspaceId ||
          sessionEpoch.current !== epoch
        )
          return;
        const recovery = await api.listRecovery(w.workspaceId);
        for (const item of recovery.buffers) {
          try {
            const disk = await api.readDocument(w.workspaceId, item.path);
            if (
              workspaceRef.current?.workspaceId !== w.workspaceId ||
              sessionEpoch.current !== epoch
            )
              return;
            editVersions.current[item.path] = 1;
            diskRevisions.current[item.path] = disk.revision;
            const recovered: OpenDocument = {
              ...disk,
              content: item.content,
              dirty: true,
              editVersion: 1,
              documentHistory: new EditorDocumentHistory(),
              recovered: true,
              conflict:
                item.content !== disk.content
                  ? { diskContent: disk.content, diskRevision: disk.revision }
                  : undefined,
            };
            documentsRef.current = {
              ...documentsRef.current,
              [item.path]: recovered,
            };
            setDocuments(documentsRef.current);
            setTabs((old) =>
              old.includes(item.path) ? old : [...old, item.path],
            );
            setActive(item.path);
            openLanguageDocument(w.workspaceId, item.path, item.content);
          } catch (error) {
            if (sessionEpoch.current !== epoch) return;
            if (asAppError(error).code === "FILE_NOT_FOUND")
              missingRecoveryPaths.current.add(item.path);
            else report(displayAppError(error, settings.language));
            setMissingRecovery((old) => [...old, item]);
          }
        }
      } catch (error) {
        if (sessionEpoch.current === epoch) report(displayAppError(error, settings.language));
      }
    },
    [report, flushRecovery, settings.language, readTreeDirectory, setExpanded, openLanguageDocument],
  );

  const openDocument = useCallback(
    async (path: string, shouldActivate: () => boolean = () => true): Promise<"opened" | "binary" | "error"> => {
      const w = workspaceRef.current;
      if (!w) return "error";
      if (missingRecoveryPaths.current.has(path)) return "error";
      const epoch = sessionEpoch.current;
      if (!documentsRef.current[path]) {
        try {
          const data = await api.readDocument(w.workspaceId, path);
          if (
            workspaceRef.current?.workspaceId !== w.workspaceId ||
            sessionEpoch.current !== epoch ||
            !shouldActivate()
          )
            return "error";
          if (!documentsRef.current[path]) {
            if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(data.content))
              return "binary";
            diskRevisions.current[path] = data.revision;
            const next = {
              ...documentsRef.current,
              [path]: { ...data, dirty: false, editVersion: 0, documentHistory: new EditorDocumentHistory() },
            };
            documentsRef.current = next;
            setDocuments(next);
            openLanguageDocument(w.workspaceId, path, data.content);
          }
        } catch (error) {
          if (asAppError(error).code === "NOT_TEXT") return "binary";
          report(displayAppError(error, settings.language));
          return "error";
        }
      }
      if (sessionEpoch.current !== epoch || !shouldActivate()) return "error";
      setTabs((old) => (old.includes(path) ? old : [...old, path]));
      setActive(path);
      return "opened";
    },
    [report, settings.language, openLanguageDocument],
  );
  const restoreMissingRecovery = useCallback(
    async (path: string, destination: string): Promise<string | null> => {
      const w = workspaceRef.current;
      const item = missingRecovery.find((candidate) => candidate.path === path);
      if (!w || !item)
        throw new Error(t(settings.language, "recoveryUnavailable"));
      const epoch = sessionEpoch.current;
      const newPath = destination.trim();
      if (!newPath || newPath === path)
        throw new Error(t(settings.language, "recoveryDifferentPath"));
      await api.createEntry(w.workspaceId, newPath, "file", item.content);
      if (sessionEpoch.current !== epoch) return null;
      const opened = await openDocument(newPath);
      if (opened !== "opened")
        throw new Error(t(settings.language, "recoveryOpenFailed"));
      await api.clearRecovery(w.workspaceId, path);
      if (sessionEpoch.current !== epoch) return null;
      missingRecoveryPaths.current.delete(path);
      setMissingRecovery((old) =>
        old.filter((candidate) => candidate.path !== path),
      );
      await refreshTree();
      return newPath;
    },
    [missingRecovery, openDocument, refreshTree, settings.language],
  );
  const closeDocuments = useCallback(
    async (
      paths: string[],
      discardDirty = false,
      stillClosing: () => boolean = () => true,
    ): Promise<boolean> => {
      if (!paths.length) return stillClosing();
      const closing = new Set(paths);
      const snapshots = new Map(paths.map((path) => [path, documentsRef.current[path]]));
      if (paths.some((path) => pendingSaves.current[path])) {
        report(t(settings.language, "waitForSave"));
        return false;
      }
      if (!discardDirty && paths.some((path) => snapshots.get(path)?.dirty)) return false;
      const w = workspaceRef.current;
      const epoch = sessionEpoch.current;
      const sameWorkspace = () => sessionEpoch.current === epoch && workspaceRef.current?.workspaceId === w?.workspaceId;
      const canFinish = () => sameWorkspace() && stillClosing() && paths.every((path) => {
        const before = snapshots.get(path);
        const after = documentsRef.current[path];
        return !pendingSaves.current[path] && before?.editVersion === after?.editVersion &&
          before?.documentHistory === after?.documentHistory &&
          before?.revision === after?.revision && before?.dirty === after?.dirty &&
          before?.content === after?.content && before?.conflict?.diskRevision === after?.conflict?.diskRevision;
      });
      const restoreRecovery = async () => {
        if (!w || !sameWorkspace()) return;
        const dirty = paths.filter((path) => documentsRef.current[path]?.dirty);
        for (const path of dirty)
          recoveryPending.current[path] = { workspaceId: w.workspaceId, content: documentsRef.current[path].content };
        await Promise.allSettled(dirty.map((path) => flushRecovery(path)));
      };
      if (!canFinish()) return false;
      try {
        const dropped = await Promise.allSettled(paths.map((path) => dropRecovery(path)));
        const failedDrop = dropped.find((result) => result.status === "rejected");
        if (failedDrop) throw failedDrop.reason;
        if (w && canFinish()) {
          const cleared = await Promise.allSettled(paths.filter((path) => snapshots.get(path)?.dirty)
            .map((path) => api.clearRecovery(w.workspaceId, path)));
          const failedClear = cleared.find((result) => result.status === "rejected");
          if (failedClear) throw failedClear.reason;
        }
      } catch (error) {
        await restoreRecovery();
        throw error;
      }
      if (!canFinish()) {
        await restoreRecovery();
        return false;
      }
      const remaining = { ...documentsRef.current };
      for (const path of closing) {
        saveEdits.current.delete(path);
        composingDocuments.current.delete(path);
        delete diskRevisions.current[path];
        closeLanguageDocument(w?.workspaceId, path);
        delete remaining[path];
      }
      documentsRef.current = remaining;
      setDocuments(remaining);
      setTabs((old) => old.filter((item) => !closing.has(item)));
      setActive((old) => old && closing.has(old) ? (tabs.find((item) => !closing.has(item)) ?? null) : old);
      return true;
    },
    [tabs, report, dropRecovery, flushRecovery, settings.language, closeLanguageDocument],
  );
  const closeDocument = useCallback((path: string, discardDirty = false) =>
    closeDocuments([path], discardDirty), [closeDocuments]);
  const saveDocument = useCallback(
    (path: string, options?: { preserveText?: boolean }): Promise<void> => {
      const epoch = sessionEpoch.current;
      const prior = pendingSaves.current[path];
      if (prior)
        return prior.then(() =>
          sessionEpoch.current === epoch && documentsRef.current[path]?.dirty ? saveDocument(path, options) : undefined,
        );
      const w = workspaceRef.current;
      const doc = documentsRef.current[path];
      if (!w || !doc?.dirty) return Promise.resolve();
      const snapshot = {
        content: doc.content,
        editVersion: editVersions.current[path] ?? doc.editVersion,
        revision: diskRevisions.current[path] ?? doc.revision,
      };
      if (saveEdits.current.get(path) === snapshot.editVersion) saveEdits.current.delete(path);
      const task = (async () => {
        let formattingWarning: string | undefined;
        try {
          if (settings.formatOnSave && !options?.preserveText && /\.(?:tex|ltx|sty|cls|tikz|bib)$/i.test(path)) {
            try {
              const formatted = await api.formatDocument(w.workspaceId, path, snapshot.content);
              snapshot.content = formatted.content;
            } catch (error) {
              formattingWarning = displayAppError(error, settings.language, "formatFailed");
            }
            if (
              sessionEpoch.current !== epoch ||
              documentsRef.current[path]?.documentHistory !== doc.documentHistory ||
              editVersions.current[path] !== snapshot.editVersion
            )
              return;
          }
          const saved = await api.saveDocument(
            w.workspaceId,
            path,
            snapshot.content,
            snapshot.revision,
          );
          if (
            sessionEpoch.current !== epoch ||
            workspaceRef.current?.workspaceId !== w.workspaceId ||
            documentsRef.current[path]?.documentHistory !== doc.documentHistory
          )
            return;
          diskRevisions.current[path] = saved.revision;
          lastEditorSave.current = saved.workspaceRevision;
          const newerEdit = editVersions.current[path] !== snapshot.editVersion;
          if (formattingWarning && !newerEdit) {
            report(t(settings.language, "savedWithoutFormatting").replace("{reason}", formattingWarning));
          }
          let formattedSaveVersion: number | undefined;
          const current = documentsRef.current[path];
          if (!newerEdit && current && current.content !== snapshot.content) {
            current.documentHistory?.reconcile(snapshot.content);
            formattedSaveVersion = syncLanguageDocument(w.workspaceId, path, snapshot.content);
          }
          const savedDocument = (current: OpenDocument): OpenDocument => ({
            ...current,
            content: newerEdit ? current.content : snapshot.content,
            revision: saved.revision,
            workspaceRevision: saved.workspaceRevision,
            dirty: newerEdit,
            formattedSaveVersion,
            recovered: newerEdit,
            conflict: undefined,
          });
          if (documentsRef.current[path])
            documentsRef.current = {
              ...documentsRef.current,
              [path]: savedDocument(documentsRef.current[path]),
            };
          setDocuments((old) =>
            old[path]
              ? {
                  ...old,
                  [path]: savedDocument(old[path]),
                }
              : old,
          );
          workspaceRef.current = {
            ...workspaceRef.current!,
            workspaceRevision: Math.max(
              workspaceRef.current!.workspaceRevision,
              saved.workspaceRevision,
            ),
          };
          setWorkspace((old) =>
            old?.workspaceId === w.workspaceId
              ? {
                  ...old,
                  workspaceRevision: Math.max(
                    old.workspaceRevision,
                    saved.workspaceRevision,
                  ),
                }
              : old,
          );
          if (!newerEdit) {
            await dropRecovery(path);
            await api.clearRecovery(w.workspaceId, path);
            if (
              editVersions.current[path] !== snapshot.editVersion &&
              documentsRef.current[path]
            ) {
              recoveryPending.current[path] = {
                workspaceId: w.workspaceId,
                content: documentsRef.current[path].content,
              };
              await flushRecovery(path);
            }
          }
        } catch (error) {
          if (sessionEpoch.current !== epoch) return;
          const failure = asAppError(error);
          if (failure.code === "EXTERNAL_CHANGE" && failure.detail) {
            try {
              const conflict = JSON.parse(failure.detail) as {
                diskContent: string;
                diskRevision: string;
              };
              const current = documentsRef.current[path];
              if (current) documentsRef.current = { ...documentsRef.current, [path]: { ...current, conflict } };
              setDocuments((old) =>
                old[path]
                  ? { ...old, [path]: { ...old[path], conflict } }
                  : old,
              );
            } catch {
              report(displayAppError(error, settings.language, "externalConflict"));
            }
          } else report(displayAppError(error, settings.language));
        }
      })();
      const tracked = task.finally(() => {
        if (pendingSaves.current[path] === tracked) {
          delete pendingSaves.current[path];
          wakeBuildSchedule();
        }
      });
      pendingSaves.current[path] = tracked;
      return tracked;
    },
    [
      report,
      dropRecovery,
      flushRecovery,
      settings.formatOnSave,
      settings.language,
      wakeBuildSchedule,
      syncLanguageDocument,
    ],
  );
  const changeDocument = useCallback(
    (path: string, content: string) => {
      const w = workspaceRef.current;
      if (!w) return;
      const current = documentsRef.current[path];
      if (!current || current.content === content) return;
      markArtifactStale();
      editVersions.current[path] = (editVersions.current[path] ?? 0) + 1;
      editGeneration.current += 1;
      lastEditAt.current = Date.now();
      clearTimeout(autoSaveTimer.current);
      saveEdits.current.set(path, editVersions.current[path]);
      const next = {
        ...documentsRef.current,
        [path]: {
          ...current,
          content,
          dirty: true,
          editVersion: editVersions.current[path],
        },
      };
      documentsRef.current = next;
      setDocuments(next);
      recoveryPending.current[path] = { workspaceId: w.workspaceId, content };
      clearTimeout(recoveryTimers.current[path]);
      recoveryTimers.current[path] = setTimeout(
        () => void flushRecovery(path).catch(() => {}),
        250,
      );
      syncLanguageDocument(w.workspaceId, path, content, 220);
    },
    [
      flushRecovery,
      markArtifactStale,
      syncLanguageDocument,
    ],
  );
  const resolveConflict = useCallback(
    async (path: string, keepMine: boolean) => {
      const w = workspaceRef.current;
      const doc = documentsRef.current[path];
      const conflict = doc?.conflict;
      if (!w || !doc || !conflict) return;
      const epoch = sessionEpoch.current;
      const version = editVersions.current[path] ?? doc.editVersion;
      if (!keepMine) {
        diskRevisions.current[path] = conflict.diskRevision;
        saveEdits.current.delete(path);
        const next = { ...documentsRef.current, [path]: {
          ...doc, content: conflict.diskContent, revision: conflict.diskRevision, dirty: false, conflict: undefined,
          documentHistory: new EditorDocumentHistory(),
        } };
        documentsRef.current = next;
        setDocuments(next);
        syncLanguageDocument(w.workspaceId, path, conflict.diskContent);
        await dropRecovery(path);
        await api.clearRecovery(w.workspaceId, path);
        if (
          sessionEpoch.current === epoch &&
          editVersions.current[path] !== version &&
          documentsRef.current[path]
        ) {
          recoveryPending.current[path] = {
            workspaceId: w.workspaceId,
            content: documentsRef.current[path].content,
          };
          await flushRecovery(path);
        }
        return;
      }
      const saved = await api.saveDocument(
        w.workspaceId,
        path,
        doc.content,
        conflict.diskRevision,
      );
      if (
        sessionEpoch.current !== epoch ||
        workspaceRef.current?.workspaceId !== w.workspaceId ||
        documentsRef.current[path]?.documentHistory !== doc.documentHistory
      )
        return;
      diskRevisions.current[path] = saved.revision;
      lastEditorSave.current = saved.workspaceRevision;
      workspaceRef.current = {
        ...workspaceRef.current!,
        workspaceRevision: Math.max(
          workspaceRef.current!.workspaceRevision,
          saved.workspaceRevision,
        ),
      };
      setWorkspace((old) =>
        old?.workspaceId === w.workspaceId
          ? {
              ...old,
              workspaceRevision: Math.max(
                old.workspaceRevision,
                saved.workspaceRevision,
              ),
            }
          : old,
      );
      const newerEdit = editVersions.current[path] !== version;
      if (!newerEdit) saveEdits.current.delete(path);
      setDocuments((old) =>
        old[path]
          ? {
              ...old,
              [path]: {
                ...old[path],
                revision: saved.revision,
                workspaceRevision: saved.workspaceRevision,
                dirty: newerEdit,
                conflict: undefined,
              },
            }
          : old,
      );
      if (newerEdit) {
        const latest = documentsRef.current[path]?.content;
        if (latest !== undefined) {
          recoveryPending.current[path] = {
            workspaceId: w.workspaceId,
            content: latest,
          };
          await flushRecovery(path);
        }
      } else {
        await dropRecovery(path);
        await api.clearRecovery(w.workspaceId, path);
        if (
          sessionEpoch.current === epoch &&
          editVersions.current[path] !== version &&
          documentsRef.current[path]
        ) {
          recoveryPending.current[path] = {
            workspaceId: w.workspaceId,
            content: documentsRef.current[path].content,
          };
          await flushRecovery(path);
        }
      }
    },
    [
      dropRecovery,
      flushRecovery,
      syncLanguageDocument,
    ],
  );

  const refreshConfig = useCallback(async () => {
    const w = workspaceRef.current;
    if (!w) return;
    const epoch = sessionEpoch.current;
    const result = await api.getProjectConfig(w.workspaceId);
    const current = workspaceRef.current;
    if (
      sessionEpoch.current !== epoch ||
      current?.workspaceId !== w.workspaceId ||
      result.workspaceRevision < current.workspaceRevision
    ) return;
    workspaceRef.current = workspaceWithProjectConfig(current, result);
    setWorkspace((old) =>
      old?.workspaceId === w.workspaceId && old.workspaceRevision <= result.workspaceRevision
        ? workspaceWithProjectConfig(old, result)
        : old,
    );
  }, []);

  const startBuild = useCallback(
    async (
      target: BuildTarget,
      reason: BuildReason,
      revision?: number,
      saveDirty = false,
      onMainDocumentRequired?: () => void,
    ) => {
      const before = workspaceRef.current;
      if (!before) return;
      const epoch = sessionEpoch.current;
      const automatic = reason === "manual" ? undefined : autoAttempts.current[target];
      if (reason !== "manual" && !automatic) return;
      if (automatic && !automaticCurrent(target, automatic, epoch)) return;
      if (!automatic && !saveDirty && !effectiveMainDocument(before)) {
        if (reason === "manual") report(t(settings.language, "mainRequired"));
        return;
      }
      const dirtyPaths = Object.entries(documentsRef.current)
        .filter(([, doc]) => doc.dirty)
        .map(([path]) => path);
      if (reason === "manual" && dirtyPaths.length) {
        if (!saveDirty) {
          setBuildSaveRequest(target);
          return;
        }
        await Promise.all(dirtyPaths.map((path) => saveDocument(path)));
      }
      if (sessionEpoch.current !== epoch) return;
      if (before.mainDocumentResolution !== undefined && !before.projectConfigError &&
        (automatic || (saveDirty && !before.projectConfig.mainDocument))) {
        try {
          await refreshConfig();
        } catch (error) {
          if (automatic && automaticCurrent(target, automatic, epoch)) {
            setAutoPreviewState(target, "failed");
            const message = displayAppError(error, settings.language);
            setLogs((old) => ({ ...old, [target]: message }));
          } else if (!automatic && sessionEpoch.current === epoch) report(displayAppError(error, settings.language));
          return;
        }
      }
      const w = workspaceRef.current;
      if (
        !w || sessionEpoch.current !== epoch ||
        hasUnsavedDocuments(documentsRef.current) ||
        Object.keys(pendingSaves.current).length > 0
      )
        return;
      if (automatic && !automaticCurrent(target, automatic, epoch)) return;
      const mainDocument = effectiveMainDocument(w);
      if (!mainDocument) {
        if (automatic) setAutoPreviewState(target, "mainRequired");
        else if (onMainDocumentRequired) onMainDocumentRequired();
        else if (reason === "manual") report(t(settings.language, "mainRequired"));
        return;
      }
      const profile =
        target === "pdf"
          ? w.projectConfig.pdfProfile
          : w.projectConfig.htmlProfile;
      const profileId =
        profile.kind === "latexmk"
          ? `latexmk:${profile.engine}`
          : profile.kind === "make4ht"
            ? "make4ht"
            : profile.id;
      const request = {
        workspaceId: w.workspaceId,
        mainDocument,
        target,
        profileId,
        reason,
        workspaceRevision:
          revision ??
          workspaceRef.current?.workspaceRevision ??
          w.workspaceRevision,
      };
      const settingsKey = buildEnvironment(settingsRef.current);
      const attemptKey = JSON.stringify([request.workspaceRevision, settingsKey]);
      const runningId = activeBuildIds.current[target];
      if (!automatic) {
        manualAttempts.current[target] = attemptKey;
        const active = activeBuildInputs.current[target];
        if (active?.automatic && active.edits === editGeneration.current && active.settingsKey === settingsKey && (
          pendingBuildRevisions.current[target] === request.workspaceRevision ||
          (activeBuildRevisions.current[target] === request.workspaceRevision && runningId && !processedBuildIds.current.has(runningId))
        )) {
          activeBuildInputs.current[target] = { ...active, automatic: undefined };
          setAutoPreviewState(target);
          return;
        }
      }
      let sequence: number | null = null;
      try {
        if (!automatic) setBusy(true);
        const trust = await api.getBuildTrustFingerprint(request);
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId
        )
          return;
        if (automatic && (!automaticCurrent(target, automatic, epoch) || manualAttempts.current[target] === attemptKey)) return;
        if (trust.recipeFingerprint && !trust.trusted) {
          if (automatic) {
            setAutoPreviewState(target, "trustRequired");
            return;
          }
          setTrustRequest({
            request,
            fingerprint: trust.recipeFingerprint,
            reviewText: trust.reviewText ?? profileId,
          });
          return;
        }
        sequence = ++buildRequests.current[target];
        const edits = editGeneration.current;
        activeBuildInputs.current[target] = { edits, automatic, settingsKey };
        setAutoPreviewState(target, automatic ? "building" : undefined);
        activeBuildMainDocuments.current[target] = request.mainDocument;
        delete activeBuildIds.current[target];
        delete activeBuildRevisions.current[target];
        delete logCursors.current[target];
        pendingBuildRequests.current[target] = true;
        pendingBuildRevisions.current[target] = request.workspaceRevision;
        setLogs((old) => ({ ...old, [target]: "" }));
        setBuilds((old) => ({
          ...old,
          [target]: {
            workspaceId: w.workspaceId,
            buildId: "",
            workspaceRevision: request.workspaceRevision,
            target,
            profileId,
            state: "queued",
          },
        }));
        const result = await api.startBuild(request);
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId ||
          buildRequests.current[target] !== sequence
        )
          return;
        pendingBuildRequests.current[target] = false;
        delete pendingBuildRevisions.current[target];
        activeBuildIds.current[target] = result.buildId;
        activeBuildRevisions.current[target] = request.workspaceRevision;
        const early = earlyBuildActivity.current[result.buildId];
        delete earlyBuildActivity.current[result.buildId];
        const matchedEarly =
          early?.workspaceRevision === request.workspaceRevision &&
          (!early.target || early.target === target)
            ? early
            : undefined;
        logCursors.current[target] = {
          buildId: result.buildId,
          revision: request.workspaceRevision,
          sequence: matchedEarly?.needsSnapshot
            ? 0
            : (matchedEarly?.logSequence ?? 0),
        };
        const initial: BuildEvent = {
          workspaceId: w.workspaceId,
          buildId: result.buildId,
          workspaceRevision: request.workspaceRevision,
          target,
          profileId: result.profileId ?? profileId,
          pdfEngineResolution: result.pdfEngineResolution,
          state: result.state,
        };
        const earlyProgress = matchedEarly?.progress;
        const latest = matchedEarly?.finished ??
          (earlyProgress && advancesBuildProgress(earlyProgress, initial) ? earlyProgress : initial);
        setBuilds((old) => ({
          ...old,
          [target]: latest,
        }));
        if (matchedEarly?.log && !matchedEarly.needsSnapshot)
          setLogs((old) => ({ ...old, [target]: matchedEarly.log }));
        if (matchedEarly?.finished) {
          handleFinished.current(matchedEarly.finished);
        } else {
          void api
            .getBuild(w.workspaceId, result.buildId)
            .then((snapshot) => {
              if (sessionEpoch.current === epoch)
                applyBuildSnapshot(target, result.buildId, request.workspaceRevision, snapshot);
            })
            .catch(() => {});
        }
      } catch (error) {
        if (
          sessionEpoch.current === epoch &&
          sequence !== null &&
          buildRequests.current[target] === sequence
        ) {
          pendingBuildRequests.current[target] = false;
          delete pendingBuildRevisions.current[target];
          setBuilds((old) =>
            old[target]?.buildId === ""
              ? {
                  ...old,
                  [target]: { ...old[target]!, state: "failed" },
                }
              : old,
          );
        }
        if (automatic && automaticCurrent(target, automatic, epoch)) {
          const message = displayAppError(error, settings.language);
          setAutoPreviewState(target, asAppError(error).code === "STALE_BUILD" ? "stale" : "failed");
          setLogs((old) => ({ ...old, [target]: message }));
          setDiagnostics((old) => [
            ...old.filter((item) => item.buildTarget !== target),
            { source: target === "pdf" ? "latexmk" : "make4ht", uri: null, severity: "error", message, buildTarget: target },
          ]);
        } else if (!automatic && sessionEpoch.current === epoch) report(displayAppError(error, settings.language));
      } finally {
        if (!automatic && sessionEpoch.current === epoch) setBusy(false);
      }
    },
    [applyBuildSnapshot, automaticCurrent, refreshConfig, report, saveDocument, setAutoPreviewState, settings.language],
  );
  const grantTrustAndBuild = useCallback(async () => {
    const pending = trustRequest;
    if (
      !pending ||
      workspaceRef.current?.workspaceId !== pending.request.workspaceId
    )
      return;
    await api.grantTrust(pending.request.workspaceId, pending.fingerprint);
    setTrustRequest(null);
    await startBuild(
      pending.request.target,
      pending.request.reason,
      pending.request.workspaceRevision,
    );
  }, [trustRequest, startBuild]);
  const preparePackageProposal = useCallback(
    async (context: Pick<PackageProposal, "workspaceId" | "initialMissingFile" | "mainDocument" | "workspaceRevision" | "target" | "installLog" | "installTruncated" | "priorInstallError">, quiet = false) => {
      const epoch = sessionEpoch.current;
      const sequence = quiet ? preparationSequence.current : ++preparationSequence.current;
      if (!quiet) {
        setPackageRequest(null);
        setPackagePreparation({ workspaceId: context.workspaceId, initialMissingFile: context.initialMissingFile });
      }
      try {
        const prepared = await api.preparePackageInstall(
          context.workspaceId,
          context.initialMissingFile,
          context.mainDocument,
          context.workspaceRevision,
        );
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== context.workspaceId ||
          preparationSequence.current !== sequence
        ) return null;
        return {
          ...context,
          token: prepared.token,
          packages: prepared.packages,
          missingFiles: prepared.missingFiles,
          unresolvedFiles: prepared.unresolvedFiles,
          dynamicReferencesSkipped: prepared.dynamicReferencesSkipped,
          manualInstruction: prepared.manualInstruction,
          canInstall: prepared.canInstall && prepared.packages.length > 0 && settings.packageInstallMode !== "never",
          requiresConfirmation: prepared.requiresConfirmation,
        };
      } finally {
        if (!quiet && sessionEpoch.current === epoch && preparationSequence.current === sequence)
          setPackagePreparation(null);
      }
    },
    [settings.packageInstallMode],
  );
  const runPackageInstall = useCallback(
    async (pending: PackageProposal, background?: { isCurrent: () => boolean; rebuild: () => Promise<void> }) => {
      const epoch = sessionEpoch.current;
      if (
        workspaceRef.current?.workspaceId !== pending.workspaceId ||
        !pending.canInstall ||
        installInFlight.current !== null
      ) return;
      installInFlight.current = pending.token;
      setPackageInstall({
        workspaceId: pending.workspaceId,
        token: pending.token,
        packages: pending.packages,
        packageIndex: 0,
        packageCount: pending.packages.length,
        log: "",
        truncated: false,
        canceling: false,
        background: !!background,
      });
      let unlisten: (() => void) | undefined;
      let observedLog = "";
      let observedTruncated = false;
      try {
        unlisten = await onNative<{
          workspaceId: string;
          token: string;
          package: string;
          packageIndex: number;
          packageCount: number;
          stream: "stdout" | "stderr" | "status";
          text: string;
          truncated: boolean;
        }>("packageInstallProgress", (event) => {
          if (
            event.workspaceId !== pending.workspaceId ||
            event.token !== pending.token ||
            sessionEpoch.current !== epoch ||
            cancelingInstallTokens.current.has(pending.token)
          )
            return;
          observedLog = `${observedLog}${event.text}`.slice(-1024 * 1024);
          observedTruncated ||= event.truncated;
          setPackageInstall((current) =>
            current?.token === event.token &&
            current.workspaceId === event.workspaceId
              ? {
                  ...current,
                  log: observedLog,
                  truncated: observedTruncated,
                  packageIndex: event.packageIndex,
                  packageCount: event.packageCount,
                }
              : current,
          );
        });
        if (cancelingInstallTokens.current.has(pending.token))
          throw {
            code: "PACKAGE_INSTALL_CANCELED",
            localizationKey: "packageInstallCanceled",
            retryable: true,
          };
        if (background && !background.isCurrent()) return;
        const result = await api.installPackage(
          pending.workspaceId,
          pending.token,
          true,
        );
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== pending.workspaceId
        )
          return;
        if (cancelingInstallTokens.current.has(pending.token))
          throw {
            code: "PACKAGE_INSTALL_CANCELED",
            localizationKey: "packageInstallCanceled",
            retryable: true,
          };
        if (!result.installed && result.log) observedLog = result.log;
        if (
          !result.installed ||
          result.packages.length !== pending.packages.length ||
          result.packages.some((name, index) => name !== pending.packages[index])
        )
          throw {
            code: "PACKAGE_INSTALL_FAILED",
            localizationKey: "packageInstallFailed",
            retryable: true,
          };
        if (background) {
          if (background.isCurrent()) await background.rebuild();
        } else {
          setPackageRequest(null);
          await startBuild(pending.target, "manual");
        }
      } catch (error) {
        if (
          sessionEpoch.current === epoch &&
          workspaceRef.current?.workspaceId === pending.workspaceId
        ) {
          if (background) {
            if (background.isCurrent()) {
              setAutoPreviewState(pending.target, "packagesRequired");
              const message = displayAppError(error, settings.language);
              setLogs((old) => ({ ...old, [pending.target]: [old[pending.target], observedLog, message].filter(Boolean).join("\n") }));
            }
            return;
          }
          report(displayAppError(error, settings.language));
          setPackageInstall((current) =>
            current?.token === pending.token ? null : current,
          );
          if (installInFlight.current === pending.token) installInFlight.current = null;
          const priorInstallError = asAppError(error).code === "PACKAGE_INSTALL_CANCELED"
            ? "canceled"
            : "failed";
          try {
            const retry = await preparePackageProposal({
              workspaceId: pending.workspaceId,
              initialMissingFile: pending.initialMissingFile,
              mainDocument: pending.mainDocument,
              workspaceRevision: pending.workspaceRevision,
              target: pending.target,
              installLog: observedLog,
              installTruncated: observedTruncated,
              priorInstallError,
            });
            if (retry) setPackageRequest(retry);
          } catch {
            if (sessionEpoch.current === epoch && workspaceRef.current?.workspaceId === pending.workspaceId)
              setPackageRequest({
                ...pending,
                canInstall: false,
                installLog: observedLog,
                installTruncated: observedTruncated,
                priorInstallError,
              });
          }
        }
      } finally {
        unlisten?.();
        if (installInFlight.current === pending.token) installInFlight.current = null;
        cancelingInstallTokens.current.delete(pending.token);
        if (sessionEpoch.current === epoch)
          setPackageInstall((current) =>
            current?.token === pending.token ? null : current,
          );
      }
    },
    [preparePackageProposal, report, setAutoPreviewState, settings.language, startBuild],
  );
  const installAndRetry = useCallback(async () => {
    const pending = packageRequest;
    if (
      !pending ||
      !pending.canInstall ||
      workspaceRef.current?.workspaceId !== pending.workspaceId
    )
      return;
    if (settings.packageInstallMode === "never") {
      setPackageRequest({ ...pending, canInstall: false });
      return;
    }
    await runPackageInstall(pending);
  }, [packageRequest, runPackageInstall, settings.packageInstallMode]);
  const cancelPackageInstall = useCallback(async () => {
    if (!packageInstall || packageInstall.canceling || cancelingInstallTokens.current.has(packageInstall.token)) return;
    cancelingInstallTokens.current.add(packageInstall.token);
    setPackageInstall((current) =>
      current?.token === packageInstall.token
        ? { ...current, canceling: true }
        : current,
    );
    try {
      await api.cancelPackageInstall(
        packageInstall.workspaceId,
        packageInstall.token,
      );
    } catch (error) {
      cancelingInstallTokens.current.delete(packageInstall.token);
      setPackageInstall((current) =>
        current?.token === packageInstall.token
          ? { ...current, canceling: false }
          : current,
      );
      report(displayAppError(error, settings.language));
    }
  }, [packageInstall, report, settings.language]);
  const dismissPackageProposal = useCallback(() => {
    preparationSequence.current += 1;
    setPackagePreparation(null);
    setPackageRequest(null);
  }, []);
  const refreshArtifact = useCallback(
    async (target: BuildTarget, quiet = false, acceptsResult: () => boolean = () => true) => {
      const w = workspaceRef.current;
      if (!w) return false;
      const epoch = sessionEpoch.current;
      const request = ++artifactRequests.current[target];
      try {
        const artifact = await api.getArtifact(w.workspaceId, target);
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId ||
          artifactRequests.current[target] !== request || !acceptsResult()
        )
          return false;
        if (artifact) {
          const unsaved = hasUnsavedDocuments(documentsRef.current);
          const revisionChanged = artifact.workspaceRevision < (workspaceRef.current?.workspaceRevision ?? 0);
          const freshSuccess = !unsaved && !revisionChanged && successfulBuildIds.current[target] === artifact.buildId;
          if (freshSuccess) artifactStale.current[target] = false;
          const stale = artifact.stale || artifactStale.current[target] || unsaved || revisionChanged;
          setArtifacts((old) => {
            const shown = old[target];
            if (shown && (shown.workspaceRevision > artifact.workspaceRevision ||
              (shown.artifactId !== artifact.artifactId && stale && !freshSuccess))) return old;
            return { ...old, [target]: { ...artifact, stale } };
          });
        }
        return !!artifact;
      } catch (error) {
        if (
          sessionEpoch.current === epoch &&
          artifactRequests.current[target] === request && acceptsResult()
        ) {
          if (quiet) {
            setAutoPreviewState(target, "failed");
            setLogs((old) => ({ ...old, [target]: displayAppError(error, settings.language) }));
          } else report(displayAppError(error, settings.language));
        }
        return false;
      } finally {
        if (sessionEpoch.current === epoch && artifactRequests.current[target] === request) {
          setCheckedArtifacts((old) => old[target] ? old : { ...old, [target]: true });
        }
      }
    },
    [report, setAutoPreviewState, settings.language],
  );
  const restoreArtifact = useCallback((target: BuildTarget): Promise<boolean> => {
    const w = workspaceRef.current;
    if (!w) return Promise.resolve(false);
    const previous = artifactRestores.current.get(target);
    if (previous) return previous.found;
    const found = refreshArtifact(target, true);
    artifactRestores.current.set(target, { revision: w.workspaceRevision, found });
    return found;
  }, [refreshArtifact]);
  const cancelBuild = useCallback(
    async (target: BuildTarget) => {
      const w = workspaceRef.current,
        build = builds[target];
      if (w && build)
        await api
          .cancelBuild(w.workspaceId, build.buildId)
          .catch((error) => report(displayAppError(error, settings.language)));
    },
    [builds, report, settings.language],
  );
  const saveProjectConfig = useCallback((update: ProjectConfigUpdate): Promise<Workspace | null> => {
    const w = workspaceRef.current;
    if (!w) return Promise.resolve(null);
    const epoch = sessionEpoch.current;
    const save = async () => {
      const base = workspaceRef.current;
      if (sessionEpoch.current !== epoch || base?.workspaceId !== w.workspaceId) return null;
      const result = await api.setProjectConfig(w.workspaceId, update(base.projectConfig));
      const current = workspaceRef.current;
      if (sessionEpoch.current !== epoch || current?.workspaceId !== w.workspaceId) return null;
      const saved = workspaceWithProjectConfig(current, result);
      workspaceRef.current = saved;
      setWorkspace((old) => sessionEpoch.current === epoch && old?.workspaceId === w.workspaceId
        ? workspaceWithProjectConfig(old, result) : old);
      return saved;
    };
    const previous = pendingProjectConfig.current;
    const write = previous?.epoch === epoch ? previous.write.catch(() => null).then(save) : save();
    pendingProjectConfig.current = { epoch, write };
    const clear = () => {
      if (pendingProjectConfig.current?.write === write) pendingProjectConfig.current = null;
    };
    void write.then(clear, clear);
    return write;
  }, []);
  const updateConfig = useCallback(async (update: ProjectConfigUpdate) => {
    const epoch = sessionEpoch.current;
    try {
      await saveProjectConfig(update);
    } catch (error) {
      if (sessionEpoch.current === epoch) report(displayAppError(error, settings.language));
    }
  }, [report, saveProjectConfig, settings.language]);
  const affectedPaths = useCallback(
    (path: string) =>
      Object.keys(documentsRef.current).filter(
        (open) => open === path || open.startsWith(`${path}/`),
      ),
    [],
  );
  const canMutatePath = useCallback(
    (path: string) =>
      affectedPaths(path).every(
        (open) =>
          !documentsRef.current[open]?.dirty && !pendingSaves.current[open],
      ),
    [affectedPaths],
  );
  const remapOpenPaths = useCallback(
    async (from: string, to: string) => {
      const w = workspaceRef.current;
      if (!w) return;
      if (!canMutatePath(from))
        throw new Error(t(settings.language, "saveBeforeMove"));
      const epoch = sessionEpoch.current;
      const paths = affectedPaths(from);
      const replacement = (path: string) => `${to}${path.slice(from.length)}`;
      const read = await Promise.all(
        paths.map(async (oldPath) => ({
          oldPath,
          newPath: replacement(oldPath),
          data: await api.readDocument(w.workspaceId, replacement(oldPath)),
        })),
      );
      if (
        sessionEpoch.current !== epoch ||
        workspaceRef.current?.workspaceId !== w.workspaceId
      )
        return;
      for (const item of read) {
        await dropRecovery(item.oldPath);
        await api.clearRecovery(w.workspaceId, item.oldPath);
        diskRevisions.current[item.newPath] = item.data.revision;
        editVersions.current[item.newPath] =
          editVersions.current[item.oldPath] ?? 0;
        delete diskRevisions.current[item.oldPath];
        delete editVersions.current[item.oldPath];
        closeLanguageDocument(w.workspaceId, item.oldPath);
        openLanguageDocument(w.workspaceId, item.newPath, item.data.content);
      }
      setDocuments((old) => {
        const next = { ...old };
        for (const item of read) {
          const current = old[item.oldPath];
          if (!current) continue;
          delete next[item.oldPath];
          next[item.newPath] = {
            ...item.data,
            dirty: false,
            editVersion: editVersions.current[item.newPath],
            documentHistory: current.content === item.data.content
              ? current.documentHistory
              : new EditorDocumentHistory(),
          };
        }
        return next;
      });
      setTabs((old) =>
        old.map((path) =>
          path === from || path.startsWith(`${from}/`)
            ? replacement(path)
            : path,
        ),
      );
      setActive((old) =>
        old && (old === from || old.startsWith(`${from}/`))
          ? replacement(old)
          : old,
      );
    },
    [affectedPaths, canMutatePath, dropRecovery, closeLanguageDocument, openLanguageDocument],
  );
  const removeOpenPaths = useCallback(
    async (path: string) => {
      const w = workspaceRef.current;
      if (!w) return;
      if (!canMutatePath(path))
        throw new Error(t(settings.language, "saveBeforeDelete"));
      const affected = affectedPaths(path);
      for (const open of affected) {
        saveEdits.current.delete(open);
        composingDocuments.current.delete(open);
        await dropRecovery(open);
        await api.clearRecovery(w.workspaceId, open);
        delete diskRevisions.current[open];
        delete editVersions.current[open];
        closeLanguageDocument(w.workspaceId, open);
      }
      setDocuments((old) => {
        const next = { ...old };
        for (const open of affected) delete next[open];
        return next;
      });
      setTabs((old) => old.filter((open) => !affected.includes(open)));
      setActive((old) => (old && affected.includes(old) ? null : old));
    },
    [affectedPaths, canMutatePath, dropRecovery, closeLanguageDocument],
  );
  const flushForClose = useCallback(
    async (mode: "save" | "preserve"): Promise<boolean> => {
      const w = workspaceRef.current;
      if (!w) return true;
      const epoch = sessionEpoch.current;
      const current = () => sessionEpoch.current === epoch &&
        workspaceRef.current?.workspaceId === w.workspaceId;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const config = pendingProjectConfig.current;
        if (config?.epoch === epoch) await config.write.catch(() => null);
        await Promise.all(Object.values(pendingSaves.current));
        if (!current()) return false;
        const dirty = Object.entries(documentsRef.current).filter(
          ([, doc]) => doc.dirty,
        );
        if (mode === "save") {
          await Promise.all(dirty.map(([path]) => saveDocument(path)));
          if (Object.values(documentsRef.current).some((doc) => doc.conflict))
            return false;
        } else {
          for (const [path, doc] of dirty)
            recoveryPending.current[path] = {
              workspaceId: w.workspaceId,
              content: doc.content,
            };
          await Promise.all(dirty.map(([path]) => flushRecovery(path)));
        }
        await Promise.all(Object.values(recoveryWrites.current));
        if (!current()) return false;
        const remaining = Object.entries(documentsRef.current).filter(([, doc]) => doc.dirty);
        if (mode === "save") {
          if (!remaining.length) return true;
        } else {
          const preserved = new Map(dirty);
          if (remaining.every(([path, doc]) => preserved.get(path)?.content === doc.content))
            return true;
        }
      }
      return false;
    },
    [flushRecovery, saveDocument],
  );
  const applyReview = useCallback(
    async (changes: ReviewedChange[]) => {
      const w = workspaceRef.current;
      if (!w) return;
      const epoch = sessionEpoch.current;
      if (
        changes.some(
          (change) =>
            documentsRef.current[change.path]?.dirty ||
            pendingSaves.current[change.path],
        )
      )
        throw new Error(
          "Save or resolve open files before applying this review.",
        );
      const versions = Object.fromEntries(
        changes.map((change) => [
          change.path,
          editVersions.current[change.path] ?? 0,
        ]),
      );
      const openDocuments = new Map(Object.entries(documentsRef.current));
      const result = await api.applyChanges(w.workspaceId, changes);
      if (
        workspaceRef.current?.workspaceId !== w.workspaceId ||
        sessionEpoch.current !== epoch
      )
        return;
      workspaceRef.current = {
        ...w,
        workspaceRevision: result.workspaceRevision,
      };
      setWorkspace((old) =>
        old?.workspaceId === w.workspaceId
          ? { ...old, workspaceRevision: result.workspaceRevision }
          : old,
      );
      setReview(null);
      await refreshTree();
      for (const { path } of changes) {
        const opened = openDocuments.get(path);
        if (!opened || documentsRef.current[path]?.documentHistory !== opened.documentHistory) continue;
        const data = await api.readDocument(w.workspaceId, path);
        if (workspaceRef.current?.workspaceId !== w.workspaceId || sessionEpoch.current !== epoch) return;
        const current = documentsRef.current[path];
        if (!current || current.documentHistory !== opened.documentHistory) continue;
        const newerEdit = (editVersions.current[path] ?? 0) !== versions[path];
        const nextDocument: OpenDocument = newerEdit ? {
          ...current,
          conflict: { diskContent: data.content, diskRevision: data.revision },
          dirty: true,
        } : {
          ...data,
          dirty: false,
          editVersion: versions[path],
          documentHistory: current.content === data.content ? current.documentHistory : new EditorDocumentHistory(),
        };
        const next = { ...documentsRef.current, [path]: nextDocument };
        documentsRef.current = next;
        setDocuments(next);
        if (!newerEdit) {
          diskRevisions.current[path] = data.revision;
          syncLanguageDocument(w.workspaceId, path, data.content);
        }
      }
    },
    [refreshTree, syncLanguageDocument],
  );
  handleFinished.current = (event: BuildEvent) => {
    if (
      event.workspaceId !== workspaceRef.current?.workspaceId ||
      activeBuildIds.current[event.target] !== event.buildId ||
      activeBuildRevisions.current[event.target] !== event.workspaceRevision
    )
      return;
    if (processedBuildIds.current.has(event.buildId)) return;
    processedBuildIds.current.add(event.buildId);
    const epoch = sessionEpoch.current;
    const input = activeBuildInputs.current[event.target];
    const background = input?.automatic;
    const currentInputs = () =>
      workspaceRef.current?.workspaceRevision === event.workspaceRevision &&
      input?.edits === editGeneration.current && input.settingsKey === buildEnvironment(settingsRef.current) &&
      !hasUnsavedDocuments(documentsRef.current) && !composingDocuments.current.size;
    const currentBackground = () => !!background && automaticCurrent(event.target, background, epoch) &&
      activeBuildIds.current[event.target] === event.buildId;
    const acceptsArtifact = () => currentInputs() && (!background || (
      autoConfigurationRef.current.enabled && settingsRef.current.previewMode === background.reason
    ));
    setBuilds((old) => ({ ...old, [event.target]: event }));
    void api
      .getBuild(event.workspaceId, event.buildId)
      .then(async (result) => {
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== event.workspaceId ||
          activeBuildIds.current[event.target] !== event.buildId ||
          activeBuildRevisions.current[event.target] !== event.workspaceRevision
        )
          return;
        if (background && !currentInputs()) return;
        setLogs((old) => ({ ...old, [event.target]: result.log }));
        const errorCode = result.errorCode ?? event.errorCode;
        if (errorCode) {
          setBuilds((old) => ({
            ...old,
            [event.target]: { ...event, errorCode },
          }));
          if (!background) report(displayErrorCode(errorCode, settings.language));
        }
        const parsed = normalizeBuildDiagnostics(result.diagnostics);
        if (parsed.rejected && !background)
          report(t(settings.language, "invalidBuildDiagnostics"));
        const buildDiagnostics = parsed.diagnostics;
        if (
          result.state === "failed" &&
          !buildDiagnostics.some((diagnostic) => diagnostic.severity === "error")
        ) {
          const detail = (result.message ?? event.message)?.trim();
          const message = errorCode
            ? [displayErrorCode(errorCode, settings.language), detail].filter(Boolean).join("\n")
            : detail || t(settings.language, "buildFailed");
          buildDiagnostics.push({
            source: event.target === "pdf" ? "latexmk" : "make4ht",
            uri: null,
            severity: "error",
            message,
          });
        }
        setDiagnostics((old) => [
          ...old.filter((item) => item.buildTarget !== event.target),
          ...buildDiagnostics.map((item) => ({ ...item, buildTarget: event.target })),
        ]);
        if (result.missingPackage && errorCode !== "PACKAGE_POLICY_UNSAFE") {
          if (background) {
            if (!currentBackground()) return;
            setAutoPreviewState(event.target, "packagesRequired");
            if (settingsRef.current.packageInstallMode !== "automatic" || background.packageRetry ||
              installInFlight.current || packageRequest || packagePreparation) return;
          }
          try {
            const mainDocument = activeBuildMainDocuments.current[event.target];
            if (!mainDocument) return;
            const prepared = await preparePackageProposal({
              workspaceId: event.workspaceId,
              initialMissingFile: result.missingPackage,
              mainDocument,
              workspaceRevision: event.workspaceRevision,
              target: event.target,
            }, !!background);
            if (
              !prepared ||
              sessionEpoch.current !== epoch ||
              activeBuildIds.current[event.target] !== event.buildId ||
              activeBuildRevisions.current[event.target] !== event.workspaceRevision
            )
              return;
            if (background && !currentBackground()) return;
            if (
              settings.packageInstallMode === "automatic" &&
              prepared.canInstall &&
              !prepared.requiresConfirmation
            ) {
              if (background) {
                await runPackageInstall(prepared, {
                  isCurrent: currentBackground,
                  rebuild: async () => {
                    background.packageRetry = true;
                    await startBuild(event.target, background.reason);
                  },
                });
              } else await runPackageInstall(prepared);
            } else if (!background) {
              setPackageRequest(prepared);
            }
          } catch (error) {
            if (!background) report(displayAppError(error, settings.language));
          }
        }
      })
      .catch(() => {});
    if (event.state === "succeeded" && acceptsArtifact()) {
      successfulBuildIds.current[event.target] = event.buildId;
      if (background) setAutoPreviewState(event.target);
      void refreshArtifact(event.target, !!background, acceptsArtifact);
    } else {
      markArtifactStale(event.target);
      if (background && currentBackground()) {
        setAutoPreviewState(event.target, event.state === "failed" ? "failed" : "stale");
      }
    }
  };
  useEffect(() => {
    if (!workspace) return;
    let mainDocumentRefresh: ReturnType<typeof setTimeout> | undefined;
    const reconcileLog = (
      target: BuildTarget,
      buildId: string,
      revision: number,
    ) => {
      if (logRefreshes.current.has(buildId)) return;
      logRefreshes.current.add(buildId);
      const epoch = sessionEpoch.current;
      void api
        .getBuild(workspace.workspaceId, buildId)
        .then((snapshot) => {
          if (sessionEpoch.current === epoch)
            applyBuildSnapshot(target, buildId, revision, snapshot);
        })
        .catch(() => {})
        .finally(() => logRefreshes.current.delete(buildId));
    };
    const unlisteners: Promise<() => void>[] = [
      onNative<{ workspaceId: string; server: string; state: string }>("languageServiceState", (event) => {
        if (event.workspaceId !== workspaceRef.current?.workspaceId || event.server !== "texlab") return;
        texlabGeneration.current += 1;
        setTexlabEpoch((old) => old + 1);
      }),
      onNative<{
        workspaceId: string;
        workspaceRevision: number;
        changeKind?: string;
        paths?: string[];
      }>(
        "treeChanged",
        (event) => {
          if (event.workspaceId === workspaceRef.current?.workspaceId) {
            if (event.changeKind !== "documentSaved") {
              completionGraphGeneration.current += 1;
              setCompletionGraphEpoch((old) => old + 1);
            }
            if (
              event.workspaceRevision > workspaceRef.current.workspaceRevision
            )
              markArtifactStale();
            workspaceRef.current = {
              ...workspaceRef.current!,
              workspaceRevision: Math.max(
                workspaceRef.current!.workspaceRevision,
                event.workspaceRevision,
              ),
            };
            setWorkspace((old) =>
              old?.workspaceId === event.workspaceId
                ? {
                    ...old,
                    workspaceRevision: Math.max(
                      old.workspaceRevision,
                      event.workspaceRevision,
                    ),
                  }
                : old,
            );
            void refreshChangedTree(event.paths);
            const configured = workspaceRef.current.projectConfig.mainDocument;
            if (!event.paths?.length || event.paths.some((path) =>
              configured ? containsEntry(path, configured) : !containsEntry(".open-latex-ide", path),
            )) {
              clearTimeout(mainDocumentRefresh);
              mainDocumentRefresh = setTimeout(() => void refreshConfig().catch(() => {}), 100);
            }
          }
        },
      ),
      onNative<{
        workspaceId: string;
        path: string;
        diskRevision: string;
        content: string;
      }>("externalDocumentChanged", (event) => {
        if (event.workspaceId !== workspaceRef.current?.workspaceId) return;
        markArtifactStale();
        const doc = documentsRef.current[event.path];
        if (!doc) return;
        const nextDocument: OpenDocument = doc.dirty ? {
          ...doc,
          conflict: { diskContent: event.content, diskRevision: event.diskRevision },
        } : {
          ...doc,
          content: event.content,
          revision: event.diskRevision,
          documentHistory: doc.content === event.content ? doc.documentHistory : new EditorDocumentHistory(),
        };
        const next = { ...documentsRef.current, [event.path]: nextDocument };
        documentsRef.current = next;
        setDocuments(next);
        if (!doc.dirty) {
          diskRevisions.current[event.path] = event.diskRevision;
          syncLanguageDocument(event.workspaceId, event.path, event.content);
        }
      }),
      onNative<BuildLogEvent>("buildLog", (event) => {
        if (event.workspaceId !== workspaceRef.current?.workspaceId) return;
        const target = (["pdf", "html"] as const).find(
          (item) =>
            activeBuildIds.current[item] === event.buildId &&
            activeBuildRevisions.current[item] === event.workspaceRevision,
        );
        if (!target) {
          if (
            (["pdf", "html"] as const).some(
              (item) =>
                pendingBuildRequests.current[item] &&
                pendingBuildRevisions.current[item] ===
                  event.workspaceRevision,
            )
          ) {
            const activity = earlyActivity(
              earlyBuildActivity.current,
              event.buildId,
              event.workspaceRevision,
            );
            if (typeof event.sequence === "number") {
              if (event.sequence <= activity.logSequence) return;
              if (
                activity.needsSnapshot ||
                event.sequence !== activity.logSequence + 1
              ) {
                activity.needsSnapshot = true;
                return;
              }
              activity.logSequence = event.sequence;
            }
            activity.log = `${activity.log}${event.text}`.slice(-4 * 1024 * 1024);
          }
          return;
        }
        if (processedBuildIds.current.has(event.buildId)) return;
        const cursor = logCursors.current[target];
        if (cursor && typeof event.sequence === "number") {
          if (event.sequence <= cursor.sequence) return;
          if (event.sequence !== cursor.sequence + 1) {
            reconcileLog(target, event.buildId, event.workspaceRevision);
            return;
          }
          cursor.sequence = event.sequence;
        }
        setLogs((old) => ({
          ...old,
          [target]: `${old[target] ?? ""}${event.text}`.slice(-4 * 1024 * 1024),
        }));
      }),
      onNative<BuildEvent>("buildProgress", (event) => {
        if (event.workspaceId !== workspaceRef.current?.workspaceId) return;
        if (
          activeBuildIds.current[event.target] !== event.buildId ||
          activeBuildRevisions.current[event.target] !== event.workspaceRevision
        ) {
          if (
            pendingBuildRequests.current[event.target] &&
            pendingBuildRevisions.current[event.target] ===
              event.workspaceRevision
          ) {
            const activity = earlyActivity(
              earlyBuildActivity.current,
              event.buildId,
              event.workspaceRevision,
              event.target,
            );
            if (advancesBuildProgress(event, activity.progress)) activity.progress = event;
          }
          return;
        }
        if (processedBuildIds.current.has(event.buildId)) return;
        applyBuildProgress(event);
      }),
      onNative<BuildEvent>("buildFinished", (event) => {
        if (event.workspaceId !== workspaceRef.current?.workspaceId) return;
        if (
          activeBuildIds.current[event.target] !== event.buildId ||
          activeBuildRevisions.current[event.target] !== event.workspaceRevision
        ) {
          if (
            pendingBuildRequests.current[event.target] &&
            pendingBuildRevisions.current[event.target] ===
              event.workspaceRevision
          ) {
            earlyActivity(
              earlyBuildActivity.current,
              event.buildId,
              event.workspaceRevision,
              event.target,
            ).finished = event;
          }
          return;
        }
        handleFinished.current(event);
      }),
      onNative<{ workspaceId: string; target: BuildTarget }>(
        "artifactReady",
        (event) => {
          if (event.workspaceId === workspaceRef.current?.workspaceId)
            void refreshArtifact(event.target);
        },
      ),
      onNative<{
        workspaceId: string;
        server?: string;
        uri?: string;
        diagnostics: Diagnostic[];
      }>("diagnosticsChanged", (event) => {
        if (event.workspaceId === workspaceRef.current?.workspaceId) {
          const parsed = normalizeLspDiagnostics(
            event.server,
            event.uri,
            event.diagnostics,
          );
          if (parsed.rejected)
            report(t(settings.language, "invalidLanguageDiagnostics"));
          setDiagnostics((old) => [
            ...old.filter(
              (item) =>
                !(item.source === event.server && item.uri === event.uri),
            ),
            ...parsed.diagnostics,
          ]);
        }
      }),
    ];
    return () => {
      clearTimeout(mainDocumentRefresh);
      for (const listener of unlisteners)
        void listener.then((unlisten) => unlisten());
    };
  }, [
    workspace?.workspaceId,
    refreshChangedTree,
    refreshConfig,
    refreshArtifact,
    markArtifactStale,
    report,
    applyBuildProgress,
    applyBuildSnapshot,
    syncLanguageDocument,
  ]);
  useEffect(() => {
    const epoch = autoConfiguration.epoch;
    if (!workspace || !autoConfiguration.enabled || !settings.autoSave || composingDocuments.current.size) return;
    const eligible = () => [...saveEdits.current.keys()].filter((path) => {
      const document = documentsRef.current[path];
      return document?.dirty && !document.conflict && !pendingSaves.current[path];
    });
    if (!eligible().length) return;
    const saveAfterPause = () => {
      if (sessionEpoch.current !== epoch || !autoConfigurationRef.current.enabled ||
        !settingsRef.current.autoSave || composingDocuments.current.size) return;
      const remaining = lastEditAt.current + settingsRef.current.previewIdleMs - Date.now();
      if (remaining > 0) {
        autoSaveTimer.current = setTimeout(saveAfterPause, remaining);
        return;
      }
      for (const path of eligible()) void saveDocument(path);
    };
    const delay = lastEditAt.current + settings.previewIdleMs - Date.now();
    autoSaveTimer.current = setTimeout(saveAfterPause, Math.max(0, delay));
    return () => clearTimeout(autoSaveTimer.current);
  }, [workspace?.workspaceId, autoConfiguration.epoch, autoConfiguration.enabled, documents, scheduleTick,
    settings.autoSave, settings.previewIdleMs, saveDocument]);

  useEffect(() => {
    if (!workspace || !autoConfiguration.enabled) return;
    for (const target of autoConfiguration.targets) void restoreArtifact(target);
  }, [workspace?.workspaceId, autoConfiguration, restoreArtifact]);

  useEffect(() => {
    intervalRevision.current = null;
    if (!workspace || !autoConfiguration.enabled || settings.previewMode !== "interval") return;
    const timer = setInterval(() => {
      intervalRevision.current = workspaceRef.current?.workspaceRevision ?? null;
      wakeBuildSchedule();
    }, settings.previewIntervalSeconds * 1000);
    return () => clearInterval(timer);
  }, [workspace?.workspaceId, autoConfiguration.epoch, autoConfiguration.enabled,
    settings.previewMode, settings.previewIntervalSeconds, wakeBuildSchedule]);

  const environment = buildEnvironment(settings);
  useEffect(() => {
    const w = workspaceRef.current;
    const { epoch, enabled, targets } = autoConfiguration;
    const reason = settings.previewMode;
    if (reason === "manual") {
      setAutoPreview((old) => Object.values(old).some(Boolean) ? {} : old);
      return;
    }
    if (!w || !enabled || epoch !== sessionEpoch.current) return;
    const writesPending = Object.keys(pendingSaves.current).length > 0;
    const waitingForSave = hasUnsavedDocuments(documentsRef.current) || writesPending || composingDocuments.current.size > 0;
    const revision = w.workspaceRevision;
    const key = JSON.stringify([revision, environment]);
    for (const target of targets) {
      if (waitingForSave) {
        const canSave = settings.autoSave && [...saveEdits.current.keys()].some((path) => !documentsRef.current[path]?.conflict);
        setAutoPreviewState(target, writesPending || canSave ? "waiting" : artifacts[target] ? "stale" : undefined);
        continue;
      }
      if (!checkedArtifacts[target] || automaticPreparation.current || installInFlight.current ||
        autoAttempts.current[target]?.key === key || manualAttempts.current[target] === key) continue;
      const idlePdf = reason === "idle" && target === "pdf" &&
        (!artifacts.pdf || artifactRestores.current.get("pdf")?.revision !== revision);
      const eligible = reason === "interval" ? intervalRevision.current === revision :
        lastEditorSave.current !== null || idlePdf;
      if (!eligible || (artifacts[target] && artifacts[target]!.workspaceRevision === revision && !artifacts[target]!.stale)) {
        if (artifacts[target] && !artifacts[target]!.stale) setAutoPreviewState(target);
        continue;
      }
      const remaining = lastEditAt.current + settings.previewIdleMs - Date.now();
      if (reason === "idle" && remaining > 0) {
        setAutoPreviewState(target, "waiting");
        const timer = setTimeout(wakeBuildSchedule, remaining);
        return () => clearTimeout(timer);
      }
      const attempt: AutomaticAttempt = { key, revision, edits: editGeneration.current, reason, settingsKey: environment };
      autoAttempts.current[target] = attempt;
      automaticPreparation.current = attempt;
      setAutoPreviewState(target, "waiting");
      void startBuild(target, reason).finally(() => {
        if (sessionEpoch.current !== epoch) return;
        if (automaticPreparation.current === attempt) automaticPreparation.current = null;
        if (autoAttempts.current[target] === attempt && activeBuildInputs.current[target]?.automatic !== attempt &&
          !automaticCurrent(target, attempt, epoch)) delete autoAttempts.current[target];
        wakeBuildSchedule();
      });
      break;
    }
  }, [workspace, documents, autoConfiguration, settings.previewMode, settings.previewIdleMs, settings.autoSave, environment, artifacts,
    checkedArtifacts, packageInstall, scheduleTick, automaticCurrent, setAutoPreviewState, startBuild, wakeBuildSchedule]);
  useEffect(() => {
    if (!workspace || tabs.length === 0) return;
    const timer = setInterval(() => {
      void Promise.allSettled([
        api.lspPoll(workspace.workspaceId, "texlab"),
        api.lspPoll(workspace.workspaceId, "ltex"),
      ]);
    }, 200);
    return () => clearInterval(timer);
  }, [workspace?.workspaceId, tabs.length]);
  useEffect(() => {
    const w = workspace;
    if (!w) return;
    const configured = w.projectConfig.documentLanguage;
    const language =
      configured === "de"
        ? "de-DE"
        : configured === "en"
          ? "en-US"
          : configured;
    if (
      ["auto", "en-US", "en-GB", "de-DE", "de-AT", "de-CH"].includes(language)
    )
      void api
        .lspSetLanguage(
          w.workspaceId,
          language as "auto" | "en-US" | "en-GB" | "de-DE" | "de-AT" | "de-CH",
        )
        .catch(() => {});
  }, [workspace?.workspaceId, workspace?.projectConfig.documentLanguage]);
  return {
    workspace,
    getWorkspace: () => workspaceRef.current,
    getWorkspaceEpoch: () => sessionEpoch.current,
    loadWorkspace,
    tree,
    treeLoading,
    expanded,
    setExpanded,
    refreshTree,
    ensureTree,
    cancelTreeLoad,
    documents,
    missingRecovery,
    restoreMissingRecovery,
    tabs,
    active,
    setActive,
    openDocument,
    closeDocument,
    closeDocuments,
    saveDocument,
    changeDocument,
    resolveConflict,
    flushForClose,
    diagnostics,
    getOpenDocument: (path: string) => documentsRef.current[path],
    lspVersion: (path: string) => lspVersions.current[path],
    completionSnapshot,
    completionContextKey,
    projectOutlineSnapshot,
    projectOutlineKey,
    builds,
    logs,
    artifacts,
    busy,
    startBuild,
    cancelBuild,
    refreshArtifact,
    restoreArtifact,
    updateConfig,
    saveProjectConfig,
    refreshConfig,
    canMutatePath,
    remapOpenPaths,
    removeOpenPaths,
    review,
    buildSaveRequest,
    setBuildSaveRequest,
    setReview,
    applyReview,
    setDocuments,
    trustRequest,
    setTrustRequest,
    grantTrustAndBuild,
    packageRequest,
    setPackageRequest,
    packagePreparation,
    packageInstall,
    installAndRetry,
    cancelPackageInstall,
    dismissPackageProposal,
    configureAutoPreview,
    setDocumentComposing,
    autoPreview,
  };
}
