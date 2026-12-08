import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauri } from "@tauri-apps/api/core";
import {
  FilePlus2,
  FolderOpen,
  FolderPlus,
  PanelBottom,
  TerminalSquare,
} from "lucide-react";
import appLogo from "../src-tauri/icons/logo.svg?no-inline";
import {
  api,
  asAppError,
  defaultSettings,
  onNative,
  type AppError,
  type Artifact,
  type BuildEvent,
  type BuildTarget,
  type FigureImageSource,
  type ReviewedChange,
  type SearchProgress,
  type TreeEntry,
  type UserSettings,
  type PreparedWorkspaceOpen,
  type ZoteroPreviewResult,
} from "./bridge";
import { t, type Key } from "./i18n";
import { graphite, validateTheme, applyTheme, type Theme } from "./theme";
import { useWorkspace } from "./model";
import {
  WorkspaceGroups,
  addTab,
  initialGroups,
  preferredPreviewTarget,
  pruneUnavailableSources,
  revealPdfBesideSource,
  sourceLayoutBesidePdf,
  sourceGroupForPath,
  tabKey,
} from "./WorkspaceGroups";
import type { EditorGroup } from "./bridge";
import { removeGroupTabs } from "./editorTabs";
import { FileTree, type ExplorerContextAnchor } from "./FileTree";
import { useExplorerDrag } from "./explorerDrag";
import type { FigureDrop } from "./editorFigureDrop";
import { figureGraphicsPath, figureImageBase64, isFigureImageName, maxFigureImageBytes } from "./figureImages";
import { ExplorerMenu, ExplorerNameEditor, type ExplorerCommand, type ExplorerNameRequest } from "./ExplorerOverlay";
import { containsEntry, copiedEntryName, displayEntryPath, entryPath, flattenExplorerTree, parentDirectory } from "./explorerPaths";
import { writeClipboardText } from "./clipboard";
import { SettingsView, type SettingsPage } from "./SettingsView";
import { pdfEngineLabels } from "./pdfEngine";
import { fixtureEnabled } from "./fixture";
import {
  Button,
  Dialog,
  DiffReview,
  IconButton,
  Notice,
  Select,
  Splitter,
  Tabs,
  TextAreaField,
  TextField,
  Toggle,
  UILanguage,
} from "./ui";
import {
  appendTerminalOutput,
  emptyTerminalOutput,
  type TerminalOutput,
} from "./terminalOutput";
import { defaultKeybindings, matchesShortcut } from "./keybindings";
import { replaceSearchMatches } from "./searchReplace";
import { installWithFinalFlush } from "./updateFlow";
import { LspTools, type LspToolsProps } from "./LspTools";
import { ProjectOutline } from "./ProjectOutline";
import type { LspRange } from "./lspActions";
import { OutlineNavigation, type PdfJump } from "./outlineNavigation";
import { displayAppError, displayErrorCode } from "./errorMessages";
import { CommandPalette, type PaletteCommand } from "./CommandPalette";
import { WorkspaceHeader, WorkspaceRail } from "./WorkspaceChrome";
import type { EditorSearchRequest } from "./Editor";
import { MainDocumentDialog, type MainDocumentOptions } from "./MainDocumentDialog";
import { effectiveMainDocument } from "./mainDocumentState";
import { NewProjectDialog } from "./NewProjectDialog";
import { PackageInstallDialog } from "./PackageInstallDialog";
import { ProblemsView } from "./ProblemsView";
import { FileMenu, type FileMenuAction } from "./FileMenu";
import { ZoteroDialog, type ZoteroDialogRequest } from "./ZoteroDialog";
import type { SourceNavigation } from "./sourceNavigation";

type Sidebar = "explorer" | "search" | "outline";
type Bottom = "problems" | "log" | "terminal";
type AppAction = FileMenuAction & {
  paletteDescription?: string;
  paletteKeywords?: readonly string[];
};
const workspaceSidebarId = "workspace-sidebar";
type Modal =
  | "settings"
  | "newProject"
  | "newFile"
  | "delete"
  | "palette"
  | "zotero"
  | "mainDocument"
  | "assistants"
  | "math"
  | "repairConfig"
  | "missingRecovery"
  | null;
const TerminalView = lazy(() =>
  import("./TerminalView").then((module) => ({ default: module.TerminalView })),
);
const MathAssistant = lazy(() =>
  import("./MathAssistant").then((module) => ({
    default: module.MathAssistant,
  })),
);
type ZoteroSource = {
  path: string;
  groupId: string;
  line: number;
  column: number;
  content: string;
  editVersion: number;
};
type ZoteroSession = { workspaceId: string; source?: ZoteroSource };
type TabCloseRequest = {
  workspaceId: string;
  groupId: string;
  keys: ReadonlySet<string>;
  paths: string[];
  dirty: { path: string; editVersion: number }[];
};
type MainDocumentRequest = { workspaceId: string; epoch: number; target?: BuildTarget };
function zoteroInputError(code: string): AppError {
  return { code, localizationKey: "operationFailed", retryable: true };
}
const buildStateKey: Record<BuildEvent["state"], Key> = {
  queued: "buildQueued",
  running: "buildRunning",
  succeeded: "buildSucceeded",
  failed: "buildFailed",
  canceled: "buildCanceled",
  superseded: "buildSuperseded",
};

