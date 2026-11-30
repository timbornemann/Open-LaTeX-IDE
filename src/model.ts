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
  type Diagnostic,
  type DocumentData,
  type ProjectCompletionSnapshot,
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
import { containsEntry, parentDirectory } from "./explorerPaths";
import { effectiveMainDocument } from "./mainDocumentState";

export type OpenDocument = DocumentData & {
  dirty: boolean;
  editVersion: number;
  conflict?: { diskContent: string; diskRevision: string };
  recovered?: boolean;
};
export type Review = {
  title: string;
  changes: ReviewedChange[];
  warnings?: string[];
  apply: () => Promise<void>;
};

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
  const [previewTarget, setPreviewTarget] = useState<BuildTarget>("pdf");
  const previewTargetRef = useRef<BuildTarget>("pdf");
  previewTargetRef.current = previewTarget;
  const saveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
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
  const completionSnapshot = useCallback((path: string, includeBuffers = true): ProjectCompletionSnapshot | null => {
    const w = workspaceRef.current;
    const activeVersion = lspVersions.current[path];
    if (!w || !documentsRef.current[path] || !activeVersion) return null;
    const entries = Object.entries(documentsRef.current)
      .filter(([name]) => /\.(?:tex|ltx|sty|cls|tikz|bib)$/i.test(name))
      .sort(([a], [b]) => a.localeCompare(b));
    const scope = JSON.stringify([w.workspaceId, sessionEpoch.current, completionGraphGeneration.current,
      effectiveMainDocument(w), texlabGeneration.current,
      entries.map(([name, doc]) => [name, lspVersions.current[name], doc.editVersion])]);
    const versions = entries.map(([name]) => ({ path: name, version: lspVersions.current[name] }));
    const documentVersions = versions.length <= 128 && versions.every((item) => item.version > 0) ? versions : null;
    const buffers: ProjectCompletionSnapshot["buffers"] = [];
    const excludedPaths: string[] = [];
    let partial = false;
    if (includeBuffers) {
      let total = 0;
      const encoder = new TextEncoder();
      for (const [name, doc] of entries.sort(([a], [b]) => a === path ? -1 : b === path ? 1 : a.localeCompare(b))) {
        const version = lspVersions.current[name];
        if (!version || doc.content.length > 1024 * 1024 || total >= 8 * 1024 * 1024 || buffers.length >= 128) {
          partial = true;
          excludedPaths.push(name);
          continue;
        }
        const bytes = encoder.encode(doc.content).length;
        if (!version || bytes > 1024 * 1024 || total + bytes > 8 * 1024 * 1024 || buffers.length >= 128) {
          partial = true;
          excludedPaths.push(name);
          continue;
        }
        total += bytes;
        buffers.push({ path: name, version, text: doc.content });
      }
    }
    return { workspaceId: w.workspaceId, activePath: path, activeVersion, buffers, excludedPaths, documentVersions, partial, scope };
  }, []);
  // Active edits are handled by CodeMirror; changes elsewhere invalidate an open list.
  const completionContextKey = (path: string) => JSON.stringify([
    workspace?.workspaceId, sessionEpoch.current, completionGraphEpoch,
    effectiveMainDocument(workspace), texlabEpoch,
    Object.entries(documents).filter(([name]) => name !== path).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, doc]) => [name, lspVersions.current[name], doc.editVersion]),
  ]);
  const pendingSaves = useRef<Partial<Record<string, Promise<void>>>>({});
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const buildRequests = useRef<Record<BuildTarget, number>>({
    pdf: 0,
    html: 0,
  });
  const activeBuildIds = useRef<Partial<Record<BuildTarget, string>>>({});
  const activeBuildMainDocuments = useRef<Partial<Record<BuildTarget, string>>>({});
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

  const markArtifactStale = useCallback((target?: BuildTarget) => {
    const targets: BuildTarget[] = target ? [target] : ["pdf", "html"];
    for (const item of targets) artifactStale.current[item] = true;
    setArtifacts((old) => {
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
      await Promise.all(
        Object.keys(recoveryPending.current).map(flushRecovery),
      );
      await Promise.all(Object.values(recoveryWrites.current));
      sessionEpoch.current += 1;
      const epoch = sessionEpoch.current;
      Object.values(saveTimers.current).forEach(clearTimeout);
      Object.values(lspTimers.current).forEach(clearTimeout);
      if (previewTimer.current) clearTimeout(previewTimer.current);
      saveTimers.current = {};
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
            lspVersions.current[item.path] = 1;
            void api
              .lspOpenDocument(
                w.workspaceId,
                item.path,
                item.path.endsWith(".bib") ? "bibtex" : "latex",
                item.content,
                1,
              )
              .catch(() => {});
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
    [report, flushRecovery, settings.language, readTreeDirectory, setExpanded],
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
          if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(data.content))
            return "binary";
          diskRevisions.current[path] = data.revision;
          setDocuments((old) => ({
            ...old,
            [path]: { ...data, dirty: false, editVersion: 0 },
          }));
          lspVersions.current[path] = 1;
          void api
            .lspOpenDocument(
              w.workspaceId,
              path,
              path.endsWith(".bib") ? "bibtex" : "latex",
              data.content,
              1,
            )
            .catch(() => {});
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
    [report, settings.language],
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
        clearTimeout(saveTimers.current[path]);
        clearTimeout(lspTimers.current[path]);
        delete diskRevisions.current[path];
        delete lspVersions.current[path];
        delete remaining[path];
        if (w) void api.lspCloseDocument(w.workspaceId, path).catch(() => {});
      }
      documentsRef.current = remaining;
      setDocuments(remaining);
      setTabs((old) => old.filter((item) => !closing.has(item)));
      setActive((old) => old && closing.has(old) ? (tabs.find((item) => !closing.has(item)) ?? null) : old);
      return true;
    },
    [tabs, report, dropRecovery, flushRecovery, settings.language],
  );
  const closeDocument = useCallback((path: string, discardDirty = false) =>
    closeDocuments([path], discardDirty), [closeDocuments]);
  const saveDocument = useCallback(
    (path: string, options?: { preserveText?: boolean }): Promise<void> => {
      if (options?.preserveText) clearTimeout(saveTimers.current[path]);
      const prior = pendingSaves.current[path];
      if (prior)
        return prior.then(() =>
          documentsRef.current[path]?.dirty ? saveDocument(path, options) : undefined,
        );
      const w = workspaceRef.current;
      const doc = documentsRef.current[path];
      if (!w || !doc?.dirty) return Promise.resolve();
      const epoch = sessionEpoch.current;
      const snapshot = {
        content: doc.content,
        editVersion: editVersions.current[path] ?? doc.editVersion,
        revision: diskRevisions.current[path] ?? doc.revision,
      };
      const task = (async () => {
        try {
          if (settings.formatOnSave && !options?.preserveText) {
            const formatted = await api.formatDocument(
              w.workspaceId,
              path,
              snapshot.content,
            );
            if (
              sessionEpoch.current !== epoch ||
              editVersions.current[path] !== snapshot.editVersion
            )
              return;
            snapshot.content = formatted.content;
          }
          const saved = await api.saveDocument(
            w.workspaceId,
            path,
            snapshot.content,
            snapshot.revision,
          );
          if (
            sessionEpoch.current !== epoch ||
            workspaceRef.current?.workspaceId !== w.workspaceId
          )
            return;
          diskRevisions.current[path] = saved.revision;
          const newerEdit = editVersions.current[path] !== snapshot.editVersion;
          if (!newerEdit && documentsRef.current[path]?.content !== snapshot.content) {
            const version = (lspVersions.current[path] ?? 1) + 1;
            lspVersions.current[path] = version;
            void api.lspChangeDocument(w.workspaceId, path, snapshot.content, version).catch(() => {});
          }
          const savedDocument = (current: OpenDocument): OpenDocument => ({
            ...current,
            content: newerEdit ? current.content : snapshot.content,
            revision: saved.revision,
            workspaceRevision: saved.workspaceRevision,
            dirty: newerEdit,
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
          } else if (settings.autoSave) {
            saveTimers.current[path] = setTimeout(
              () => void saveDocument(path),
              settings.previewIdleMs,
            );
          }
          if (
            settings.previewMode === "save" ||
            settings.previewMode === "idle"
          ) {
            if (previewTimer.current) clearTimeout(previewTimer.current);
            previewTimer.current = setTimeout(() => {
              if (sessionEpoch.current !== epoch) return;
              if (
                Object.values(documentsRef.current).some(
                  (item) => item.dirty,
                ) ||
                Object.keys(pendingSaves.current).length > 0
              )
                return;
              void startBuild(previewTargetRef.current, settings.previewMode);
            }, 350);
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
        if (pendingSaves.current[path] === tracked)
          delete pendingSaves.current[path];
      });
      pendingSaves.current[path] = tracked;
      return tracked;
    },
    [
      report,
      dropRecovery,
      flushRecovery,
      settings.previewMode,
      settings.previewIdleMs,
      settings.formatOnSave,
      settings.autoSave,
    ],
  );
  const changeDocument = useCallback(
    (path: string, content: string) => {
      const w = workspaceRef.current;
      if (!w) return;
      markArtifactStale();
      editVersions.current[path] = (editVersions.current[path] ?? 0) + 1;
      const current = documentsRef.current[path];
      if (!current) return;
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
      clearTimeout(saveTimers.current[path]);
      recoveryPending.current[path] = { workspaceId: w.workspaceId, content };
      clearTimeout(recoveryTimers.current[path]);
      recoveryTimers.current[path] = setTimeout(
        () => void flushRecovery(path).catch(() => {}),
        250,
      );
      if (settings.autoSave)
        saveTimers.current[path] = setTimeout(
          () => void saveDocument(path),
          settings.previewIdleMs,
        );
      clearTimeout(lspTimers.current[path]);
      const version = (lspVersions.current[path] ?? 1) + 1;
      lspVersions.current[path] = version;
      lspTimers.current[path] = setTimeout(() => {
        if (workspaceRef.current?.workspaceId === w.workspaceId)
          void api
            .lspChangeDocument(w.workspaceId, path, content, version)
            .catch(() => {});
      }, 220);
    },
    [
      saveDocument,
      flushRecovery,
      markArtifactStale,
      settings.autoSave,
      settings.previewIdleMs,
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
        setDocuments((old) =>
          old[path]
            ? {
                ...old,
                [path]: {
                  ...old[path],
                  content: conflict.diskContent,
                  revision: conflict.diskRevision,
                  dirty: false,
                  conflict: undefined,
                },
              }
            : old,
        );
        const lspVersion = (lspVersions.current[path] ?? 1) + 1;
        lspVersions.current[path] = lspVersion;
        void api
          .lspChangeDocument(
            w.workspaceId,
            path,
            conflict.diskContent,
            lspVersion,
          )
          .catch(() => {});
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
        workspaceRef.current?.workspaceId !== w.workspaceId
      )
        return;
      diskRevisions.current[path] = saved.revision;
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
        if (settings.autoSave)
          saveTimers.current[path] = setTimeout(
            () => void saveDocument(path),
            settings.previewIdleMs,
          );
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
      saveDocument,
      settings.autoSave,
      settings.previewIdleMs,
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
      if (!saveDirty && !effectiveMainDocument(before)) {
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
      if (saveDirty && before.mainDocumentResolution !== undefined && !before.projectConfig.mainDocument) {
        try {
          await refreshConfig();
        } catch (error) {
          if (sessionEpoch.current === epoch) report(displayAppError(error, settings.language));
          return;
        }
      }
      const w = workspaceRef.current;
      if (
        !w || sessionEpoch.current !== epoch ||
        Object.values(documentsRef.current).some((doc) => doc.dirty) ||
        Object.keys(pendingSaves.current).length > 0
      )
        return;
      const mainDocument = effectiveMainDocument(w);
      if (!mainDocument) {
        if (onMainDocumentRequired) onMainDocumentRequired();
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
      let sequence: number | null = null;
      try {
        setBusy(true);
        const trust = await api.getBuildTrustFingerprint(request);
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId
        )
          return;
        if (trust.recipeFingerprint && !trust.trusted) {
          setTrustRequest({
            request,
            fingerprint: trust.recipeFingerprint,
            reviewText: trust.reviewText ?? profileId,
          });
          return;
        }
        sequence = ++buildRequests.current[target];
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
        const latest =
          matchedEarly?.finished ??
          (matchedEarly?.progress &&
          buildProgressRank(matchedEarly.progress.state) >=
            buildProgressRank(initial.state)
            ? matchedEarly.progress
            : initial);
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
              if (
                sessionEpoch.current === epoch &&
                activeBuildIds.current[target] === result.buildId &&
                activeBuildRevisions.current[target] ===
                  snapshot.workspaceRevision
              ) {
                if (terminalBuild(snapshot.state)) {
                  handleFinished.current(snapshot);
                } else if (!processedBuildIds.current.has(result.buildId)) {
                  setBuilds((old) => {
                    const current = old[target];
                    return current?.buildId === result.buildId &&
                      buildProgressRank(current.state) >=
                        buildProgressRank(snapshot.state)
                      ? old
                      : { ...old, [target]: snapshot };
                  });
                  applyLogSnapshot(
                    target,
                    result.buildId,
                    request.workspaceRevision,
                    snapshot.log,
                    snapshot.logSequence,
                  );
                }
              }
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
        if (sessionEpoch.current === epoch)
          report(displayAppError(error, settings.language));
      } finally {
        if (sessionEpoch.current === epoch) setBusy(false);
      }
    },
    [applyLogSnapshot, refreshConfig, report, saveDocument, settings.language],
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
    async (context: Pick<PackageProposal, "workspaceId" | "initialMissingFile" | "mainDocument" | "workspaceRevision" | "target" | "installLog" | "installTruncated" | "priorInstallError">) => {
      const epoch = sessionEpoch.current;
      const sequence = ++preparationSequence.current;
      setPackageRequest(null);
      setPackagePreparation({
        workspaceId: context.workspaceId,
        initialMissingFile: context.initialMissingFile,
      });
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
        if (sessionEpoch.current === epoch && preparationSequence.current === sequence)
          setPackagePreparation(null);
      }
    },
    [settings.packageInstallMode],
  );
  const runPackageInstall = useCallback(
    async (pending: PackageProposal) => {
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
        setPackageRequest(null);
        await startBuild(pending.target, "manual");
      } catch (error) {
        if (
          sessionEpoch.current === epoch &&
          workspaceRef.current?.workspaceId === pending.workspaceId
        ) {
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
    [preparePackageProposal, report, settings.language, startBuild],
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
    async (target: BuildTarget) => {
      const w = workspaceRef.current;
      if (!w) return;
      const epoch = sessionEpoch.current;
      const request = ++artifactRequests.current[target];
      try {
        const artifact = await api.getArtifact(w.workspaceId, target);
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId ||
          artifactRequests.current[target] !== request
        )
          return;
        if (artifact) {
          const freshSuccess =
            successfulBuildIds.current[target] === artifact.buildId;
          if (freshSuccess) artifactStale.current[target] = false;
          const stale =
            artifact.stale ||
            artifactStale.current[target] ||
            artifact.workspaceRevision <
              (workspaceRef.current?.workspaceRevision ?? 0);
          setArtifacts((old) =>
            old[target] &&
            old[target]!.workspaceRevision > artifact.workspaceRevision
              ? old
              : { ...old, [target]: { ...artifact, stale } },
          );
        }
      } catch (error) {
        if (
          sessionEpoch.current === epoch &&
          artifactRequests.current[target] === request
        )
          report(displayAppError(error, settings.language));
      }
    },
    [report, settings.language],
  );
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
  const saveProjectConfig = useCallback(async (next: Workspace["projectConfig"]): Promise<Workspace | null> => {
    const w = workspaceRef.current;
    if (!w) return null;
    const epoch = sessionEpoch.current;
    const result = await api.setProjectConfig(w.workspaceId, next);
    const current = workspaceRef.current;
    if (sessionEpoch.current !== epoch || current?.workspaceId !== w.workspaceId) return null;
    const saved = workspaceWithProjectConfig(current, result);
    workspaceRef.current = saved;
    setWorkspace((old) => old?.workspaceId === w.workspaceId
      ? workspaceWithProjectConfig(old, result) : old);
    return saved;
  }, []);
  const updateConfig = useCallback(async (next: Workspace["projectConfig"]) => {
    const epoch = sessionEpoch.current;
    try {
      await saveProjectConfig(next);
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
        lspVersions.current[item.newPath] = 1;
        delete diskRevisions.current[item.oldPath];
        delete editVersions.current[item.oldPath];
        delete lspVersions.current[item.oldPath];
        void api.lspCloseDocument(w.workspaceId, item.oldPath).catch(() => {});
        void api
          .lspOpenDocument(
            w.workspaceId,
            item.newPath,
            item.newPath.endsWith(".bib") ? "bibtex" : "latex",
            item.data.content,
            1,
          )
          .catch(() => {});
      }
      setDocuments((old) => {
        const next = { ...old };
        for (const item of read) {
          delete next[item.oldPath];
          next[item.newPath] = {
            ...item.data,
            dirty: false,
            editVersion: editVersions.current[item.newPath],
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
    [affectedPaths, canMutatePath, dropRecovery],
  );
  const removeOpenPaths = useCallback(
    async (path: string) => {
      const w = workspaceRef.current;
      if (!w) return;
      if (!canMutatePath(path))
        throw new Error(t(settings.language, "saveBeforeDelete"));
      const affected = affectedPaths(path);
      for (const open of affected) {
        clearTimeout(saveTimers.current[open]);
        clearTimeout(lspTimers.current[open]);
        await dropRecovery(open);
        await api.clearRecovery(w.workspaceId, open);
        delete diskRevisions.current[open];
        delete editVersions.current[open];
        delete lspVersions.current[open];
        void api.lspCloseDocument(w.workspaceId, open).catch(() => {});
      }
      setDocuments((old) => {
        const next = { ...old };
        for (const open of affected) delete next[open];
        return next;
      });
      setTabs((old) => old.filter((open) => !affected.includes(open)));
      setActive((old) => (old && affected.includes(old) ? null : old));
    },
    [affectedPaths, canMutatePath, dropRecovery],
  );
  const flushForClose = useCallback(
    async (mode: "save" | "preserve"): Promise<boolean> => {
      const w = workspaceRef.current;
      if (!w) return true;
      const epoch = sessionEpoch.current;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await Promise.all(Object.values(pendingSaves.current));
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
        if (
          sessionEpoch.current !== epoch ||
          workspaceRef.current?.workspaceId !== w.workspaceId
        )
          return false;
        if (
          mode === "save"
            ? !Object.values(documentsRef.current).some((doc) => doc.dirty)
            : dirty.every(
                ([path, doc]) =>
                  documentsRef.current[path]?.content === doc.content,
              )
        )
          return true;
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
      const openPaths = new Set(Object.keys(documentsRef.current));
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
      for (const change of changes)
        if (openPaths.has(change.path) && documentsRef.current[change.path]) {
          const data = await api.readDocument(w.workspaceId, change.path);
          if (
            workspaceRef.current?.workspaceId !== w.workspaceId ||
            sessionEpoch.current !== epoch
          )
            return;
          const newerEdit =
            (editVersions.current[change.path] ?? 0) !== versions[change.path];
          if (!newerEdit) {
            diskRevisions.current[change.path] = data.revision;
            const lspVersion = (lspVersions.current[change.path] ?? 1) + 1;
            lspVersions.current[change.path] = lspVersion;
            void api
              .lspChangeDocument(
                w.workspaceId,
                change.path,
                data.content,
                lspVersion,
              )
              .catch(() => {});
          }
          setDocuments((old) =>
            old[change.path]
              ? {
                  ...old,
                  [change.path]: newerEdit
                    ? {
                        ...old[change.path],
                        conflict: {
                          diskContent: data.content,
                          diskRevision: data.revision,
                        },
                        dirty: true,
                      }
                    : {
                        ...data,
                        dirty: false,
                        editVersion: versions[change.path],
                      },
                }
              : old,
          );
        }
    },
    [refreshTree],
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
        setLogs((old) => ({ ...old, [event.target]: result.log }));
        const errorCode = result.errorCode ?? event.errorCode;
        if (errorCode) {
          setBuilds((old) => ({
            ...old,
            [event.target]: { ...event, errorCode },
          }));
          report(displayErrorCode(errorCode, settings.language));
        }
        const parsed = normalizeBuildDiagnostics(result.diagnostics);
        if (parsed.rejected)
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
          try {
            const mainDocument = activeBuildMainDocuments.current[event.target];
            if (!mainDocument) return;
            const prepared = await preparePackageProposal({
              workspaceId: event.workspaceId,
              initialMissingFile: result.missingPackage,
              mainDocument,
              workspaceRevision: event.workspaceRevision,
              target: event.target,
            });
            if (
              !prepared ||
              sessionEpoch.current !== epoch ||
              activeBuildIds.current[event.target] !== event.buildId ||
              activeBuildRevisions.current[event.target] !== event.workspaceRevision
            )
              return;
            if (
              settings.packageInstallMode === "automatic" &&
              prepared.canInstall &&
              !prepared.requiresConfirmation
            ) {
              await runPackageInstall(prepared);
            } else {
              setPackageRequest(prepared);
            }
          } catch (error) {
            report(displayAppError(error, settings.language));
          }
        }
      })
      .catch(() => {});
    if (event.state === "succeeded") {
      successfulBuildIds.current[event.target] = event.buildId;
      void refreshArtifact(event.target);
    } else markArtifactStale(event.target);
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
          if (
            sessionEpoch.current !== epoch ||
            activeBuildIds.current[target] !== buildId ||
            activeBuildRevisions.current[target] !== revision
          )
            return;
          if (terminalBuild(snapshot.state)) handleFinished.current(snapshot);
          else
            applyLogSnapshot(
              target,
              buildId,
              revision,
              snapshot.log,
              snapshot.logSequence,
            );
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
        if (doc.dirty)
          setDocuments((old) => ({
            ...old,
            [event.path]: {
              ...old[event.path],
              conflict: {
                diskContent: event.content,
                diskRevision: event.diskRevision,
              },
            },
          }));
        else {
          diskRevisions.current[event.path] = event.diskRevision;
          setDocuments((old) => ({
            ...old,
            [event.path]: {
              ...old[event.path],
              content: event.content,
              revision: event.diskRevision,
            },
          }));
          const version = (lspVersions.current[event.path] ?? 1) + 1;
          lspVersions.current[event.path] = version;
          void api
            .lspChangeDocument(
              event.workspaceId,
              event.path,
              event.content,
              version,
            )
            .catch(() => {});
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
            if (
              !activity.progress ||
              buildProgressRank(event.state) >=
                buildProgressRank(activity.progress.state)
            )
              activity.progress = event;
          }
          return;
        }
        if (processedBuildIds.current.has(event.buildId)) return;
        setBuilds((old) => {
          const current = old[event.target];
          return current?.buildId === event.buildId &&
            buildProgressRank(current.state) >= buildProgressRank(event.state)
            ? old
            : { ...old, [event.target]: event };
        });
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
    applyLogSnapshot,
  ]);
  useEffect(() => {
    if (!workspace || settings.previewMode !== "interval") return;
    const timer = setInterval(
      () => void startBuild(previewTargetRef.current, "interval"),
      settings.previewIntervalSeconds * 1000,
    );
    return () => clearInterval(timer);
  }, [
    workspace?.workspaceId,
    settings.previewMode,
    settings.previewIntervalSeconds,
    startBuild,
  ]);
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
    builds,
    logs,
    artifacts,
    busy,
    startBuild,
    cancelBuild,
    refreshArtifact,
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
    setPreviewTarget,
  };
}