export function App() {
  const [settings, setSettings] = useState<UserSettings>(defaultSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const settingsQueue = useRef<Promise<void>>(Promise.resolve());
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [recentProjects, setRecentProjects] = useState<{ path: string; rootName: string }[]>([]);
  const recentRequestSequence = useRef(0);
  const [transitionBusy, setTransitionBusy] = useState(false);
  const transitionInFlight = useRef(false);
  const [transitionGuard, setTransitionGuard] = useState(false);
  const transitionResolver = useRef<((choice: "save" | "preserve" | null) => void) | null>(null);
  const requestedFileIds = useRef(new Set<string>());
  const actionsRef = useRef<AppAction[]>([]);
  const startupSequence = useRef(0);
  const [theme, setTheme] = useState<Theme>(graphite);
  const [updateInfo, setUpdateInfo] = useState<{
    available: boolean;
    version?: string;
    notes?: string;
  } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<
    | "checking"
    | "ready"
    | "offline"
    | "unconfigured"
    | "installing"
    | "installed"
  >("checking");
  const [updateProgress, setUpdateProgress] = useState<{
    downloadedBytes: number;
    totalBytes?: number;
    downloaded?: boolean;
  } | null>(null);
  const updateInFlight = useRef(false);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string>();
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const report = useCallback((message: string) => setNotice(message), []);
  const model = useWorkspace(settings, report);
  const modelRef = useRef(model);
  modelRef.current = model;
  const [sidebar, setSidebar] = useState<Sidebar>("explorer");
  const sidebarSearchInput = useRef<HTMLInputElement>(null);
  const [focusSidebarSearch, setFocusSidebarSearch] = useState(0);
  const [bottom, setBottom] = useState<Bottom>("problems");
  const [bottomOpen, setBottomOpen] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [mainDocumentRequest, setMainDocumentRequest] = useState<MainDocumentRequest | null>(null);
  const [loadingMainDocuments, setLoadingMainDocuments] = useState(false);
  const resolvingBuildMain = useRef<number | null>(null);
  const [recentCommands, setRecentCommands] = useState<string[]>([]);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>("general");
  function openSettings(page: SettingsPage = "general") {
    setSettingsPage(page);
    setModal("settings");
  }
  const [closeRequested, setCloseRequested] = useState(false);
  const [windowClosing, setWindowClosing] = useState(false);
  const [pendingTabClose, setPendingTabClose] = useState<TabCloseRequest | null>(null);
  const pendingTabCloseRef = useRef<TabCloseRequest | null>(null);
  const closingTabs = useRef(false);
  const [tabCloseBusy, setTabCloseBusy] = useState(false);
  const [configRepair, setConfigRepair] = useState<{
    content: string;
    revision: string;
  } | null>(null);
  const [recoveryDestination, setRecoveryDestination] = useState("");
  const shownMissingRecovery = useRef<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(19);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  function showSidebar(view: Sidebar) {
    setSidebar(view);
    setSidebarCollapsed(false);
    if (view === "search") setFocusSidebarSearch((request) => request + 1);
  }
  function toggleSidebar() {
    setSidebarCollapsed((collapsed) => !collapsed);
  }
  useEffect(() => {
    if (!focusSidebarSearch) return;
    const frame = requestAnimationFrame(() => sidebarSearchInput.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focusSidebarSearch]);
  const [workSplit, setWorkSplit] = useState(55);
  const [panelHeight, setPanelHeight] = useState(72);
  const [rightTab, setRightTab] = useState<BuildTarget>("pdf");
  const [pdfJump, setPdfJump] = useState<PdfJump | null>(null);
  const [navigation, setNavigation] = useState<(SourceNavigation & { groupId?: string }) | null>(null);
  const [editorSearchRequest, setEditorSearchRequest] = useState<(EditorSearchRequest & { groupId: string; workspaceId: string }) | null>(null);
  const editorSearchSequence = useRef(0);
  const finishEditorSearchRequest = useCallback((id: number) => {
    setEditorSearchRequest((request) => request?.id === id ? null : request);
  }, []);
  const [insertion, setInsertion] = useState<{
    path: string;
    text: string;
    id: number;
  } | null>(null);
  const [selectedText, setSelectedText] = useState("");
  const [assetPreviews, setAssetPreviews] = useState<
    Record<string, { mimeType: string; artifact: Artifact }>
  >({});
  const [assetErrors, setAssetErrors] = useState<Record<string, string>>({});
  const assetRequests = useRef(new Set<string>());
  const [groups, setGroups] = useState<EditorGroup[]>(initialGroups);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const missingRecoveryPreferredGroup = useRef<Record<string, string>>({});
  const [sessionReady, setSessionReady] = useState(false);
  const sessionReadyRef = useRef(sessionReady);
  sessionReadyRef.current = sessionReady;
  const [activeGroup, setActiveGroup] = useState("source");
  const activeGroupRef = useRef(activeGroup);
  activeGroupRef.current = activeGroup;
  const [groupSizes, setGroupSizes] = useState([55, 45]);
  const groupSizesRef = useRef(groupSizes);
  groupSizesRef.current = groupSizes;
  const outlineNavigation = useRef<OutlineNavigation | null>(null);
  useEffect(() => () => { outlineNavigation.current?.cancel(); }, []);
  const [search, setSearch] = useState("");
  const [replace, setReplace] = useState("");
  const [results, setResults] = useState<
    { path: string; line: number; column: number; preview: string }[]
  >([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchScopeLimited, setSearchScopeLimited] = useState(false);
  const [searchRunning, setSearchRunning] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [entryName, setEntryName] = useState("");
  const [selectedEntry, setSelectedEntry] = useState<TreeEntry | null>(null);
  const [explorerContext, setExplorerContext] = useState<{
    entry: TreeEntry | null;
    anchor: ExplorerContextAnchor;
  } | null>(null);
  const [explorerName, setExplorerName] = useState<ExplorerNameRequest | null>(null);
  const [explorerSelection, setExplorerSelection] = useState<string | null>(null);
  const [explorerClipboard, setExplorerClipboard] = useState<{
    workspaceId: string;
    entry: TreeEntry;
    kind: "cut" | "copy";
  } | null>(null);
  const explorerMutation = useRef(false);
  const reviewPending = useRef(false);
  const [reviewApplying, setReviewApplying] = useState(false);
  const [template, setTemplate] = useState<
    "empty" | "article" | "report" | "thesis"
  >("article");
  const [projectName, setProjectName] = useState("");
  const [parentPath, setParentPath] = useState("");
  const projectCreationPending = useRef(false);
  const [projectCreating, setProjectCreating] = useState(false);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const editorPositions = useRef(new Map<string, { workspaceId: string; path: string; line: number; column: number }>());
  const [appZoom, setAppZoom] = useState(1);
  const [zoteroSession, setZoteroSession] = useState<ZoteroSession | null>(null);
  const zoteroSessionRef = useRef<ZoteroSession | null>(null);
  const [assistantKind, setAssistantKind] = useState<
    "index" | "glossary" | "nomenclature"
  >("index");
  const [assistantKey, setAssistantKey] = useState("example");
  const [assistantName, setAssistantName] = useState("Example");
  const [assistantDescription, setAssistantDescription] =
    useState("An example entry");
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] =
    useState<TerminalOutput>(emptyTerminalOutput);
  const terminalIdRef = useRef<string | null>(null);
  const pendingTerminalOutput = useRef<Record<string, TerminalOutput>>({});
  const terminalListenerReady = useRef<Promise<void> | null>(null);
  const openingTerminal = useRef(false);
  const language = settings.language;
  const w = model.workspace;
  const workspaceEpoch = model.getWorkspaceEpoch();
  const mainDocument = effectiveMainDocument(w);
  const backgroundPackageInstall = model.packageInstall?.background ? model.packageInstall : null;
  const pdfVisible = groups.some((group) => group.active === "pdf");
  const htmlVisible = groups.some((group) => group.active === "html");
  const previewReady = !!w && sessionReady && !transitionBusy && !transitionGuard &&
    !windowClosing && updateStatus !== "installing" && updateStatus !== "installed";
  useLayoutEffect(() => {
    const targets: BuildTarget[] = [];
    if (pdfVisible) targets.push("pdf");
    if (htmlVisible) targets.push("html");
    modelRef.current.configureAutoPreview(targets, previewReady);
  });
  useEffect(() => {
    if (!w?.workspaceId || !sessionReady) return;
    const restoredGroups = groupsRef.current;
    const restoredSizes = groupSizesRef.current;
    const restoredFocus = activeGroupRef.current;
    let active = true;
    void modelRef.current.restoreArtifact("pdf").then((found) => {
      if (!active || !found || modelRef.current.getWorkspaceEpoch() !== workspaceEpoch ||
        groupsRef.current !== restoredGroups || groupSizesRef.current !== restoredSizes ||
        activeGroupRef.current !== restoredFocus ||
        restoredGroups.some((group) => group.active === "pdf")) return;
      const focused = restoredGroups.find((group) => group.id === restoredFocus) ?? restoredGroups[0];
      if (!focused) return;
      const next = revealPdfBesideSource(restoredGroups, restoredSizes, focused.id, `group-${crypto.randomUUID()}`);
      if (next) updateWorkspaceLayout(next.groups, focused.id, next.sizes);
    });
    return () => { active = false; };
  }, [w?.workspaceId, workspaceEpoch, sessionReady]);
  useEffect(() => {
    if (mainDocumentRequest && mainDocumentRequest.epoch !== workspaceEpoch) {
      setMainDocumentRequest(null);
      setModal((current) => current === "mainDocument" ? null : current);
    }
  }, [mainDocumentRequest, workspaceEpoch]);
  const showMainDocumentOptions = modal === "mainDocument" || (modal === "settings" && settingsPage === "project");
  useEffect(() => {
    if (!w?.workspaceId || !showMainDocumentOptions) return;
    let current = true;
    setLoadingMainDocuments(true);
    void model.refreshConfig().catch(() => {}).finally(() => {
      if (current) setLoadingMainDocuments(false);
    });
    return () => { current = false; setLoadingMainDocuments(false); };
  }, [showMainDocumentOptions, workspaceEpoch, w?.workspaceId, model.refreshConfig]);
  useEffect(() => {
    setExplorerContext(null);
    setExplorerName(null);
    setExplorerClipboard(null);
    setExplorerSelection(null);
    setSelectedEntry(null);
  }, [w?.workspaceId]);
  useEffect(() => setExplorerSelection(null), [model.active]);
  useEffect(() => {
    if (sidebar !== "explorer" || sidebarCollapsed || modal) {
      setExplorerContext(null);
      setExplorerName(null);
    }
  }, [sidebar, sidebarCollapsed, modal]);
  const pdfBuild = model.builds.pdf;
  const pdfEngineResolution =
    (pdfBuild?.workspaceRevision === w?.workspaceRevision
      ? pdfBuild?.pdfEngineResolution
      : undefined) ?? w?.pdfEngineResolution;
  useEffect(() => {
    if (zoteroSessionRef.current && (modal !== "zotero" || zoteroSessionRef.current.workspaceId !== w?.workspaceId)) {
      zoteroSessionRef.current = null;
      setZoteroSession(null);
      if (modal === "zotero") setModal(null);
    }
  }, [modal, w?.workspaceId]);
  useEffect(() => {
    for (const [groupId, position] of editorPositions.current) {
      const group = groups.find((item) => item.id === groupId);
      if (position.workspaceId !== w?.workspaceId || group?.active !== tabKey({ kind: "source", path: position.path }))
        editorPositions.current.delete(groupId);
    }
  }, [groups, w?.workspaceId]);
  useEffect(() => {
    if (pendingTabCloseRef.current && pendingTabCloseRef.current.workspaceId !== w?.workspaceId) {
      pendingTabCloseRef.current = null;
      setPendingTabClose(null);
    }
  }, [w?.workspaceId]);
  useEffect(() => {
    const missing = model.missingRecovery[0];
    if (!w || !missing) return;
    const identity = `${w.workspaceId}:${missing.path}`;
    if (shownMissingRecovery.current === identity) return;
    shownMissingRecovery.current = identity;
    const basename = missing.path.split("/").at(-1) ?? "recovered.tex";
    const dot = basename.lastIndexOf(".");
    setRecoveryDestination(
      dot > 0
        ? `${basename.slice(0, dot)}-recovered${basename.slice(dot)}`
        : `${basename}-recovered.tex`,
    );
    setModal((current) => current ?? "missingRecovery");
  }, [w?.workspaceId, model.missingRecovery]);
  const activeDocument = model.active
    ? model.documents[model.active]
    : undefined;
  const selectedMode =
    settings.appearance === "system"
      ? window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : settings.appearance;

  const persistSettings = useCallback(
    (
      update: (current: UserSettings) => UserSettings,
    ): Promise<UserSettings> => {
      const task = settingsQueue.current.then(async () => {
        let current = settingsRef.current;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const next = update(current);
            if (next === current) return current;
            const saved = await api.setUserSettings(next);
            settingsRef.current = saved;
            setSettings(saved);
            return saved;
          } catch (error) {
            if (asAppError(error).code !== "SETTINGS_CONFLICT" || attempt === 1)
              throw error;
            current = await api.getUserSettings();
            settingsRef.current = current;
            setSettings(current);
          }
        }
        throw new Error("Settings update failed");
      });
      settingsQueue.current = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    [],
  );
  function updateExplorerPins(workspaceId: string, update: (pins: readonly string[]) => string[]) {
    return persistSettings((current) => {
      const session = current.workspaceSessions[workspaceId];
      const previous = session?.explorerPins ?? [];
      const pins = [...new Set(update(previous))];
      if (pins.length === previous.length && pins.every((path, i) => path === previous[i]))
        return current;

      return {
        ...current,
        workspaceSessions: {
          ...current.workspaceSessions,
          [workspaceId]: {
            ...(session ?? { tabs: [], active: null, splitTabs: [], splitActive: null }),
            explorerPins: pins.length ? pins : undefined,
          },
        },
      };
    });
  }

  const flushVisibleSettings = async () => {
    const currentWorkspace = modelRef.current.workspace;
    const layout = {
      sidebarWidth, sidebarCollapsed, workSplit, panelHeight,
      bottomOpen, sidebar, bottom, rightTab,
    };
    const session = currentWorkspace && sessionReadyRef.current ? {
      tabs: modelRef.current.tabs,
      active: modelRef.current.active,
      splitTabs: [],
      splitActive: null,
      groups: groupsRef.current,
      activeGroup,
      groupSizes,
    } : null;
    await persistSettings((current) => ({
      ...current,
      layout,
      workspaceSessions: session && currentWorkspace
        ? {
          ...current.workspaceSessions,
          [currentWorkspace.workspaceId]: {
            ...current.workspaceSessions[currentWorkspace.workspaceId], ...session,
          },
        }
        : current.workspaceSessions,
    }));
    await settingsQueue.current;
  };
  const flushVisibleSettingsRef = useRef(flushVisibleSettings);
  flushVisibleSettingsRef.current = flushVisibleSettings;
  const refreshRecentProjects = async () => {
    const sequence = ++recentRequestSequence.current;
    try {
      const listed = await api.listRecentWorkspaces();
      if (sequence === recentRequestSequence.current)
        setRecentProjects(listed.workspaces.slice(0, 10));
    } catch (error) {
      if (sequence === recentRequestSequence.current)
        report(displayAppError(error, settingsRef.current.language));
    }
  };

  useEffect(() => {
    void api
      .getUserSettings()
      .then(async (loaded) => {
        settingsRef.current = loaded;
        setSettings(loaded);
        setSidebarWidth(loaded.layout.sidebarWidth);
        setSidebarCollapsed(loaded.layout.sidebarCollapsed ?? false);
        setWorkSplit(loaded.layout.workSplit);
        setPanelHeight(loaded.layout.panelHeight);
        setBottomOpen(loaded.layout.bottomOpen);
        setSidebar(loaded.layout.sidebar);
        setBottom(loaded.layout.bottom);
        setRightTab(loaded.layout.rightTab);
        try {
          const listed = await api.listThemes();
          const selected = listed.themes.find(
            (item) => item.id === loaded.selectedTheme,
          );
          if (selected) setTheme(validateTheme(selected, [graphite.id]));
          if (listed.fallback) report(t(loaded.language, "themeInvalid"));
        } catch {
          /* Built-in theme remains available. */
        }
        setSettingsLoaded(true);
        void refreshRecentProjects();
      })
      .catch((error) =>
        report(displayAppError(error, settingsRef.current.language)),
      );
  }, [report]);
  useEffect(() => {
    if (!settingsLoaded) return;
    let active = true;
    const checkMetadata = () => {
      void api
        .checkUpdate()
        .then((result) => {
          if (!active || updateInFlight.current) return;
          setUpdateInfo(result);
          setUpdateStatus((current) =>
            current === "installed" ? current : "ready",
          );
        })
        .catch((error) => {
          if (!active || updateInFlight.current) return;
          setUpdateStatus((current) =>
            current === "installed"
              ? current
              : asAppError(error).code === "UPDATE_NOT_CONFIGURED"
                ? "unconfigured"
                : "offline",
          );
        });
    };
    checkMetadata();
    const daily = window.setInterval(checkMetadata, 24 * 60 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(daily);
    };
  }, [settingsLoaded]);
  useEffect(() => {
    const listener = onNative<{
      chunkBytes?: number;
      totalBytes?: number;
      downloaded?: boolean;
    }>("updateProgress", (event) =>
      setUpdateProgress((current) => ({
        downloadedBytes:
          (current?.downloadedBytes ?? 0) + (event.chunkBytes ?? 0),
        totalBytes: event.totalBytes ?? current?.totalBytes,
        downloaded: event.downloaded ?? current?.downloaded,
      })),
    );
    return () => {
      void listener.then((stop) => stop());
    };
  }, []);
  useEffect(() => {
    const listener = onNative<{ code: string; localizationKey: string; detail?: string; retryable: boolean }>(
      "workspaceSessionWarning",
      (error) => report(displayAppError(error, settingsRef.current.language)),
    );
    return () => { void listener.then((stop) => stop()); };
  }, [report]);
  useEffect(() => {
    if (!settingsLoaded) return;
    const sequence = ++startupSequence.current;
    void (async () => {
      try {
        const current = await api.currentWorkspace();
        if (sequence !== startupSequence.current) return;
        if (current && !current.focusedElsewhere) {
          await enterWorkspace(current);
          await refreshRecentProjects();
          return;
        }
        if (settingsRef.current.restoreLastWorkspace) {
          const restored = await api.restoreLastWorkspace();
          if (sequence !== startupSequence.current) return;
          if (restored && !restored.focusedElsewhere) {
            await enterWorkspace(restored);
            await refreshRecentProjects();
          }
        }
      } catch (error) {
        if (sequence !== startupSequence.current) return;
        if (asAppError(error).code === "OPEN_STALE" && transitionInFlight.current) return;
        report(displayAppError(error, settingsRef.current.language, "restoredProjectUnavailable"));
      }
    })();
    return () => { startupSequence.current += 1; };
  }, [settingsLoaded]);
  useEffect(() => {
    let alive = true;
    const listener = onNative<{ windowLabel: string }>(
      "windowCloseRequested",
      (event) => {
        if (!alive) return;
        if (event.windowLabel !== getCurrentWindow().label) return;
        if (transitionInFlight.current) {
          void api.completeWindowClose("cancel");
          return;
        }
        modelRef.current.configureAutoPreview([], false);
        setWindowClosing(true);
        if (
          Object.values(modelRef.current.documents).some(
            (document) => document.dirty,
          )
        )
          setCloseRequested(true);
        else
          void modelRef.current
            .flushForClose("preserve")
            .then(async (ready) => {
              if (ready) {
                await flushVisibleSettingsRef.current();
                await api.completeWindowClose("close");
              } else setWindowClosing(false);
            })
            .catch((error) => {
              setWindowClosing(false);
              report(
                displayAppError(
                  error,
                  settingsRef.current.language,
                  "operationFailed",
                ),
              );
            });
      },
    );
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (
        Object.values(modelRef.current.documents).some(
          (document) => document.dirty,
        )
      )
        event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      alive = false;
      void listener.then((stop) => stop());
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [report]);
  useEffect(() => {
    if (!settingsLoaded) return;
    const timer = setTimeout(() => {
      const layout = {
        sidebarWidth,
        sidebarCollapsed,
        workSplit,
        panelHeight,
        bottomOpen,
        sidebar,
        bottom,
        rightTab,
      };
      if (JSON.stringify(settingsRef.current.layout) !== JSON.stringify(layout))
        void persistSettings((current) => ({ ...current, layout })).catch(
          () => {},
        );
    }, 550);
    return () => clearTimeout(timer);
  }, [
    settingsLoaded,
    sidebarWidth,
    sidebarCollapsed,
    workSplit,
    panelHeight,
    bottomOpen,
    sidebar,
    bottom,
    rightTab,
    persistSettings,
  ]);
  useEffect(() => {
    if (!settingsLoaded || !w || !sessionReady) return;
    const timer = setTimeout(() => {
      const session = {
        tabs: model.tabs,
        active: model.active,
        splitTabs: [],
        splitActive: null,
        groups,
        activeGroup,
        groupSizes,
      };
      void persistSettings((current) => {
        const previous = current.workspaceSessions[w.workspaceId];
        const next = { ...previous, ...session };
        if (JSON.stringify(previous) === JSON.stringify(next)) return current;
        return {
          ...current,
          workspaceSessions: { ...current.workspaceSessions, [w.workspaceId]: next },
        };
      }).catch(() => {});
    }, 550);
    return () => clearTimeout(timer);
  }, [
    settingsLoaded,
    w?.workspaceId,
    sessionReady,
    model.tabs,
    model.active,
    groups,
    activeGroup,
    groupSizes,
    persistSettings,
  ]);
  useEffect(() => {
    applyTheme(theme, selectedMode);
    document.documentElement.lang = language;
    const listener = () =>
      applyTheme(
        theme,
        settings.appearance === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : selectedMode,
      );
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener("change", listener);
    return () => media?.removeEventListener("change", listener);
  }, [theme, selectedMode, settings.appearance, language]);
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--editor-font-size",
      `${settings.editorFontSize}px`,
    );
    document.documentElement.dataset.density = settings.density;
  }, [settings.editorFontSize, settings.density]);
  useEffect(() => {
    if (!isTauri()) {
      document.documentElement.style.zoom = String(appZoom);
      return () => {
        document.documentElement.style.zoom = "";
      };
    }
    void getCurrentWebview()
      .setZoom(appZoom)
      .catch((error) => report(displayAppError(error, language)));
  }, [appZoom, language]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        ["+", "=", "-", "0"].includes(event.key)
      ) {
        event.preventDefault();
        setAppZoom((current) =>
          event.key === "0"
            ? 1
            : Math.max(
                0.75,
                Math.min(
                  2,
                  Math.round(
                    (current + (event.key === "-" ? -0.25 : 0.25)) * 4,
                  ) / 4,
                ),
              ),
        );
        return;
      }
      for (const id of Object.keys(defaultKeybindings) as (keyof typeof defaultKeybindings)[]) {
        if (matchesShortcut(event, settings.keybindings[id] ?? defaultKeybindings[id])) {
          const action = actionsRef.current.find((item) => item.id === id);
          if (action?.enabled) {
            event.preventDefault();
            void action.onSelect();
          }
          return;
        }
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [
    settings.keybindings,
  ]);
  useEffect(() => {
    if (!w || !search.trim()) {
      setResults([]);
      setSearchTruncated(false);
      setSearchScopeLimited(false);
      setSearchRunning(false);
      return;
    }
    let canceled = false;
    let requestId: string | null = null;
    let stop: (() => void) | null = null;
    const early: SearchProgress[] = [];
    const workspaceId = w.workspaceId;
    setResults([]);
    setSearchTruncated(false);
    setSearchScopeLimited(false);
    setSearchRunning(true);
    const accept = (event: SearchProgress) => {
      if (
        canceled ||
        event.workspaceId !== workspaceId ||
        event.requestId !== requestId
      )
        return;
      setResults((old) => [...old, ...event.matches].slice(0, 2000));
      setSearchTruncated((old) => old || event.truncated);
      setSearchScopeLimited((old) => old || event.scopeLimited);
      if (event.done || event.cancelled) setSearchRunning(false);
    };
    const timer = setTimeout(() => {
      if (fixtureEnabled) {
        void api
          .searchWorkspace(workspaceId, search)
          .then((response) => {
            if (!canceled) {
              setResults(response.matches);
              setSearchTruncated(response.truncated);
              setSearchRunning(false);
            }
          })
          .catch((error) => {
            if (!canceled) {
              setSearchRunning(false);
              report(
                displayAppError(
                  error,
                  settingsRef.current.language,
                  "operationFailed",
                ),
              );
            }
          });
        return;
      }
      void (async () => {
        stop = await onNative<SearchProgress>("searchProgress", (event) => {
          if (requestId === null && event.workspaceId === workspaceId) {
            if (early.length < 40) early.push(event);
            return;
          }
          accept(event);
        });
        if (canceled) {
          stop();
          return;
        }
        const started = await api.startSearch(
          workspaceId,
          search,
          caseSensitive,
          2000,
        );
        requestId = started.requestId;
        if (canceled) {
          await api.cancelSearch(workspaceId, requestId);
          return;
        }
        for (const event of early) accept(event);
      })().catch((error) => {
        if (!canceled) {
          setSearchRunning(false);
          report(
            displayAppError(
              error,
              settingsRef.current.language,
              "operationFailed",
            ),
          );
        }
      });
    }, 250);
    return () => {
      canceled = true;
      clearTimeout(timer);
      stop?.();
      if (requestId)
        void api.cancelSearch(workspaceId, requestId).catch(() => {});
    };
  }, [w?.workspaceId, search, caseSensitive, report]);
  useEffect(() => {
    if (!w) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    terminalListenerReady.current = onNative<{
      workspaceId: string;
      terminalId: string;
      dataBase64: string;
    }>("terminalOutput", (event) => {
      if (
        event.workspaceId !== w.workspaceId ||
        typeof event.dataBase64 !== "string"
      )
        return;
      try {
        if (event.terminalId === terminalIdRef.current)
          setTerminalOutput((old) =>
            appendTerminalOutput(old, event.dataBase64),
          );
        else if (openingTerminal.current)
          pendingTerminalOutput.current[event.terminalId] =
            appendTerminalOutput(
              pendingTerminalOutput.current[event.terminalId] ??
                emptyTerminalOutput,
              event.dataBase64,
            );
      } catch {
        report(t(settingsRef.current.language, "operationFailed"));
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    });
    return () => {
      active = false;
      unlisten?.();
      terminalListenerReady.current = null;
    };
  }, [w?.workspaceId, report]);

  async function setPreference(next: UserSettings) {
    try {
      const changes = Object.fromEntries(
        Object.keys(next)
          .filter(
            (key) =>
              key !== "settingsRevision" &&
              JSON.stringify(next[key as keyof UserSettings]) !==
                JSON.stringify(settings[key as keyof UserSettings]),
          )
          .map((key) => [key, next[key as keyof UserSettings]]),
      ) as Partial<UserSettings>;
      await persistSettings((current) => ({ ...current, ...changes }));
    } catch (error) {
      report(displayAppError(error, language));
    }
  }
  async function enterWorkspace(opened: NonNullable<typeof w>) {
    const sequence = ++startupSequence.current;
    outlineNavigation.current?.cancel();
    setNavigation(null);
    setPdfJump(null);
    if (opened.sessionWarning && !transitionInFlight.current)
      report(displayAppError(opened.sessionWarning, settingsRef.current.language));
    setSessionReady(false);
    sessionReadyRef.current = false;
    missingRecoveryPreferredGroup.current = {};
    setAssetPreviews({});
    setAssetErrors({});
    assetRequests.current.clear();
    await model.loadWorkspace(opened);
    if (sequence !== startupSequence.current) return;
    if (opened.projectConfigError) {
      try {
        const repair = await api.readProjectConfigSource(opened.workspaceId);
        if (sequence !== startupSequence.current) return;
        setConfigRepair(repair);
        setModal("repairConfig");
      } catch (error) {
        report(displayAppError(error, language));
      }
    }
    const session = settingsRef.current.workspaceSessions[opened.workspaceId];
    let selectedPreviewTarget: BuildTarget = "pdf";
    if (session) {
      const sourcePaths = new Set([
        ...session.tabs,
        ...(session.groups ?? []).flatMap((group) =>
          group.tabs
            .filter((tab) => tab.kind === "source" && tab.path)
            .map((tab) => tab.path!),
        ),
      ]);
      const openedPaths = new Set<string>();
      for (const path of sourcePaths) {
        if (sequence !== startupSequence.current) return;
        if ((await model.openDocument(path)) === "opened") openedPaths.add(path);
      }
      if (sequence !== startupSequence.current) return;
      if (session.active && openedPaths.has(session.active))
        model.setActive(session.active);
      if (session.groups?.length) {
        for (const group of session.groups)
          for (const tab of group.tabs)
            if (tab.kind === "source" && tab.path)
              missingRecoveryPreferredGroup.current[tab.path] = group.id;
        const restoredGroups = pruneUnavailableSources(
          session.groups,
          openedPaths,
        );
        const restoredActiveGroup =
          session.activeGroup ?? session.groups[0].id;
        setGroups(restoredGroups);
        setActiveGroup(restoredActiveGroup);
        selectedPreviewTarget = preferredPreviewTarget(
          restoredGroups,
          restoredActiveGroup,
          settingsRef.current.layout.rightTab,
        );
        setGroupSizes(
          session.groupSizes?.length === session.groups.length
            ? session.groupSizes
            : session.groups.map(() => 100 / session.groups!.length),
        );
      } else {
        setGroups(
          session.active && openedPaths.has(session.active)
            ? addTab(initialGroups, "source", {
                kind: "source",
                path: session.active,
              })
            : initialGroups,
        );
        setActiveGroup("source");
        setGroupSizes([
          settingsRef.current.layout.workSplit,
          100 - settingsRef.current.layout.workSplit,
        ]);
      }
    } else {
      setGroups(initialGroups);
      setActiveGroup("source");
      setGroupSizes([
        settingsRef.current.layout.workSplit,
        100 - settingsRef.current.layout.workSplit,
      ]);
    }
    setRightTab(selectedPreviewTarget);
    setSessionReady(true);
    sessionReadyRef.current = true;
  }
  async function openRequestedFile(workspaceId: string, intent: { requestId: string; path: string }) {
    if (!sessionReadyRef.current || requestedFileIds.current.has(intent.requestId) || modelRef.current.workspace?.workspaceId !== workspaceId) return;
    requestedFileIds.current.add(intent.requestId);
    try {
      if (await openSource(intent.path) && modelRef.current.workspace?.workspaceId === workspaceId && sessionReadyRef.current)
        await api.acknowledgeRequestedFile(workspaceId, intent.requestId);
    } catch (error) {
      report(displayAppError(error, settingsRef.current.language));
    } finally {
      requestedFileIds.current.delete(intent.requestId);
    }
  }
  async function openSource(path: string, shouldActivate?: () => boolean, pdfGroupId?: string): Promise<boolean> {
    if (!shouldActivate) { outlineNavigation.current?.cancel(); setPdfJump(null); setNavigation(null); }
    const workspaceId = modelRef.current.workspace?.workspaceId;
    const outcome = await modelRef.current.openDocument(path, shouldActivate);
    if (modelRef.current.workspace?.workspaceId !== workspaceId || (shouldActivate && !shouldActivate())) return false;
    if (outcome === "binary") {
      return pdfGroupId === undefined && openAsset(path);
    }
    if (outcome !== "opened") return false;
    const pdfLayout = pdfGroupId === undefined ? null : sourceLayoutBesidePdf(
      groupsRef.current, groupSizesRef.current, pdfGroupId, path, () => `group-${crypto.randomUUID()}`,
    );
    if (pdfGroupId !== undefined && !pdfLayout) return false;
    const current = pdfLayout?.groups ?? groupsRef.current;
    const destination = pdfLayout?.groupId ?? sourceGroupForPath(current, path, activeGroupRef.current);
    if (!destination) return false;
    const next = addTab(current, destination, { kind: "source", path });
    if (!next.some((group) => group.id === destination && group.tabs.some((tab) => tab.kind === "source" && tab.path === path))) return false;
    groupsRef.current = next;
    setGroups(next);
    if (pdfLayout && pdfLayout.sizes !== groupSizesRef.current) {
      groupSizesRef.current = pdfLayout.sizes;
      setGroupSizes(pdfLayout.sizes);
      if (pdfLayout.sizes.length === 2) setWorkSplit(pdfLayout.sizes[0]);
    }
    activeGroupRef.current = destination;
    setActiveGroup(destination);
    return true;
  }
  useEffect(() => {
    if (!w?.workspaceId || !sessionReady) return;
    let live = true;
    const workspaceId = w.workspaceId;
    const listener = onNative<{ workspaceId: string; requestId: string; path: string }>(
      "workspaceFileRequested",
      (intent) => {
        if (live && intent.workspaceId === workspaceId)
          void openRequestedFile(workspaceId, intent);
      },
    );
    void listener.then(async () => {
      try {
        const current = await api.currentWorkspace();
        if (live && current?.workspaceId === workspaceId && current.requestedFile)
          await openRequestedFile(workspaceId, current.requestedFile);
      } catch (error) {
        if (live) report(displayAppError(error, settingsRef.current.language));
      }
    });
    return () => { live = false; void listener.then((stop) => stop()); };
  }, [w?.workspaceId, sessionReady]);
  function askTransitionChoice(): Promise<"save" | "preserve" | null> {
    return new Promise((resolve) => {
      transitionResolver.current = resolve;
      setTransitionGuard(true);
    });
  }
  function answerTransitionChoice(choice: "save" | "preserve" | null) {
    setTransitionGuard(false);
    transitionResolver.current?.(choice);
    transitionResolver.current = null;
  }
  async function flushForTransition(replacesCurrent: boolean): Promise<boolean> {
    if (replacesCurrent && modelRef.current.workspace) {
      modelRef.current.configureAutoPreview([], false);
      const dirty = Object.values(modelRef.current.documents).some((doc) => doc.dirty);
      const choice = dirty ? await askTransitionChoice() : "preserve";
      if (!choice) return false;
      setTransitionBusy(true);
      if (!(await modelRef.current.flushForClose(choice))) {
        report(t(settingsRef.current.language, "operationFailed"));
        return false;
      }
    }
    setTransitionBusy(true);
    await flushVisibleSettingsRef.current();
    return true;
  }
  async function openWorkspace(kind: "folder" | "file" | "recent" = "folder", mode: "current" | "new" = "current", path?: string) {
    if (transitionInFlight.current) return;
    transitionInFlight.current = true;
    let prepared: PreparedWorkspaceOpen | null = null;
    try {
      prepared = await api.prepareWorkspaceOpen(kind, mode, path);
      if (!prepared) return;
      if (!(await flushForTransition(prepared.replacesCurrent && !prepared.focusedElsewhere))) return;
      const opened = await api.completeWorkspaceOpen(prepared.token);
      prepared = null;
      if (!opened.focusedElsewhere) {
        if (modelRef.current.workspace?.workspaceId !== opened.workspaceId)
          await enterWorkspace(opened);
        else if (opened.requestedFile)
          await openRequestedFile(opened.workspaceId, opened.requestedFile);
      }
      if (opened.sessionWarning)
        report(displayAppError(opened.sessionWarning, settingsRef.current.language));
      await refreshRecentProjects();
    } catch (error) {
      report(displayAppError(error, settingsRef.current.language));
    } finally {
      if (prepared) {
        try { await api.cancelWorkspaceOpen(prepared.token); }
        catch (error) { report(displayAppError(error, settingsRef.current.language)); }
      }
      transitionInFlight.current = false;
      setTransitionBusy(false);
    }
  }
  async function closeProject() {
    const current = modelRef.current.workspace;
    if (!current || transitionInFlight.current) return;
    transitionInFlight.current = true;
    try {
      if (!(await flushForTransition(true))) return;
      const closed = await api.closeWorkspace(current.workspaceId);
      if (!closed.closed) throw new Error("Project could not be closed");
      startupSequence.current += 1;
      outlineNavigation.current?.cancel();
      setNavigation(null);
      setPdfJump(null);
      await modelRef.current.loadWorkspace(null);
      setSessionReady(false);
      sessionReadyRef.current = false;
      setGroups(initialGroups);
      setActiveGroup("source");
      setAssetPreviews({});
      setAssetErrors({});
      setModal(null);
    } catch (error) {
      report(displayAppError(error, settingsRef.current.language));
    } finally {
      transitionInFlight.current = false;
      setTransitionBusy(false);
    }
  }
  async function createProject() {
    if (projectCreationPending.current || transitionInFlight.current) return;
    projectCreationPending.current = true;
    transitionInFlight.current = true;
    setProjectCreating(true);
    try {
      setModal(null);
      if (!(await flushForTransition(!!modelRef.current.workspace))) return;
      const result = await api.createWorkspace(
        parentPath,
        projectName,
        template,
        modelRef.current.workspace?.workspaceId ?? null,
      );
      if (!result.focusedElsewhere) await enterWorkspace(result);
      if (result.sessionWarning) report(displayAppError(result.sessionWarning, settingsRef.current.language));
      await refreshRecentProjects();
    } finally {
      projectCreationPending.current = false;
      transitionInFlight.current = false;
      setProjectCreating(false);
      setTransitionBusy(false);
    }
  }
  async function chooseParent() {
    try {
      const result = await api.pickParentDirectory();
      if (result) setParentPath(result.path);
    } catch (error) {
      report(displayAppError(error, language));
    }
  }
  async function createEntry() {
    if (!w || !entryName.trim()) return;
    try {
      await api.createEntry(w.workspaceId, entryName.trim(), "file");
      await model.refreshTree();
      setModal(null);
      setEntryName("");
      await openSource(entryName.trim());
    } catch (error) {
      report(displayAppError(error, language));
    }
  }
  function showExplorerDirectory(directory: string) {
    if (directory) modelRef.current.setExpanded((old) =>
      old[directory] ? old : { ...old, [directory]: true });
  }

  function toggleExplorerDirectory(entry: TreeEntry) {
    setExplorerSelection(entry.path);
    const expanded = modelRef.current.expanded[entry.path];
    modelRef.current.setExpanded((old) => ({ ...old, [entry.path]: !expanded }));
    if (expanded) modelRef.current.cancelTreeLoad(entry.path);
    else void modelRef.current.ensureTree(entry.path);
  }

  function openExplorerMenu(entry: TreeEntry | null, anchor: ExplorerContextAnchor) {
    if (!w || busyActions || modal || model.review) return;
    if (entry) setExplorerSelection(entry.path);
    setExplorerName(null);
    setExplorerContext({ entry, anchor });
  }

  function editExplorerName(
    action: ExplorerNameRequest["action"],
    parent: string,
    anchor: ExplorerContextAnchor,
    entry?: TreeEntry,
  ) {
    if (!w || busyActions) return;
    setExplorerContext(null);
    setExplorerName({ workspaceId: w.workspaceId, action, parent, anchor, entry });
  }

  async function moveExplorerEntry(
    workspaceId: string, entry: TreeEntry, to: string, onApplied?: () => void,
  ) {
    const from = entry.path;
    if (from === to) return;
    const epoch = modelRef.current.getWorkspaceEpoch();
    const current = () => modelRef.current.getWorkspace()?.workspaceId === workspaceId &&
      modelRef.current.getWorkspaceEpoch() === epoch;
    if (!current()) return;
    if (!modelRef.current.canMutatePath(from))
      throw new Error(t(language, "saveBeforeMove"));
    const preview = await api.previewMove(workspaceId, from, to);
    if (!current()) return;
    const changes = preview.changes;
    const apply = async () => {
      if (!current()) return;
      if (!modelRef.current.canMutatePath(from) ||
        changes.some((change) => !modelRef.current.canMutatePath(change.path))) {
        throw new Error(t(language, "saveBeforeMove"));
      }
      await api.moveEntry(workspaceId, from, to, changes);
      if (!current()) return;
      const remap = (path: string) => containsEntry(from, path) ? to + path.slice(from.length) : path;
      void updateExplorerPins(workspaceId, (pins) => pins.map(remap)).catch((error) => {
        if (current()) report(displayAppError(error, settingsRef.current.language));
      });
      if (onApplied) onApplied();
      else setExplorerClipboard((old) => {
        if (!old || old.workspaceId !== workspaceId || !containsEntry(from, old.entry.path)) return old;
        const path = remap(old.entry.path);
        return { ...old, entry: { ...old.entry, path, name: path.slice(path.lastIndexOf("/") + 1) } };
      });
      await modelRef.current.remapOpenPaths(from, to);
      if (!current()) return;
      setGroups((old) => old.map((group) => {
        const tabs = group.tabs.map((tab) =>
          (tab.kind === "source" || tab.kind === "asset") && tab.path
            ? { ...tab, path: remap(tab.path) } : tab);
        const activeIndex = group.tabs.findIndex((tab) => tabKey(tab) === group.active);
        return { ...group, tabs, active: activeIndex >= 0 ? tabKey(tabs[activeIndex]) : group.active };
      }));
      modelRef.current.setExpanded((old) => Object.fromEntries(
        Object.entries(old).map(([path, expanded]) => [remap(path), expanded]),
      ));
      showExplorerDirectory(parentDirectory(to));
      setExplorerSelection(to);
      await Promise.all([modelRef.current.refreshTree(), modelRef.current.refreshConfig()]);
    };
    if (changes.length || preview.warnings.length) {
      modelRef.current.setReview({
        title: t(language, "reviewTitle"),
        changes,
        warnings: preview.warnings,
        apply: async () => {
          await apply();
          if (current()) modelRef.current.setReview(null);
        },
      });
    } else {
      await apply();
    }
  }

  async function dropExplorerEntry(entry: TreeEntry, directory: string) {
    if (!w || busyActions || modal || modelRef.current.review || explorerMutation.current ||
      modelRef.current.getWorkspaceEpoch() !== workspaceEpoch ||
      modelRef.current.getWorkspace()?.workspaceId !== w.workspaceId ||
      parentDirectory(entry.path) === directory ||
      (entry.kind === "directory" && containsEntry(entry.path, directory))) return;

    setExplorerContext(null);
    explorerMutation.current = true;
    try {
      await moveExplorerEntry(w.workspaceId, entry, entryPath(directory, entry.name));
    } catch (error) {
      if (modelRef.current.getWorkspaceEpoch() === workspaceEpoch) report(explorerError(error));
    } finally {
      explorerMutation.current = false;
    }
  }

  function explorerError(error: unknown) {
    const code = asAppError(error).code;
    if (code === "ALREADY_EXISTS") return t(language, "explorerNameExists");
    if (code === "INVALID_COPY_TARGET" || code === "INVALID_MOVE_TARGET") return t(language, "explorerInsideSelf");
    if (code === "UNSUPPORTED_ENTRY") return t(language, "explorerUnsupportedEntry");
    if (error instanceof Error && error.message === t(language, "saveBeforeMove"))
      return error.message;
    return displayAppError(error, language);
  }

  async function submitExplorerName(request: ExplorerNameRequest, name: string) {
    if (explorerMutation.current) return t(language, "explorerOperationBusy");
    if (modelRef.current.workspace?.workspaceId !== request.workspaceId) return;
    const path = entryPath(request.parent, name);
    explorerMutation.current = true;
    try {
      if (request.entry) await moveExplorerEntry(request.workspaceId, request.entry, path);
      else {
        const file = request.action === "newFile";
        await api.createEntry(request.workspaceId, path, file ? "file" : "directory");
        if (modelRef.current.workspace?.workspaceId !== request.workspaceId) return;
        showExplorerDirectory(request.parent);
        setExplorerSelection(path);
        await modelRef.current.refreshTree(request.parent);
        if (file && modelRef.current.workspace?.workspaceId === request.workspaceId) await openSource(path);
      }
    } catch (error) {
      return explorerError(error);
    } finally {
      explorerMutation.current = false;
    }
  }

  const canPasteExplorerEntry = (directory: string) => !!w && !!explorerClipboard &&
    explorerClipboard.workspaceId === w.workspaceId &&
    !(explorerClipboard.entry.kind === "directory" && directory &&
      containsEntry(explorerClipboard.entry.path, directory)) &&
    !(explorerClipboard.kind === "cut" && parentDirectory(explorerClipboard.entry.path) === directory);

  async function copyExplorerEntry(workspaceId: string, entry: TreeEntry, directory: string, duplicate: boolean) {
    for (let attempt = duplicate ? 1 : 0; attempt <= 100; attempt++) {
      if (modelRef.current.workspace?.workspaceId !== workspaceId) return;
      const name = attempt ? copiedEntryName(entry, t(language, "explorerCopySuffix"), attempt) : entry.name;
      const path = entryPath(directory, name);
      try {
        await api.copyEntry(workspaceId, entry.path, path);
        if (modelRef.current.workspace?.workspaceId !== workspaceId) return;
        showExplorerDirectory(directory);
        setExplorerSelection(path);
        await modelRef.current.refreshTree(directory);
        return;
      } catch (error) {
        if (asAppError(error).code !== "ALREADY_EXISTS" || attempt === 100) throw error;
      }
    }
  }

  async function explorerAction(command: ExplorerCommand, entry: TreeEntry | null, anchor: ExplorerContextAnchor) {
    if (!w || busyActions || explorerMutation.current) return;
    const workspaceId = w.workspaceId;
    const directory = entry?.kind === "directory" ? entry.path
      : command === "paste" && entry ? parentDirectory(entry.path) : "";
    try {
      switch (command) {
        case "open":
          if (entry) await openSource(entry.path);
          break;
        case "toggle":
          if (entry) toggleExplorerDirectory(entry);
          break;
        case "togglePin":
          if (entry?.kind === "file") {
            const pinned = explorerPins.has(entry.path);
            await updateExplorerPins(workspaceId, (pins) => pinned
              ? pins.filter((path) => path !== entry.path) : [...pins, entry.path]);
          }
          break;
        case "newFile":
        case "newFolder":
          editExplorerName(command, directory, anchor);
          break;
        case "rename":
          if (entry) editExplorerName("rename", parentDirectory(entry.path), anchor, entry);
          break;
        case "cut":
        case "copy":
          if (entry) setExplorerClipboard({ workspaceId, entry, kind: command });
          break;
        case "paste":
          if (!explorerClipboard || !canPasteExplorerEntry(directory)) break;
          explorerMutation.current = true;
          if (explorerClipboard.kind === "cut") {
            const clipboard = explorerClipboard;
            await moveExplorerEntry(workspaceId, clipboard.entry, entryPath(directory, clipboard.entry.name),
              () => setExplorerClipboard((old) => old === clipboard ? null : old));
          } else await copyExplorerEntry(workspaceId, explorerClipboard.entry, directory, false);
          break;
        case "duplicate":
          if (entry) {
            explorerMutation.current = true;
            await copyExplorerEntry(workspaceId, entry, parentDirectory(entry.path), true);
          }
          break;
        case "reveal":
          await api.revealEntry(workspaceId, entry?.path ?? "");
          break;
        case "copyPath":
        case "copyRelativePath":
          await writeClipboardText(command === "copyPath" ? displayEntryPath(w.rootPath, entry?.path ?? "") : entry?.path ?? "");
          report(t(language, "problemCopied"));
          break;
        case "setMain":
          if (entry) await modelRef.current.updateConfig((config) => ({ ...config, mainDocument: entry.path }));
          break;
        case "delete":
          if (entry) {
            setSelectedEntry(entry);
            setModal("delete");
          }
          break;
      }
    } catch (error) {
      report(explorerError(error));
    } finally {
      if (command === "paste" || command === "duplicate") explorerMutation.current = false;
    }
  }

  function explorerKey(entry: TreeEntry | null, event: React.KeyboardEvent<HTMLDivElement>) {
    const primary = event.ctrlKey || event.metaKey;
    if (event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    const command = !primary && key === "f2" && entry ? "rename"
      : !primary && key === "delete" && entry ? "delete"
      : primary && key === "x" && entry ? "cut"
      : primary && key === "c" && entry ? "copy"
      : primary && key === "v" ? "paste" : undefined;
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.target instanceof HTMLElement ? event.target : event.currentTarget;
    const rect = target.getBoundingClientRect();
    void explorerAction(command, entry, { x: rect.left, y: rect.bottom, target });
  }

  async function deleteEntry() {
    if (!w || !selectedEntry || explorerMutation.current) return;
    const path = selectedEntry.path;
    const current = () => modelRef.current.getWorkspace()?.workspaceId === w.workspaceId &&
      modelRef.current.getWorkspaceEpoch() === workspaceEpoch;
    if (!model.canMutatePath(path)) {
      report(t(language, "saveBeforeDelete"));
      return;
    }
    explorerMutation.current = true;
    try {
      await api.deleteEntry(
        w.workspaceId,
        path,
        model.documents[path]?.revision,
      );
      if (!current()) return;
      void updateExplorerPins(w.workspaceId, (pins) => pins.filter((pin) => !containsEntry(path, pin))).catch((error) => {
        if (current()) report(displayAppError(error, settingsRef.current.language));
      });
      await model.removeOpenPaths(path);
      if (!current()) return;
      setGroups((old) =>
        old.map((group) => {
          const tabs = group.tabs.filter(
            (tab) =>
              (tab.kind !== "source" && tab.kind !== "asset") ||
              !tab.path ||
              !containsEntry(path, tab.path),
          );
          return {
            ...group,
            tabs,
            active:
              group.active && tabs.some((tab) => tabKey(tab) === group.active)
                ? group.active
                : tabs.length
                  ? tabKey(tabs[0])
                  : null,
          };
        }),
      );
      await model.refreshTree(parentDirectory(path));
      if (!current()) return;
      setExplorerSelection((old) => old && containsEntry(path, old) ? null : old);
      setExplorerClipboard((old) => old && containsEntry(path, old.entry.path) ? null : old);
      setModal(null);
    } catch (error) {
      report(displayAppError(error, language));
    } finally {
      explorerMutation.current = false;
    }
  }
  async function replaceAll() {
    if (
      !w ||
      !search ||
      !results.length ||
      searchTruncated ||
      searchScopeLimited ||
      searchRunning
    ) {
      if (searchTruncated || searchScopeLimited)
        report(
          t(
            language,
            searchTruncated ? "searchTruncated" : "searchScopeLimited",
          ),
        );
      return;
    }
    try {
      const paths = [...new Set(results.map((item) => item.path))];
      const changes: ReviewedChange[] = [];
      for (const path of paths) {
        const data = await api.readDocument(w.workspaceId, path);
        const after = replaceSearchMatches(
          data.content,
          search,
          replace,
          caseSensitive,
        );
        if (after !== data.content)
          changes.push({
            path,
            before: data.content,
            after,
            expectedRevision: data.revision,
          });
      }
      model.setReview({
        title: t(language, "reviewTitle"),
        changes,
        apply: () => model.applyReview(changes),
      });
    } catch (error) {
      report(displayAppError(error, language));
    }
  }
  function revealBuiltPdf(sourceGroup: string) {
    const next = revealPdfBesideSource(
      groupsRef.current,
      groupSizesRef.current,
      sourceGroup,
      `group-${crypto.randomUUID()}`,
    );
    if (!next) return false;
    groupsRef.current = next.groups;
    groupSizesRef.current = next.sizes;
    setGroups(next.groups);
    setGroupSizes(next.sizes);
    if (next.sizes.length === 2) setWorkSplit(next.sizes[0]);
    setRightTab("pdf");
    return true;
  }
  async function forward(path: string, line: number, column: number) {
    if (!w) return;
    const request = outlineNavigation.current?.cancel();
    setPdfJump(null);
    const workspaceId = w.workspaceId;
    const artifactId = modelRef.current.artifacts.pdf?.artifactId;
    const current = () => request !== undefined && outlineNavigation.current?.isCurrent(request) === true &&
      modelRef.current.workspace?.workspaceId === workspaceId && modelRef.current.artifacts.pdf?.artifactId === artifactId;
    try {
      const point = await api.synctexForward(workspaceId, path, line, column, artifactId);
      if (!current()) return;
      if (point) {
        const sourceGroup = sourceGroupForPath(groupsRef.current, path, activeGroupRef.current);
        if (sourceGroup && revealBuiltPdf(sourceGroup))
          setPdfJump({ ...point, workspaceId, artifactId, isCurrent: current });
      } else report(t(language, "syncUnavailable"));
    } catch (error) {
      if (current() && asAppError(error).code !== "ARTIFACT_STALE") report(displayAppError(error, language, "syncUnavailable"));
    }
  }
  function beginInverse() {
    const request = outlineNavigation.current?.cancel();
    const epoch = modelRef.current.getWorkspaceEpoch();
    return () => request !== undefined && outlineNavigation.current?.isCurrent(request) === true &&
      modelRef.current.getWorkspaceEpoch() === epoch;
  }
  async function inverse(path: string, line: number, column: number, groupId: string, isCurrent: () => boolean) {
    await navigateSource(path, line, column, { pdfGroupId: groupId, isCurrent });
  }
  async function definition(path: string, line: number, column: number, range?: LspRange) {
    await navigateSource(path, line, column, { range });
  }
  async function navigateSource(path: string, line: number, column: number, options?: {
    range?: LspRange; pdfGroupId?: string; isCurrent?: () => boolean;
  }) {
    const request = outlineNavigation.current?.cancel();
    if (request === undefined) return;
    const epoch = modelRef.current.getWorkspaceEpoch();
    const current = () => outlineNavigation.current?.isCurrent(request) === true &&
      modelRef.current.getWorkspaceEpoch() === epoch && (options?.isCurrent?.() ?? true);
    if (current() && await openSource(path, current, options?.pdfGroupId) && current()) {
      setPdfJump(null);
      setNavigation({ path, line, column, range: options?.range, id: request, groupId: activeGroupRef.current });
    }
  }
  if (!outlineNavigation.current) {
    outlineNavigation.current = new OutlineNavigation({
      scope: () => {
        const workspace = modelRef.current.getWorkspace();
        return workspace ? { workspaceId: workspace.workspaceId, session: startupSequence.current, mainPath: effectiveMainDocument(workspace), artifactId: modelRef.current.artifacts.pdf?.artifactId } : null;
      },
      openSource: async (path, isCurrent) => (await openSource(path, isCurrent)) ? activeGroupRef.current : null,
      showSource: (location, groupId, id) => {
        setPdfJump(null);
        setNavigation({ path: location.path, line: location.line, column: location.column, groupId, id });
      },
      sourceIsActive: (path, groupId) => activeGroupRef.current === groupId && groupsRef.current.some((group) => group.id === groupId && group.active === tabKey({ kind: "source", path })),
      forward: async (scope, location) => {
        const response = await api.synctexForwardCandidates(scope.workspaceId, location.path, location.line, location.column, scope.artifactId!);
        return Array.isArray(response?.candidates) ? response.candidates.filter((point) => Number.isSafeInteger(point.page) && point.page > 0 && Number.isFinite(point.x) && Number.isFinite(point.y)).slice(0, 64) : [];
      },
      showPdf: (points, scope, sourceGroup, location, isCurrent) => {
        if (!revealBuiltPdf(sourceGroup)) return;
        setPdfJump({ ...points[0], candidates: points, title: location.title, workspaceId: scope.workspaceId, artifactId: scope.artifactId, isCurrent });
      },
      unavailable: (error) => {
        if (error && asAppError(error).code === "ARTIFACT_STALE") return;
        report(error ? displayAppError(error, settingsRef.current.language, "syncUnavailable") : t(settingsRef.current.language, "syncUnavailable"));
      },
      sourceError: (error) => report(displayAppError(error, settingsRef.current.language)),
    });
  }
  async function openAsset(path: string): Promise<boolean> {
    if (!modelRef.current.workspace) return false;
    const destination = groupsRef.current.some(
      (group) => group.id === activeGroupRef.current,
    )
      ? activeGroupRef.current
      : groupsRef.current[0]?.id;
    if (!destination) return false;
    const next = addTab(groupsRef.current, destination, { kind: "asset", path });
    if (!next.some((group) => group.id === destination && group.tabs.some((tab) => tab.kind === "asset" && tab.path === path))) return false;
    groupsRef.current = next;
    setGroups(next);
    setActiveGroup(destination);
    return true;
  }
  useEffect(() => {
    if (!w) return;
    const workspaceId = w.workspaceId;
    for (const group of groups)
      for (const tab of group.tabs) {
        if (tab.kind !== "asset" || !tab.path) continue;
        const path = tab.path;
        const requestKey = `${workspaceId}:${path}`;
        if (
          assetPreviews[path] ||
          assetErrors[path] ||
          assetRequests.current.has(requestKey)
        )
          continue;
        assetRequests.current.add(requestKey);
        void api
          .readWorkspaceAsset(workspaceId, path)
          .then((asset) => {
            if (modelRef.current.workspace?.workspaceId !== workspaceId) return;
            setAssetPreviews((old) => ({
              ...old,
              [path]: {
                mimeType: asset.mimeType,
                artifact: {
                  artifactId: `${path}:${asset.revision}`,
                  target: "pdf",
                  mimeType: asset.mimeType,
                  dataBase64: asset.dataBase64,
                  byteLength: asset.byteLength,
                  stale: false,
                  buildId: "",
                  workspaceRevision:
                    modelRef.current.workspace!.workspaceRevision,
                },
              },
            }));
          })
          .catch((error) => {
            if (modelRef.current.workspace?.workspaceId === workspaceId)
              setAssetErrors((old) => ({
                ...old,
                [path]: displayAppError(error, settingsRef.current.language),
              }));
          })
          .finally(() => assetRequests.current.delete(requestKey));
      }
  }, [w?.workspaceId, groups, assetPreviews, assetErrors]);
  async function activateTheme(candidate: Theme) {
    try {
      const valid = validateTheme(candidate, [
        graphite.id,
        ...(theme.id === graphite.id ? [] : [theme.id]),
      ]);
      setTheme(valid);
      await setPreference({ ...settings, selectedTheme: valid.id });
    } catch (error) {
      report(displayAppError(error, language, "themeInvalid"));
    }
  }
  async function format() {
    if (!w || !model.active || !activeDocument) return;
    const workspaceId = w.workspaceId,
      path = model.active,
      version = activeDocument.editVersion,
      content = activeDocument.content;
    try {
      const result = await api.formatDocument(workspaceId, path, content);
      const current = modelRef.current;
      if (
        current.workspace?.workspaceId !== workspaceId ||
        current.documents[path]?.editVersion !== version ||
        current.documents[path]?.content !== content
      )
        return;
      current.changeDocument(path, result.content);
    } catch (error) {
      report(displayAppError(error, language, "formatFailed"));
    }
  }
  function openZotero() {
    const current = modelRef.current;
    const workspace = current.workspace;
    if (!workspace) return;
    const groupId = activeGroupRef.current;
    const group = groupsRef.current.find((item) => item.id === groupId);
    const active = group?.tabs.find((tab) => tabKey(tab) === group.active);
    const path = active?.kind === "source" && active.path && /\.(?:tex|ltx)$/i.test(active.path)
      ? active.path : null;
    const document = path ? current.getOpenDocument(path) : undefined;
    const last = editorPositions.current.get(groupId);
    const position = last?.workspaceId === workspace.workspaceId && last.path === path ? last : undefined;
    const session: ZoteroSession = {
      workspaceId: workspace.workspaceId,
      source: path && document && position ? {
        path, groupId, line: position.line, column: position.column,
        content: document.content, editVersion: document.editVersion,
      } : undefined,
    };
    zoteroSessionRef.current = session;
    setZoteroSession(session);
    setModal("zotero");
  }

  function closeZotero() {
    zoteroSessionRef.current = null;
    setZoteroSession(null);
    setModal((old) => old === "zotero" ? null : old);
  }

  function requireZoteroWorkspace(session: ZoteroSession) {
    const current = modelRef.current;
    if (zoteroSessionRef.current !== session || current.workspace?.workspaceId !== session.workspaceId)
      throw zoteroInputError("ZOTERO_SOURCE_CHANGED");
    return current;
  }

  function requireZoteroSource(session: ZoteroSession) {
    const current = requireZoteroWorkspace(session);
    const source = session.source;
    const document = source ? current.getOpenDocument(source.path) : undefined;
    if (!source || !document || document.conflict || document.editVersion !== source.editVersion ||
        document.content !== source.content)
      throw zoteroInputError("ZOTERO_SOURCE_CHANGED");
    return { current, source, document };
  }

  async function saveZoteroSource(session: ZoteroSession) {
    const { current, source } = requireZoteroSource(session);
    await current.saveDocument(source.path, { preserveText: true });
    if (requireZoteroSource(session).document.dirty) throw zoteroInputError("ZOTERO_SOURCE_UNSAVED");
  }

  async function previewZoteroImport(session: ZoteroSession, request: ZoteroDialogRequest) {
    const current = requireZoteroWorkspace(session);
    if (!current.canMutatePath(request.bibliographyPath)) throw zoteroInputError("ZOTERO_BIB_UNSAVED");
    let citation;
    if (request.includeCitation) {
      const { source, document } = requireZoteroSource(session);
      if (document.dirty) throw zoteroInputError("ZOTERO_SOURCE_UNSAVED");
      citation = {
        path: source.path, revision: document.revision, line: source.line,
        column: source.column, command: request.command,
      };
    }
    try {
      const result = await api.zoteroPreviewImport({
        workspaceId: session.workspaceId, itemKey: request.itemKey,
        bibliographyPath: request.bibliographyPath, createBibliography: request.createBibliography,
        citation, onCollision: request.onCollision, newKey: request.newKey,
      });
      requireZoteroWorkspace(session);
      if (citation && requireZoteroSource(session).document.revision !== citation.revision)
        throw zoteroInputError("ZOTERO_SOURCE_CHANGED");
      return result;
    } catch (error) {
      const { code } = asAppError(error);
      if (code === "ALREADY_EXISTS") throw zoteroInputError("ZOTERO_BIB_EXISTS");
      if (code === "FILE_NOT_FOUND") throw zoteroInputError("ZOTERO_BIB_MISSING");
      if (code === "EXTERNAL_CHANGE") throw zoteroInputError("ZOTERO_SOURCE_CHANGED");
      throw error;
    }
  }

  async function applyZoteroImport(session: ZoteroSession, preview: ZoteroPreviewResult) {
    const current = requireZoteroWorkspace(session);
    const source = session.source;
    const citation = source ? preview.changes.find((change) => change.path === source.path) : undefined;
    if (citation) {
      const { document } = requireZoteroSource(session);
      if (document.dirty || document.revision !== citation.expectedRevision)
        throw zoteroInputError("ZOTERO_SOURCE_CHANGED");
    }
    if (preview.changes.some((change) => !current.canMutatePath(change.path)))
      throw zoteroInputError("ZOTERO_BIB_UNSAVED");
    try {
      if (preview.changes.length) await current.applyReview(preview.changes);
    } catch (error) {
      if (["EXTERNAL_CHANGE", "FILE_NOT_FOUND"].includes(asAppError(error).code))
        throw zoteroInputError("ZOTERO_PREVIEW_STALE");
      throw error;
    }
    if (source && citation && zoteroSessionRef.current === session &&
        modelRef.current.workspace?.workspaceId === session.workspaceId) {
      closeZotero();
      const { path, groupId, line, column } = source;
      setNavigation({ path, groupId, line, column: column + (preview.citationText?.length ?? 0), id: Date.now() });
      report(t(language, "zoteroCitationComplete"));
    }
  }

  async function assistantPreview() {
    if (!w || !mainDocument) return;
    try {
      const result = await api.assistantPreview(
        w.workspaceId,
        assistantKind,
        mainDocument,
        assistantKey,
        assistantName,
        assistantDescription,
      );
      model.setReview({
        title: t(language, "reviewTitle"),
        changes: result.changes,
        warnings: result.notes,
        apply: () => model.applyReview(result.changes),
      });
      setModal(null);
    } catch (error) {
      report(displayAppError(error, language));
    }
  }
  async function openTerminal() {
    if (!w) return;
    try {
      await terminalListenerReady.current;
      openingTerminal.current = true;
      const result = await api.openTerminal(w.workspaceId, 100, 24);
      terminalIdRef.current = result.terminalId;
      setTerminalOutput(
        pendingTerminalOutput.current[result.terminalId] ?? emptyTerminalOutput,
      );
      delete pendingTerminalOutput.current[result.terminalId];
      setTerminalId(result.terminalId);
      setBottom("terminal");
      setBottomOpen(true);
    } catch (error) {
      report(displayAppError(error, language));
    } finally {
      openingTerminal.current = false;
      pendingTerminalOutput.current = {};
    }
  }
  async function checkUpdate() {
    if (updateInFlight.current) return;
    setUpdateStatus("checking");
    try {
      const result = await api.checkUpdate();
      if (updateInFlight.current) return;
      setUpdateInfo(result);
      setUpdateStatus("ready");
    } catch (error) {
      if (updateInFlight.current) return;
      setUpdateStatus(
        asAppError(error).code === "UPDATE_NOT_CONFIGURED"
          ? "unconfigured"
          : "offline",
      );
    }
  }
  async function installUpdate(version: string) {
    if (transitionInFlight.current || updateInFlight.current) return;
    updateInFlight.current = true;
    modelRef.current.configureAutoPreview([], false);
    try {
      setUpdateProgress({ downloadedBytes: 0 });
      setUpdateStatus("installing");
      const result = await installWithFinalFlush(version, {
        prepare: api.installUpdate,
        flush: async () => {
          if (!(await modelRef.current.flushForClose("save"))) return false;
          await flushVisibleSettingsRef.current().catch((error) =>
            report(displayAppError(error, language)),
          );
          return true;
        },
        complete: api.completeUpdateInstall,
      });
      if (result.blockedByUnsaved) report(t(language, "saveBeforeUpdate"));
      setUpdateStatus(result.installed ? "installed" : "ready");
    } catch (error) {
      setUpdateStatus("ready");
      report(displayAppError(error, language));
    } finally {
      updateInFlight.current = false;
    }
  }
  function updateWorkspaceLayout(nextGroups: EditorGroup[], nextActive: string, nextSizes: number[]) {
    if (nextActive !== activeGroupRef.current || nextGroups.some((group) =>
      groupsRef.current.find((old) => old.id === group.id)?.active !== group.active)) {
      outlineNavigation.current?.cancel();
      setPdfJump(null);
      setNavigation((current) => current && nextGroups.some((group) =>
        (!current.groupId || group.id === current.groupId) &&
        group.active === tabKey({ kind: "source", path: current.path }),
      ) ? current : null);
    }
    groupsRef.current = nextGroups;
    activeGroupRef.current = nextActive;
    groupSizesRef.current = nextSizes;
    setGroups(nextGroups);
    setActiveGroup(nextActive);
    setGroupSizes(nextSizes);
    if (nextSizes.length === 2) setWorkSplit(nextSizes[0]);
  }

  function selectPreviewTarget(target: BuildTarget) {
    setRightTab(target);
  }

  function documentPathsForTabClose(groupId: string, keys: ReadonlySet<string>) {
    const all = groupsRef.current;
    const tabs = all.find((group) => group.id === groupId)?.tabs.filter((tab) => keys.has(tabKey(tab)));
    if (!tabs || tabs.length !== keys.size) return null;
    const shared = new Set(all.filter((group) => group.id !== groupId).flatMap((group) => group.tabs.map(tabKey)));
    return tabs.flatMap((tab) => tab.kind === "source" && tab.path && !shared.has(tabKey(tab)) ? [tab.path] : []).sort();
  }

  function cancelTabClose() {
    pendingTabCloseRef.current = null;
    setPendingTabClose(null);
  }

  async function finishTabClose(request: TabCloseRequest, decision: "save" | "discard" | "clean") {
    if (closingTabs.current) return;
    const authorized = () => {
      if (modelRef.current.workspace?.workspaceId !== request.workspaceId) return false;
      if (decision !== "clean" && pendingTabCloseRef.current !== request) return false;
      const paths = documentPathsForTabClose(request.groupId, request.keys);
      return !!paths && paths.length === request.paths.length && paths.every((path, i) => path === request.paths[i]);
    };
    if (!authorized()) {
      cancelTabClose();
      return;
    }
    closingTabs.current = true;
    setTabCloseBusy(true);
    try {
      const approved = new Map(request.dirty.map(({ path, editVersion }) => [path, editVersion]));
      if (decision === "save") {
        if (request.paths.some((path) => {
          const document = modelRef.current.getOpenDocument(path);
          return document?.dirty && document.editVersion !== approved.get(path);
        })) {
          report(t(language, "tabCloseChanged"));
          return;
        }
        await Promise.all(request.dirty.map(({ path }) => modelRef.current.saveDocument(path)));
        if (!authorized()) return;
        if (request.paths.some((path) => modelRef.current.getOpenDocument(path)?.dirty)) {
          report(t(language, "tabCloseSaveFailed"));
          return;
        }
      }
      const stillClosing = () => authorized() && request.paths.every((path) => {
        const document = modelRef.current.getOpenDocument(path);
        return !document?.dirty || decision === "discard" && document.editVersion === approved.get(path);
      });
      if (!(await modelRef.current.closeDocuments(request.paths, decision === "discard", stillClosing))) {
        if (authorized()) report(t(language, "tabCloseChanged"));
        return;
      }
      if (!authorized()) return;
      const next = groupsRef.current.map((group) =>
        group.id === request.groupId ? removeGroupTabs(group, request.keys) : group);
      const focused = activeGroupRef.current;
      updateWorkspaceLayout(next, focused, groupSizesRef.current);
      if (focused === request.groupId) {
        const group = next.find((entry) => entry.id === focused);
        const tab = group?.tabs.find((entry) => tabKey(entry) === group.active);
        if (tab?.kind === "source" && tab.path) modelRef.current.setActive(tab.path);
        else if (tab?.kind === "pdf" || tab?.kind === "html") selectPreviewTarget(tab.kind);
      }
    } catch (error) {
      if (authorized()) report(displayAppError(error, language));
    } finally {
      closingTabs.current = false;
      setTabCloseBusy(false);
      if (pendingTabCloseRef.current === request) cancelTabClose();
    }
  }

  function requestTabsClose(groupId: string, tabKeys: readonly string[]) {
    const workspace = modelRef.current.workspace;
    if (!workspace || !tabKeys.length || pendingTabCloseRef.current || closingTabs.current || transitionInFlight.current) return;
    const keys = new Set(tabKeys);
    const paths = documentPathsForTabClose(groupId, keys);
    if (!paths) return;
    const dirty = paths.flatMap((path) => {
      const document = modelRef.current.getOpenDocument(path);
      return document?.dirty ? [{ path, editVersion: document.editVersion }] : [];
    });
    const request = { workspaceId: workspace.workspaceId, groupId, keys, paths, dirty };
    if (!dirty.length) return finishTabClose(request, "clean");
    pendingTabCloseRef.current = request;
    setPendingTabClose(request);
  }

  function closeActiveFile() {
    const group = groupsRef.current.find((item) => item.id === activeGroupRef.current);
    if (group?.active) return requestTabsClose(group.id, [group.active]);
  }
  async function saveAll() {
    await Promise.all(Object.entries(modelRef.current.documents)
      .filter(([, document]) => document.dirty)
      .map(([path]) => modelRef.current.saveDocument(path)));
    if (Object.values(modelRef.current.documents).some((document) => document.dirty || document.conflict))
      report(t(settingsRef.current.language, "operationFailed"));
  }
  const busyActions = transitionInFlight.current || transitionBusy;
  const explorerDrag = useExplorerDrag({
    workspaceId: w ? `${w.workspaceId}:${workspaceEpoch}` : undefined,
    enabled: !!w && sidebar === "explorer" && !sidebarCollapsed && !busyActions && !modal && !model.review && !explorerName,
    onMove: (entry, directory) => void dropExplorerEntry(entry, directory),
  });
  const figureDrop: FigureDrop | undefined = w && sessionReady && !busyActions && !modal && !model.review
    ? {
        accepts: explorerDrag.acceptsFigure,
        async resolve(data, isEditorCurrent) {
          const current = () => isEditorCurrent() && !transitionInFlight.current &&
            modelRef.current.getWorkspaceEpoch() === workspaceEpoch &&
            modelRef.current.getWorkspace()?.workspaceId === w.workspaceId;
          if (!current()) return null;

          const entry = explorerDrag.takeFigure(data);
          let source: FigureImageSource;
          if (entry) {
            source = { kind: "project", path: entry.path };
          } else {
            const files = Array.from(data.files ?? []);
            if (!files.length) return null;
            if (files.length > 1) throw { code: "FIGURE_DROP_MULTIPLE" };
            const [file] = files;
            if (!isFigureImageName(file.name)) throw { code: "FIGURE_IMAGE_UNSUPPORTED" };
            if (file.size > maxFigureImageBytes) throw { code: "FILE_TOO_LARGE" };
            const buffer = await file.arrayBuffer();
            if (!current()) return null;
            if (!buffer.byteLength) throw { code: "FIGURE_IMAGE_UNSUPPORTED" };
            if (buffer.byteLength > maxFigureImageBytes) throw { code: "FILE_TOO_LARGE" };
            source = { kind: "dropped", name: file.name, dataBase64: figureImageBase64(buffer) };
          }

          const image = await api.prepareFigureImage(w.workspaceId, source);
          if (!current()) return null;
          if (fixtureEnabled && image.imported) void modelRef.current.refreshTree();
          return figureGraphicsPath(image.path, effectiveMainDocument(modelRef.current.getWorkspace()));
        },
        report(error) {
          const language = settingsRef.current.language;
          const code = error && typeof error === "object" && "code" in error ? error.code : "";
          switch (code) {
            case "FIGURE_DROP_MULTIPLE": report(t(language, "figureDropOneImage")); break;
            case "FIGURE_IMAGE_INVALID":
            case "FIGURE_IMAGE_UNSUPPORTED": report(t(language, "figureDropUnsupported")); break;
            case "FILE_TOO_LARGE": report(t(language, "figureDropTooLarge")); break;
            case "FIGURE_PATH_UNSUPPORTED":
            case "FIGURE_IMAGE_NAME_UNSUPPORTED": report(t(language, "figureDropPathUnsupported")); break;
            default: report(displayAppError(error, language));
          }
        },
      }
    : undefined;
  const availableUpdateVersion = updateInfo?.available ? updateInfo.version : undefined;
  const activeEditorGroup = groups.find((group) => group.id === activeGroup);
  const activeTab = activeEditorGroup?.tabs.find((tab) => tabKey(tab) === activeEditorGroup.active);
  function requestEditorSearch(kind: EditorSearchRequest["kind"]) {
    const workspaceId = modelRef.current.workspace?.workspaceId;
    const groupId = activeGroupRef.current;
    const group = groupsRef.current.find((entry) => entry.id === groupId);
    const tab = group?.tabs.find((entry) => tabKey(entry) === group.active);
    if (!workspaceId || tab?.kind !== "source" || !tab.path) return;
    setEditorSearchRequest({ path: tab.path, kind, groupId, workspaceId, id: ++editorSearchSequence.current });
  }

  function showGeneratedPreview(target: BuildTarget) {
    const current = groupsRef.current;
    const selected = activeGroupRef.current;
    const group = current.find((entry) => entry.id === selected && entry.tabs.some((tab) => tab.kind === target))
      ?? current.find((entry) => entry.tabs.some((tab) => tab.kind === target))
      ?? current.find((entry) => entry.id === selected)
      ?? current[0];
    if (!group) return;
    updateWorkspaceLayout(addTab(current, group.id, { kind: target }), group.id, groupSizesRef.current);
    selectPreviewTarget(target);
  }

  function showBottomPanel(panel: Bottom) {
    setBottom(panel);
    setBottomOpen(true);
  }

  function openMainDocumentPicker(target?: BuildTarget) {
    const model = modelRef.current;
    const workspace = model.getWorkspace();
    if (!workspace) return;
    setMainDocumentRequest({ workspaceId: workspace.workspaceId, epoch: model.getWorkspaceEpoch(), target });
    setModal("mainDocument");
  }

  function closeMainDocumentPicker() {
    setMainDocumentRequest(null);
    setModal((current) => current === "mainDocument" ? null : current);
  }

  async function setMainDocument(workspaceId: string, path: string | null) {
    const model = modelRef.current;
    const workspace = model.getWorkspace();
    if (workspace?.workspaceId !== workspaceId) return null;
    if (workspace.projectConfig.mainDocument === path) return workspace;
    return model.saveProjectConfig((config) => ({ ...config, mainDocument: path }));
  }

  async function chooseMainDocument(request: MainDocumentRequest, path: string | null) {
    if (modelRef.current.getWorkspaceEpoch() !== request.epoch) return;
    const selected = await setMainDocument(request.workspaceId, path);
    if (!selected || modelRef.current.getWorkspaceEpoch() !== request.epoch) return;
    if (request.target && !effectiveMainDocument(selected)) {
      throw { code: "MAIN_DOCUMENT_REQUIRED", localizationKey: "mainRequired", retryable: true };
    }
    closeMainDocumentPicker();
    if (request.target) await modelRef.current.startBuild(request.target, "manual");
  }

  async function requestManualBuild(target: BuildTarget) {
    const model = modelRef.current;
    const before = model.getWorkspace();
    const epoch = model.getWorkspaceEpoch();
    if (!before || resolvingBuildMain.current === epoch) return;
    if (before.mainDocumentResolution !== undefined || !effectiveMainDocument(before)) {
      resolvingBuildMain.current = epoch;
      try {
        await model.refreshConfig();
      } catch (error) {
        if (model.getWorkspaceEpoch() === epoch && effectiveMainDocument(before))
          report(displayAppError(error, language));
      } finally {
        if (resolvingBuildMain.current === epoch) resolvingBuildMain.current = null;
      }
    }
    if (model.getWorkspaceEpoch() !== epoch) return;
    const current = model.getWorkspace();
    if (!effectiveMainDocument(current)) openMainDocumentPicker(target);
    else await modelRef.current.startBuild(target, "manual");
  }

  async function saveAndBuild(target: BuildTarget) {
    const model = modelRef.current;
    model.setBuildSaveRequest(null);
    await model.startBuild(target, "manual", undefined, true, () => openMainDocumentPicker(target));
  }

  const action = (
    id: string, key: Key, enabled: boolean, onSelect: () => void | Promise<void>, shortcut?: string,
    palette?: { description?: Key; keywords?: readonly string[] },
  ): AppAction => ({
    id, label: t(language, key), shortcut, enabled: enabled && !busyActions,
    paletteDescription: palette?.description && t(language, palette.description),
    paletteKeywords: palette?.keywords,
    onSelect: () => {
      if (!enabled || transitionInFlight.current) return;
      try { void Promise.resolve(onSelect()).catch((error) => report(displayAppError(error, settingsRef.current.language))); }
      catch (error) { report(displayAppError(error, settingsRef.current.language)); }
    },
  });
  const shortcut = (id: keyof typeof defaultKeybindings) => settings.keybindings[id] ?? defaultKeybindings[id];
  const activeSourcePath = activeTab?.kind === "source" ? activeTab.path : undefined;
  const activeSource = activeSourcePath ? model.documents[activeSourcePath] : undefined;
  const groupedActions: [Key, AppAction[]][] = [
    ["paletteFiles", [
      action("newFile", "newFile", !!w, () => { setEntryName(""); setModal("newFile"); }, shortcut("newFile")),
      action("newProject", "newProject", true, () => setModal("newProject"), shortcut("newProject")),
      action("openFile", "openFile", true, () => openWorkspace("file"), shortcut("openFile")),
      action("openProject", "openProject", true, () => openWorkspace("folder"), shortcut("openProject"), { description: "paletteOpenFolderDetail" }),
      action("openProjectNewWindow", "openProjectNewWindow", true, () => openWorkspace("folder", "new"), shortcut("openProjectNewWindow")),
      action("save", "save", !!activeSource?.dirty,
        () => activeSourcePath ? model.saveDocument(activeSourcePath) : undefined, shortcut("save")),
      action("saveAll", "saveAll", Object.values(model.documents).some((doc) => doc.dirty), saveAll, shortcut("saveAll")),
      action("closeFile", "closeFile", !!activeTab, closeActiveFile, shortcut("closeFile")),
      action("closeProject", "closeProject", !!w, closeProject, shortcut("closeProject")),
      action("closeWindow", "closeWindow", true, () => isTauri() ? getCurrentWindow().close() : window.close(), shortcut("closeWindow")),
    ]],
    ["paletteView", [
      action("palette", "commandPalette", true, () => setModal("palette"), shortcut("palette")),
      action("explorer", "explorer", !!w, () => showSidebar("explorer")),
      action("search", "search", !!w, () => showSidebar("search"), shortcut("search"), { description: "paletteProjectSearchDetail" }),
      action("outline", "outline", !!w, () => showSidebar("outline")),
      action("sidebar", sidebarCollapsed ? "showSidebar" : "hideSidebar", !!w, toggleSidebar),
      action("problems", "problems", !!w, () => showBottomPanel("problems")),
      action("buildLog", "buildLog", !!w, () => showBottomPanel("log")),
      action("terminalOpen", "terminalOpen", !!w, openTerminal),
      action("zoomIn", "zoomIn", true, () => setAppZoom((value) => Math.min(2, value + 0.25))),
      action("zoomOut", "zoomOut", true, () => setAppZoom((value) => Math.max(0.75, value - 0.25))),
      action("zoomReset", "zoomReset", true, () => setAppZoom(1)),
    ]],
    ["paletteEditing", [
      action("findInFile", "editorFind", !!activeSource, () => requestEditorSearch("find"), "Ctrl+F", { description: "paletteFileSearchDetail" }),
      action("replaceInFile", "editorReplace", !!activeSource, () => requestEditorSearch("replace"), "Ctrl+H"),
      action("format", "format", !!model.active, format, undefined, { keywords: ["latexindent", "LaTeX"] }),
      action("formula", "formula", !!model.active, () => setModal("math")),
    ]],
    ["paletteBuild", [
      action("showPdf", "palettePdfPreview", !!w, () => showGeneratedPreview("pdf")),
      action("showHtml", "paletteHtmlPreview", !!w, () => showGeneratedPreview("html")),
      action("buildPdf", "buildPdf", !!w, () => requestManualBuild("pdf"), shortcut("buildPdf"), { keywords: ["LaTeX", "latexmk"] }),
      action("buildHtml", "buildHtml", !!w, () => requestManualBuild("html"), shortcut("buildHtml"), { keywords: ["LaTeX", "make4ht"] }),
    ]],
    ["paletteResearch", [
      action("zotero", "zotero", !!w, openZotero, undefined, { keywords: ["BibTeX", ".bib"], description: "paletteZoteroDetail" }),
      action("assistants", "assistants", !!w, () => setModal("assistants"), undefined, { keywords: ["glossary", "glossar", "index", "nomenclature", "nomenklatur"] }),
    ]],
    ["settings", [
      action("settings", "settings", true, () => openSettings(), shortcut("settings")),
      action("projectSettings", "paletteProjectSettings", !!w, () => openSettings("project")),
    ]],
  ];
  const appActions = groupedActions.flatMap(([, items]) => items);
  actionsRef.current = appActions;
  const byId = (id: string) => appActions.find((item) => item.id === id)!;
  const recentActions: FileMenuAction[] = recentProjects.slice(0, 10).map((project) => ({
    id: "recent:" + project.path, label: project.rootName, description: project.path,
    enabled: !busyActions, onSelect: () => { void openWorkspace("recent", "current", project.path); },
  }));
  const fileActions: FileMenuAction[] = [
    byId("newFile"), byId("newProject"),
    { ...byId("openFile"), separatorBefore: true }, byId("openProject"), byId("openProjectNewWindow"),
    { id: "recent", label: t(language, "recent"), enabled: recentActions.length > 0 && !busyActions, onSelect: () => {}, children: recentActions },
    { ...byId("save"), separatorBefore: true }, byId("saveAll"),
    { ...byId("closeFile"), separatorBefore: true }, byId("closeProject"),
    { ...byId("settings"), separatorBefore: true }, byId("closeWindow"),
  ];
  const commands: PaletteCommand[] = [
    ...groupedActions.flatMap(([group, items]) => items.flatMap((item) => {
      if (item.id === "palette" || item.id === "closeWindow" && !isTauri()) return [];
      return [{
        id: item.id, label: item.label, group: t(language, group), enabled: item.enabled,
        shortcut: item.shortcut, description: item.paletteDescription, keywords: item.paletteKeywords,
        action: item.onSelect,
      }];
    })),
    ...recentActions.map((item) => ({
      id: item.id, label: item.label, group: t(language, "recent"),
      enabled: item.enabled, description: item.description, action: item.onSelect,
    })),
  ];
  const savedExplorerPins = w ? settings.workspaceSessions[w.workspaceId]?.explorerPins : undefined;
  const explorerPins = useMemo(() => new Set(savedExplorerPins), [savedExplorerPins]);
  const visibleTree = useMemo(
    () => flattenExplorerTree(model.tree, model.expanded, language, explorerPins),
    [model.tree, model.expanded, language, explorerPins],
  );
  const mainDocumentOptions: MainDocumentOptions = {
    paths: w?.mainDocumentChoices ?? [...new Set([
      ...(w?.candidates ?? []),
      ...model.tree.filter((entry) => entry.kind === "file" && /\.(?:tex|ltx)$/i.test(entry.path)).map((entry) => entry.path),
    ])],
    candidates: w?.candidates,
    detectedPath: w?.detectedMainDocument,
    partial: w?.mainDocumentChoicesPartial,
    loading: loadingMainDocuments,
  };
  const openExplorerCreate = (action: "newFile" | "newFolder", target: HTMLElement) => {
    const rect = target.getBoundingClientRect();
    void explorerAction(action, null, { x: rect.left, y: rect.bottom, target });
  };

  return (
    <UILanguage language={language}>
      <div className="app-shell">
        {fixtureEnabled && (
          <div className="fixture-banner">{t(language, "fixture")}</div>
        )}
        <WorkspaceHeader
          language={language}
          title={w?.rootName ?? t(language, "appName")}
          fileMenu={<FileMenu language={language} label={t(language, "fileMenu")} actions={fileActions} />}
          paletteShortcut={shortcut("palette")}
          paletteDisabled={!byId("palette").enabled}
          onOpenPalette={() => void byId("palette").onSelect()}
        />
        {availableUpdateVersion &&
          availableUpdateVersion !== dismissedUpdateVersion &&
          updateStatus !== "installed" && (
            <Notice>
              {t(language, "updateAvailable")} {availableUpdateVersion}{" "}
              <Button
                disabled={busyActions || updateStatus !== "ready"}
                onClick={() => void installUpdate(availableUpdateVersion)}
              >
                {t(language, "installUpdate")}
              </Button>
              <IconButton
                icon="×"
                label={t(language, "dismissUpdateNotice")}
                onClick={() => {
                  setDismissedUpdateVersion(availableUpdateVersion);
                  settingsButtonRef.current?.focus();
                }}
              />
            </Notice>
          )}
        {model.missingRecovery.length > 0 && (
          <Notice kind="warning">
            {t(language, "missingRecoveryNotice")}{" "}
            <Button onClick={() => setModal("missingRecovery")}>
              {t(language, "restoreRecovery")}
            </Button>
          </Notice>
        )}
        <div className="main-row">
          <WorkspaceRail
            language={language}
            sidebar={w ? { view: sidebar, collapsed: sidebarCollapsed, onSelect: showSidebar, onToggle: toggleSidebar } : undefined}
            sidebarId={w ? workspaceSidebarId : undefined}
            onZotero={w ? openZotero : undefined}
            onAssistants={w ? () => setModal("assistants") : undefined}
            onSettings={() => openSettings()}
            settingsButtonRef={settingsButtonRef}
          />
          {!w ? (
            <main className="welcome">
              <div className="welcome-card">
                <img className="welcome-logo" src={appLogo} alt="" width={64} height={64} />
                <h1>{t(language, "noProject")}</h1>
                <p>{t(language, "noProjectDetail")}</p>
                <div className="welcome-actions">
                  <Button kind="primary" onClick={() => void byId("openProject").onSelect()}>
                    <FolderOpen size={16} />
                    {t(language, "openProject")}
                  </Button>
                  <Button onClick={() => void byId("newProject").onSelect()}>
                    <FilePlus2 size={16} />
                    {t(language, "newProject")}
                  </Button>
                </div>
              </div>
            </main>
          ) : (
              <div className="workspace-area">
                <div
                  className="upper-row"
                  style={
                    bottomOpen ? { height: `${panelHeight}%` } : { flex: 1 }
                  }
                >
                  <aside
                    id={workspaceSidebarId}
                    className="sidebar"
                    style={{
                      width: `${sidebarWidth}%`,
                      display: sidebarCollapsed ? "none" : undefined,
                    }}
                  >
                    <div
                      className="section-header"
                      {...(sidebar === "explorer" ? explorerDrag.rootProps : {})}
                      tabIndex={sidebar === "explorer" ? 0 : undefined}
                      onKeyDown={sidebar === "explorer" ? (event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
                          event.preventDefault();
                          event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          openExplorerMenu(null, { x: rect.left, y: rect.bottom, target: event.currentTarget });
                        } else explorerKey(null, event);
                      } : undefined}
                      onContextMenu={sidebar === "explorer" ? (event) => {
                        event.preventDefault();
                        openExplorerMenu(null, { x: event.clientX, y: event.clientY, target: event.currentTarget });
                      } : undefined}
                    >
                      <strong>{t(language, sidebar)}</strong>
                      {sidebar === "explorer" && (
                        <div>
                          <IconButton
                            icon={<FilePlus2 size={16} />}
                            label={t(language, "newFile")}
                            onClick={(event) => openExplorerCreate("newFile", event.currentTarget)}
                          />
                          <IconButton
                            icon={<FolderPlus size={16} />}
                            label={t(language, "newFolder")}
                            onClick={(event) => openExplorerCreate("newFolder", event.currentTarget)}
                          />
                        </div>
                      )}
                    </div>
                    {sidebar === "explorer" && (
                      <>
                        <FileTree
                          entries={visibleTree}
                          expanded={model.expanded}
                          selected={explorerSelection ?? model.active}
                          label={t(language, "explorer")}
                          drag={explorerDrag}
                          loading={model.treeLoading}
                          cutPath={explorerClipboard?.kind === "cut" ? explorerClipboard.entry.path : undefined}
                          pinnedPaths={explorerPins}
                          pinnedLabel={t(language, "explorerPinned")}
                          onContext={openExplorerMenu}
                          onEntryKeyDown={explorerKey}
                          onScroll={() => setExplorerContext(null)}
                          onExpand={toggleExplorerDirectory}
                          onOpen={(entry) => {
                            if (entry.kind === "directory") toggleExplorerDirectory(entry);
                            else {
                              setExplorerSelection(entry.path);
                              void openSource(entry.path);
                            }
                          }}
                        />
                        {explorerContext && (
                          <ExplorerMenu
                            language={language}
                            entry={explorerContext.entry}
                            anchor={explorerContext.anchor}
                            expanded={!!explorerContext.entry && !!model.expanded[explorerContext.entry.path]}
                            canPaste={canPasteExplorerEntry(explorerContext.entry?.path ?? "")}
                            isMain={w.projectConfig.mainDocument === explorerContext.entry?.path}
                            isPinned={!!explorerContext.entry && explorerPins.has(explorerContext.entry.path)}
                            onDismiss={() => setExplorerContext(null)}
                            onAction={(command) => void explorerAction(command, explorerContext.entry, explorerContext.anchor)}
                          />
                        )}
                        {explorerName && (
                          <ExplorerNameEditor
                            key={explorerName.action + ":" + (explorerName.entry?.path ?? explorerName.parent)}
                            language={language}
                            request={explorerName}
                            onClose={() => setExplorerName(null)}
                            onSubmit={(name) => submitExplorerName(explorerName, name)}
                          />
                        )}
                      </>
                    )}
                    {sidebar === "search" && (
                      <div className="sidebar-search">
                        <TextField
                          ref={sidebarSearchInput}
                          label={t(language, "search")}
                          value={search}
                          placeholder={t(language, "searchPlaceholder")}
                          onChange={(event) => setSearch(event.target.value)}
                        />
                        <TextField
                          label={t(language, "replace")}
                          value={replace}
                          onChange={(event) => setReplace(event.target.value)}
                        />
                        <Toggle
                          label={t(language, "caseSensitive")}
                          checked={caseSensitive}
                          onChange={setCaseSensitive}
                        />
                        <Button
                          disabled={
                            !results.length ||
                            searchTruncated ||
                            searchScopeLimited ||
                            searchRunning
                          }
                          onClick={() => void replaceAll()}
                        >
                          {t(language, "replaceAll")}
                        </Button>
                        {searchTruncated && (
                          <Notice kind="warning">
                            {t(language, "searchTruncated")}
                          </Notice>
                        )}
                        {searchScopeLimited && (
                          <Notice kind="warning">
                            {t(language, "searchScopeLimited")}
                          </Notice>
                        )}
                        {searchRunning && (
                          <Notice>{t(language, "loading")}</Notice>
                        )}
                        <div className="search-results">
                          {results.length ? (
                            results.map((result, index) => (
                              <button
                                key={`${result.path}-${result.line}-${index}`}
                                onClick={() => void navigateSource(result.path, result.line, result.column)}
                              >
                                <strong>
                                  {result.path}:{result.line}
                                </strong>
                                <span>{result.preview}</span>
                              </button>
                            ))
                          ) : (
                            <p>{t(language, "noResults")}</p>
                          )}
                        </div>
                      </div>
                    )}
                    {sidebar === "outline" && (
                      <>
                        <ProjectOutline
                          language={language}
                          workspaceId={w.workspaceId}
                          mainPath={mainDocument}
                          refreshKey={model.projectOutlineKey}
                          snapshot={model.projectOutlineSnapshot}
                          onSelectMainDocument={() => openMainDocumentPicker()}
                          onNavigate={(path, line, column, title) => void outlineNavigation.current?.navigate({ path, line, column, title })}
                        />
                        {model.active && <OutlineDocumentTools
                          key={w.workspaceId}
                          workspaceId={w.workspaceId}
                          path={model.active}
                          language={language}
                          position={cursor}
                          diagnostics={model.diagnostics}
                          lspVersion={model.lspVersion(model.active)}
                          content={activeDocument?.content ?? ""}
                          documentDirty={Boolean(activeDocument?.dirty)}
                          onNavigate={(path, line, column) => void definition(path, line, column)}
                          onOutlineNavigate={(path, line, column, title) =>
                            void outlineNavigation.current?.navigate({ path, line, column, title })
                          }
                          onReview={(changes, title) => model.setReview({
                            title,
                            changes,
                            apply: () => model.applyReview(changes),
                          })}
                          onError={report}
                        />}
                      </>
                    )}
                  </aside>
                  {!sidebarCollapsed && (
                    <Splitter
                      orientation="vertical"
                      label={t(language, "resizeSidebar")}
                      value={sidebarWidth}
                      onChange={setSidebarWidth}
                    />
                  )}
                  <WorkspaceGroups
                    workspaceId={w.workspaceId}
                    language={language}
                    keybindings={settings.keybindings}
                    editorLineWrapping={settings.editorLineWrapping}
                    figureDrop={figureDrop}
                    groups={groups}
                    activeGroup={activeGroup}
                    groupSizes={groupSizes}
                    onLayout={updateWorkspaceLayout}
                    documents={model.documents}
                    diagnostics={model.diagnostics}
                    artifacts={model.artifacts}
                    builds={model.builds}
                    autoPreview={model.autoPreview}
                    assetPreviews={assetPreviews}
                    assetErrors={assetErrors}
                    onRetryAsset={(path) =>
                      setAssetErrors((old) => {
                        const next = { ...old };
                        delete next[path];
                        return next;
                      })
                    }
                    jump={pdfJump && (!pdfJump.workspaceId || pdfJump.workspaceId === w.workspaceId) && (!pdfJump.artifactId || pdfJump.artifactId === model.artifacts.pdf?.artifactId) ? pdfJump : null}
                    navigation={navigation}
                    insertion={insertion}
                    editorSearchRequest={editorSearchRequest}
                    onSearchRequestHandled={finishEditorSearchRequest}
                    onSelection={setSelectedText}
                    onSourceSelect={model.setActive}
                    onCloseTabs={requestTabsClose}
                    onSourceChange={model.changeDocument}
                    onSourceCompositionChange={model.setDocumentComposing}
                    onSourceSave={(path) => void model.saveDocument(path)}
                    completionSnapshot={model.completionSnapshot}
                    completionContextKey={model.completionContextKey}
                    getLspVersion={model.lspVersion}
                    onLanguageReview={(changes, title) => model.setReview({
                      title, changes, apply: () => model.applyReview(changes),
                    })}
                    onCursor={(line, column, path, groupId) => {
                      editorPositions.current.set(groupId, { workspaceId: w.workspaceId, path, line, column });
                      setCursor({ line, column });
                    }}
                    onForward={(path, line, column) =>
                      void forward(path, line, column)
                    }
                    onDefinition={(path, line, column, range) =>
                      void definition(path, line, column, range)
                    }
                    beginInverse={beginInverse}
                    onInverse={(path, line, column, groupId, isCurrent) =>
                      void inverse(path, line, column, groupId, isCurrent)
                    }
                    onTargetSelect={selectPreviewTarget}
                    onBuild={(target) => void requestManualBuild(target)}
                    onCancelBuild={(target) => void model.cancelBuild(target)}
                    onError={report}
                  />
                </div>
                {bottomOpen && (
                  <Splitter
                    orientation="horizontal"
                    label={t(language, "resizeBottomPanel")}
                    value={panelHeight}
                    onChange={setPanelHeight}
                  />
                )}
                <section
                  className={`bottom-panel ${bottomOpen ? "" : "collapsed"}`}
                >
                  <div className="bottom-tabs">
                    <Tabs
                      label={t(language, "bottomPanel")}
                      items={[
                        {
                          id: "problems",
                          label: `${t(language, "problems")} ${model.diagnostics.length}`,
                        },
                        { id: "log", label: t(language, "buildLog") },
                        { id: "terminal", label: t(language, "terminal") },
                      ]}
                      selected={bottom}
                      onSelect={(id) => {
                        setBottom(id as Bottom);
                        setBottomOpen(true);
                      }}
                    />
                    <div className="spacer" />
                    <IconButton
                      icon={<PanelBottom size={15} />}
                      label={
                        bottomOpen
                          ? t(language, "close")
                          : t(language, "problems")
                      }
                      onClick={() => setBottomOpen(!bottomOpen)}
                    />
                  </div>
                  {bottomOpen && (
                    <div className="bottom-content">
                      <div hidden={bottom !== "problems"}>
                        <ProblemsView
                          key={w.workspaceId}
                          language={language}
                          diagnostics={model.diagnostics}
                          onNavigate={({ uri, range }) => {
                            if (!uri) return;
                            if (!range) {
                              void openSource(uri);
                              return;
                            }
                            void navigateSource(uri, range.startLine + 1, range.startColumn + 1);
                          }}
                        />
                      </div>
                      {bottom === "log" && (
                        <>
                          {model.builds[rightTab]?.errorCode && (
                            <Notice kind="error">
                              {displayErrorCode(
                                model.builds[rightTab].errorCode,
                                language,
                              )}
                            </Notice>
                          )}
                          <pre className="build-log">
                            {model.logs[rightTab] ?? t(language, "buildLogEmpty")}
                          </pre>
                        </>
                      )}
                      {bottom === "terminal" &&
                        (terminalId ? (
                          <div className="terminal">
                            <Suspense
                              fallback={
                                <div className="empty-preview">
                                  {t(language, "loading")}
                                </div>
                              }
                            >
                              <TerminalView
                                workspaceId={w.workspaceId}
                                terminalId={terminalId}
                                output={terminalOutput}
                                language={language}
                                themeMode={selectedMode}
                                onError={report}
                              />
                            </Suspense>
                            <Button
                              kind="quiet"
                              onClick={() => {
                                void api
                                  .closeTerminal(w.workspaceId, terminalId)
                                  .catch((error) =>
                                    report(
                                      displayAppError(
                                        error,
                                        language,
                                        "operationFailed",
                                      ),
                                    ),
                                  );
                                terminalIdRef.current = null;
                                setTerminalId(null);
                                setTerminalOutput(emptyTerminalOutput);
                              }}
                            >
                              {t(language, "terminalClose")}
                            </Button>
                          </div>
                        ) : (
                          <Button onClick={() => void openTerminal()}>
                            <TerminalSquare size={16} />
                            {t(language, "terminalOpen")}
                          </Button>
                        ))}
                    </div>
                  )}
                </section>
              </div>
          )}
        </div>
        {w && (
            <footer className="statusbar">
              <span className="statusbar-project" title={w.rootName}>{w.rootName}</span>
              <Button
                kind="quiet"
                className="statusbar-main-document"
                title={mainDocument ? t(language, "mainDocumentChoose") + " · " + mainDocument : t(language, "mainDocumentChoose")}
                aria-haspopup="dialog"
                onClick={() => openMainDocumentPicker()}
              >
                <span>{mainDocument ?? t(language, "noMain")}</span>
              </Button>
              <Button kind="quiet" onClick={() => openSettings("project")}>
                {w.projectConfig.pdfProfile.kind === "latexmk"
                  ? pdfEngineLabels[pdfEngineResolution?.engine ?? w.projectConfig.pdfProfile.engine]
                  : w.projectConfig.pdfProfile.id}
              </Button>
              <span>
                {model.builds[rightTab]
                  ? t(language, buildStateKey[model.builds[rightTab].state])
                  : t(language, "statusReady")}
              </span>
              {backgroundPackageInstall && (
                <div className="statusbar-package-install">
                  <span role="status" title={backgroundPackageInstall.packages[backgroundPackageInstall.packageIndex - 1]}>
                    {t(language, backgroundPackageInstall.canceling ? "packageInstallCanceling" : "packageInstalling")}
                    {!backgroundPackageInstall.canceling && ` ${backgroundPackageInstall.packageIndex}/${backgroundPackageInstall.packageCount}`}
                  </span>
                  <Button
                    kind="quiet"
                    disabled={backgroundPackageInstall.canceling}
                    onClick={() => void model.cancelPackageInstall()}
                    aria-label={t(language, "packageCancelInstall")}
                  >
                    {t(language, "cancel")}
                  </Button>
                </div>
              )}
              <span className="spacer" />
              <span>
                {cursor.line}:{cursor.column}
              </span>
              <span>{w.projectConfig.documentLanguage}</span>
            </footer>
        )}
        {notice && (
          <div className="toast" role="alert">
            <span>{notice}</span>
            <IconButton
              icon="×"
              label={t(language, "close")}
              onClick={() => setNotice(null)}
            />
          </div>
        )}
        {modal === "math" && (
          <Suspense
            fallback={
              <div className="empty-preview">{t(language, "loading")}</div>
            }
          >
            <MathAssistant
              language={language}
              selectedText={selectedText}
              onClose={() => setModal(null)}
              onInsert={(latex) => {
                if (model.active)
                  setInsertion({
                    path: model.active,
                    text: latex,
                    id: Date.now(),
                  });
                setModal(null);
              }}
            />
          </Suspense>
        )}
        {modal === "settings" && (
          <SettingsView
            initialPage={settingsPage}
            onPageChange={setSettingsPage}
            settings={settings}
            theme={theme}
            projectConfig={w?.projectConfig}
            mainDocumentOptions={mainDocumentOptions}
            pdfEngineResolution={pdfEngineResolution}
            workspaceId={w?.workspaceId}
            updateInfo={updateInfo}
            updateStatus={updateStatus}
            updateProgress={updateProgress}
            onCheckUpdate={checkUpdate}
            onInstallUpdate={installUpdate}
            onClose={() => setModal(null)}
            onSettings={setPreference}
            onProjectConfig={model.updateConfig}
            onMainDocumentChange={async (path) => { if (w) await setMainDocument(w.workspaceId, path); }}
            onTheme={(candidate) => void activateTheme(candidate)}
          />
        )}
        {modal === "mainDocument" && w && mainDocumentRequest?.epoch === workspaceEpoch && (
          <MainDocumentDialog
            language={language}
            value={w.projectConfig.mainDocument}
            options={mainDocumentOptions}
            build={!!mainDocumentRequest.target}
            onClose={closeMainDocumentPicker}
            onChoose={(path) => chooseMainDocument(mainDocumentRequest, path)}
          />
        )}
        {modal === "newProject" && (
          <NewProjectDialog
            language={language}
            parentPath={parentPath}
            projectName={projectName}
            template={template}
            busyExternally={projectCreating}
            onParentPath={chooseParent}
            onProjectName={setProjectName}
            onTemplate={setTemplate}
            onCreate={createProject}
            onError={(error) => report(displayAppError(error, language))}
            onClose={() => setModal(null)}
          />
        )}
        {modal === "newFile" && (
          <Dialog
            title={t(language, modal)}
            onClose={() => setModal(null)}
            actions={
              <>
                <Button onClick={() => setModal(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() => void createEntry()}
                >
                  {t(language, "confirm")}
                </Button>
              </>
            }
          >
            <TextField
              label={t(language, "files")}
              value={entryName}
              onChange={(event) => setEntryName(event.target.value)}
            />
          </Dialog>
        )}
        {modal === "delete" && (
          <Dialog
            title={t(language, "delete")}
            onClose={() => setModal(null)}
            actions={
              <>
                <Button onClick={() => setModal(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button kind="danger" onClick={() => void deleteEntry()}>
                  {t(language, "delete")}
                </Button>
              </>
            }
          >
            <p>{selectedEntry?.path}</p>
          </Dialog>
        )}
        {modal === "palette" && (
          <CommandPalette
            language={language}
            commands={commands}
            recentIds={recentCommands}
            onClose={() => setModal(null)}
            onExecute={(command) => {
              if (command.enabled === false) return;
              flushSync(() => {
                setRecentCommands((previous) => [command.id, ...previous.filter((id) => id !== command.id)].slice(0, 5));
                setModal(null);
              });
              void Promise.resolve(command.action()).catch((error) =>
                report(displayAppError(error, language)),
              );
            }}
          />
        )}
        {modal === "zotero" && zoteroSession?.workspaceId === w?.workspaceId && zoteroSession && (
          <ZoteroDialog
            workspaceId={zoteroSession.workspaceId}
            language={language}
            citationSource={zoteroSession.source ? {
              path: zoteroSession.source.path,
              line: zoteroSession.source.line,
              column: zoteroSession.source.column,
              dirty: Boolean(model.documents[zoteroSession.source.path]?.dirty),
            } : null}
            onClose={closeZotero}
            onSaveCitationSource={() => saveZoteroSource(zoteroSession)}
            onPreview={(request) => previewZoteroImport(zoteroSession, request)}
            onApply={(preview) => applyZoteroImport(zoteroSession, preview)}
          />
        )}
        {modal === "assistants" && (
          <Dialog
            title={t(language, "assistants")}
            onClose={() => setModal(null)}
            actions={
              <Button
                kind="primary"
                disabled={!mainDocument}
                onClick={() => void assistantPreview()}
              >
                {t(language, "previewChanges")}
              </Button>
            }
          >
            <Select
              label={t(language, "assistants")}
              value={assistantKind}
              options={(["index", "glossary", "nomenclature"] as const).map(
                (value) => ({ value, label: t(language, value) }),
              )}
              onChange={setAssistantKind}
            />
            <TextField
              label={t(language, "entryKey")}
              value={assistantKey}
              onChange={(event) => setAssistantKey(event.target.value)}
            />
            <TextField
              label={t(language, "entryName")}
              value={assistantName}
              onChange={(event) => setAssistantName(event.target.value)}
            />
            <TextField
              label={t(language, "description")}
              value={assistantDescription}
              onChange={(event) => setAssistantDescription(event.target.value)}
            />
          </Dialog>
        )}
        {model.review && (
          <Dialog
            title={model.review.title}
            onClose={() => model.setReview(null)}
            dismissible={!reviewApplying}
            actions={
              <>
                <Button disabled={reviewApplying} onClick={() => model.setReview(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="primary"
                  disabled={reviewApplying}
                  onClick={async () => {
                    if (reviewPending.current || !model.review) return;
                    reviewPending.current = true;
                    setReviewApplying(true);
                    try {
                      await model.review.apply();
                    } catch (error) {
                      report(displayAppError(error, language, "staleReview"));
                    } finally {
                      reviewPending.current = false;
                      setReviewApplying(false);
                    }
                  }}
                >
                  {t(language, "apply")}
                </Button>
              </>
            }
          >
            {model.review.warnings?.map((warning) => (
              <Notice key={warning} kind="warning">
                {warning}
              </Notice>
            ))}
            <DiffReview changes={model.review.changes} />
          </Dialog>
        )}
        {activeDocument?.conflict && model.active && (
          <Dialog
            title={t(language, "externalConflict")}
            dismissible={false}
            onClose={() => {}}
            actions={
              <>
                <Button
                  onClick={() =>
                    void model
                      .resolveConflict(model.active!, false)
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "useDisk")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() =>
                    void model
                      .resolveConflict(model.active!, true)
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "keepMine")}
                </Button>
              </>
            }
          >
            <DiffReview
              changes={[
                {
                  path: model.active,
                  before: activeDocument.conflict.diskContent,
                  after: activeDocument.content,
                },
              ]}
            />
          </Dialog>
        )}
        {model.trustRequest && (
          <Dialog
            title={t(language, "trustTitle")}
            onClose={() => model.setTrustRequest(null)}
            actions={
              <>
                <Button onClick={() => model.setTrustRequest(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() =>
                    void model
                      .grantTrustAndBuild()
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "trustAndRun")}
                </Button>
              </>
            }
          >
            <p>{t(language, "trustDetail")}</p>
            <pre className="trust-recipe">{model.trustRequest.reviewText}</pre>
            <small>{model.trustRequest.fingerprint}</small>
          </Dialog>
        )}
        <PackageInstallDialog
          language={language}
          preparation={model.packagePreparation}
          proposal={model.packageRequest}
          installation={backgroundPackageInstall ? null : model.packageInstall}
          onDismiss={model.dismissPackageProposal}
          onInstall={() =>
            void model.installAndRetry().catch((error) =>
              report(displayAppError(error, language, "operationFailed")),
            )
          }
          onCancelInstall={() => void model.cancelPackageInstall()}
        />
        {modal === "repairConfig" && w?.projectConfigError && configRepair && (
          <Dialog
            title={t(language, "repairConfig")}
            onClose={() => setModal(null)}
            actions={
              <>
                <Button onClick={() => setModal(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() =>
                    void api
                      .repairProjectConfig(
                        w.workspaceId,
                        configRepair.content,
                        configRepair.revision,
                      )
                      .then(async () => {
                        await model.refreshConfig();
                        setModal(null);
                      })
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "apply")}
                </Button>
              </>
            }
          >
            <Notice kind="warning">
              <strong>
                {t(language, "repairConfig")} ({w.projectConfigError.code})
              </strong>
              <br />
              {w.projectConfigError.detail}
            </Notice>
            <TextAreaField
              label={t(language, "projectConfigSource")}
              rows={18}
              value={configRepair.content}
              onChange={(event) =>
                setConfigRepair({
                  ...configRepair,
                  content: event.target.value,
                })
              }
            />
          </Dialog>
        )}
        {modal === "missingRecovery" && model.missingRecovery[0] && (
          <Dialog
            title={t(language, "restoreRecovery")}
            onClose={() => setModal(null)}
            actions={
              <>
                <Button onClick={() => setModal(null)}>
                  {t(language, "later")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() =>
                    void model
                      .restoreMissingRecovery(
                        model.missingRecovery[0].path,
                        recoveryDestination,
                      )
                      .then((newPath) => {
                        if (!newPath) return;
                        const oldPath = model.missingRecovery[0].path;
                        const preferred =
                          missingRecoveryPreferredGroup.current[oldPath];
                        const destination =
                          groupsRef.current.some((group) => group.id === preferred)
                            ? preferred
                            : sourceGroupForPath(
                                groupsRef.current,
                                newPath,
                                activeGroup,
                              );
                        if (destination) {
                          setGroups((old) =>
                            addTab(
                              old.map((group) => {
                                const tabs = group.tabs.filter(
                                  (tab) =>
                                    tab.kind !== "source" ||
                                    tab.path !== oldPath,
                                );
                                return {
                                  ...group,
                                  tabs,
                                  active: tabs.some(
                                    (tab) => tabKey(tab) === group.active,
                                  )
                                    ? group.active
                                    : tabs.length
                                      ? tabKey(tabs[0])
                                      : null,
                                };
                              }),
                              destination,
                              { kind: "source", path: newPath },
                            ),
                          );
                          setActiveGroup(destination);
                        }
                        delete missingRecoveryPreferredGroup.current[oldPath];
                        setModal(null);
                      })
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "saveRecoveredAs")}
                </Button>
              </>
            }
          >
            <p>{t(language, "missingRecoveryDetail")}</p>
            <p>{model.missingRecovery[0].path}</p>
            <TextField
              label={t(language, "recoveredPath")}
              value={recoveryDestination}
              onChange={(event) => setRecoveryDestination(event.target.value)}
            />
            <TextAreaField
              label={t(language, "recoveredText")}
              rows={10}
              value={model.missingRecovery[0].content}
              readOnly
            />
          </Dialog>
        )}
        {pendingTabClose && (
          <Dialog
            title={t(language, "unsavedClose")}
            onClose={() => { if (!closingTabs.current) cancelTabClose(); }}
            dismissible={!tabCloseBusy}
            actions={
              <>
                <Button onClick={cancelTabClose} disabled={tabCloseBusy}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="danger"
                  disabled={tabCloseBusy}
                  onClick={() => void finishTabClose(pendingTabClose, "discard")}
                >
                  {t(language, "discardChanges")}
                </Button>
                <Button
                  kind="primary"
                  disabled={tabCloseBusy}
                  onClick={() => void finishTabClose(pendingTabClose, "save")}
                >
                  {t(language, "tabSaveAndClose")}
                </Button>
              </>
            }
          >
            <p>{t(language, pendingTabClose.dirty.length === 1 ? "discardTabDetail" : "tabUnsavedDetails")}</p>
            <ul>{pendingTabClose.dirty.map(({ path }) => <li key={path}>{path}</li>)}</ul>
          </Dialog>
        )}
        {model.buildSaveRequest && (
          <Dialog
            title={t(language, "saveBeforeBuild")}
            onClose={() => model.setBuildSaveRequest(null)}
            actions={
              <>
                <Button onClick={() => model.setBuildSaveRequest(null)}>
                  {t(language, "cancel")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() => { if (model.buildSaveRequest) void saveAndBuild(model.buildSaveRequest); }}
                >
                  {t(language, "saveAndBuild")}
                </Button>
              </>
            }
          >
            <p>{t(language, "saveBeforeBuild")}</p>
          </Dialog>
        )}
        {updateStatus === "installing" && (
          <Dialog
            title={t(language, "updateInstalling")}
            dismissible={false}
            onClose={() => {}}
          >
            <p>{t(language, "updateEditingPaused")}</p>
            {updateProgress?.totalBytes ? (
              <p role="status">
                {Math.min(
                  100,
                  Math.round(
                    (updateProgress.downloadedBytes /
                      updateProgress.totalBytes) *
                      100,
                  ),
                )}
                %
              </p>
            ) : (
              <p role="status">{t(language, "loading")}</p>
            )}
          </Dialog>
        )}
        {transitionGuard && (
          <Dialog
            title={t(language, "unsavedSwitch")}
            onClose={() => answerTransitionChoice(null)}
            actions={<>
              <Button onClick={() => answerTransitionChoice(null)}>{t(language, "cancel")}</Button>
              <Button onClick={() => answerTransitionChoice("preserve")}>{t(language, "preserveRecovery")}</Button>
              <Button kind="primary" onClick={() => answerTransitionChoice("save")}>{t(language, "save")}</Button>
            </>}
          >
            <p>{t(language, "unsavedSwitchDetail")}</p>
          </Dialog>
        )}
        {transitionBusy && (
          <Dialog title={t(language, "switchingProject")} onClose={() => {}}>
            <p role="status">{t(language, "loading")}</p>
          </Dialog>
        )}
        {closeRequested && (
          <Dialog
            title={t(language, "unsavedClose")}
            onClose={() => {
              setCloseRequested(false);
              setWindowClosing(false);
              void api.completeWindowClose("cancel");
            }}
            actions={
              <>
                <Button
                  onClick={() => {
                    setCloseRequested(false);
                    setWindowClosing(false);
                    void api.completeWindowClose("cancel");
                  }}
                >
                  {t(language, "cancel")}
                </Button>
                <Button
                  onClick={() =>
                    void model
                      .flushForClose("preserve")
                      .then(async (ready) => {
                        if (ready) {
                          await flushVisibleSettingsRef.current();
                          return api.completeWindowClose("close");
                        }
                        report(t(language, "operationFailed"));
                      })
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "preserveRecovery")}
                </Button>
                <Button
                  kind="primary"
                  onClick={() =>
                    void model
                      .flushForClose("save")
                      .then(async (ready) => {
                        if (ready) {
                          await flushVisibleSettingsRef.current();
                          return api.completeWindowClose("close");
                        }
                        report(t(language, "operationFailed"));
                      })
                      .catch((error) =>
                        report(
                          displayAppError(error, language, "operationFailed"),
                        ),
                      )
                  }
                >
                  {t(language, "save")}
                </Button>
              </>
            }
          >
            <p>{t(language, "unsavedCloseDetail")}</p>
          </Dialog>
        )}
      </div>
    </UILanguage>
  );
}

function OutlineDocumentTools(props: LspToolsProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="outline-document-tools" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t(props.language, "outlineDocumentTools")}</summary>
      {open && <LspTools {...props} />}
    </details>
  );
}
