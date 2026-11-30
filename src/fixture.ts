/* Development-only browser fixture. Never used by a packaged Tauri build. */
import type { ProjectConfig, UserSettings, Workspace } from "./bridge";
import { graphite, type Theme } from "./theme";
import { usesAutomaticPdfEngine } from "./pdfEngine";
import { containsEntry, parentDirectory } from "./explorerPaths";

export const fixtureEnabled =
  import.meta.env.DEV &&
  new URLSearchParams(location.search).get("fixture") === "1";
const projectConfig: ProjectConfig = {
  schemaVersion: 1,
  mainDocument: "main.tex",
  bibliographyFile: "references.bib",
  documentLanguage: "auto",
  pdfEngineMode: "auto",
  pdfProfile: { kind: "latexmk", engine: "pdflatex" },
  htmlProfile: { kind: "make4ht" },
  customProfiles: [],
  outputDirectory: null,
};
const workspace: Workspace = {
  workspaceId: "browser-fixture",
  rootName: "Research article",
  rootPath: "Browser fixture (no disk access)",
  workspaceRevision: 1,
  projectConfig,
  pdfEngineResolution: { engine: "pdflatex", source: "default" },
  candidates: ["main.tex"],
};
const files: Record<string, string> = {
  "main.tex": String.raw`\documentclass{article}
\usepackage[utf8]{inputenc}
\usepackage{graphicx}
\usepackage{amsmath}
\title{A calm place to write}
\author{Open-LaTeX-IDE}
\begin{document}
\maketitle
\section{Introduction}
This local browser fixture lets reviewers inspect the editor without opening a project.
See Section~\ref{sec:method} and cite \cite{knuth1984}.
\input{sections/method}
\section{Conclusion}
The work stays on your computer.
\bibliography{references}
\end{document}
`,
  "sections/method.tex": String.raw`\newcommand{\fixtureexample}[2]{#1 #2}
\section{Method}\label{sec:method}
We compare two expressions:
\[
  E = mc^2, \qquad \alpha + \beta = \gamma.
\]
German text: Überprüfung, Größe, Straße.
`,
  "references.bib":
    "@book{knuth1984,\n  author = {Donald Knuth},\n  title = {The TeXbook},\n  year = {1984}\n}\n",
};
const directories = new Set(["sections"]);
let settings: UserSettings = {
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
  density: "comfortable",
  personalDictionary: {},
  layout: {
    sidebarWidth: 19,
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
let revision = 1;
const fixtureTheme: Theme = {
  ...structuredClone(graphite),
  id: "fixture.blue",
  name: "Fixture Blue",
};
fixtureTheme.variants.light.colors.accent = "#345F78";
fixtureTheme.variants.dark.colors.accent = "#A8CCE2";
const fingerprint = (path: string) =>
  `fixture:${path}:${files[path]?.length ?? 0}:${revision}`;
const fail = (code: string, detail: string): never => {
  throw { code, localizationKey: "operationFailed", detail, retryable: false };
};

export async function fixtureCall<T>(
  name: string,
  request?: Record<string, unknown>,
): Promise<T> {
  const r = request ?? {};
  let result: unknown;
  switch (name) {
    case "get_user_settings":
      result = settings;
      break;
    case "set_user_settings":
      settings = r.settings as UserSettings;
      result = settings;
      break;
    case "import_theme":
      result = { theme: fixtureTheme };
      break;
    case "list_themes":
      result = { themes: [fixtureTheme], selectedTheme: settings.selectedTheme, fallback: false };
      break;
    case "project_completion_symbols": {
      const buffers = r.buffers as { path: string; version: number; text: string }[];
      const active = buffers.find((buffer) => buffer.path === r.activePath);
      const method = buffers.find((buffer) => buffer.path === "sections/method.tex")?.text ?? files["sections/method.tex"] ?? "";
      result = {
        symbols: method.includes("\\newcommand{\\fixtureexample}") ? [{ name: "fixtureexample", kind: "command", signature: "\\fixtureexample{arg1}{arg2}", requiredArguments: 2, source: "sections/method.tex" }] : [],
        activeVersion: active?.version,
        partial: !!r.partial,
      };
      break;
    }
    case "pick_workspace":
    case "current_workspace":
      result = workspace;
      break;
    case "restore_last_workspace":
      result = workspace;
      break;
    case "list_recent_workspaces":
      result = { workspaces: [{ path: workspace.rootPath, rootName: workspace.rootName }] };
      break;
    case "prepare_workspace_open":
      result = { token: "fixture-open", target: { rootName: workspace.rootName, rootPath: workspace.rootPath, requestedFile: null }, replacesCurrent: false, currentWorkspaceId: workspace.workspaceId, focusedElsewhere: false, windowLabel: null };
      break;
    case "complete_workspace_open":
      result = workspace;
      break;
    case "cancel_workspace_open":
      result = { canceled: true };
      break;
    case "acknowledge_requested_file":
      result = { acknowledged: true };
      break;
    case "close_workspace":
      result = { closed: true };
      break;
    case "list_tree": {
      const directory = String(r.directory ?? "");
      result = {
        entries: [
          ...[...directories].map((path) => ({ path, name: path.split("/").at(-1)!, kind: "directory" })),
          ...Object.keys(files).map((path) => ({ path, name: path.split("/").at(-1)!, kind: "file" })),
        ].filter((entry) => parentDirectory(entry.path) === directory),
        nextCursor: null,
        workspaceRevision: revision,
      };
      break;
    }
    case "create_entry": {
      const path = String(r.path);
      if (directories.has(path) || Object.hasOwn(files, path)) fail("ALREADY_EXISTS", path);
      if (r.kind === "directory") directories.add(path);
      else files[path] = String(r.content ?? "");
      result = { workspaceRevision: ++revision };
      break;
    }
    case "preview_move":
      result = { changes: [], warnings: [] };
      break;
    case "copy_entry":
    case "move_entry":
    case "delete_entry": {
      const from = String(r.from ?? r.path);
      const to = String(r.to ?? "");
      const removeSource = name !== "copy_entry";
      if (to && (directories.has(to) || Object.hasOwn(files, to))) fail("ALREADY_EXISTS", to);
      for (const path of [...directories].filter((path) => containsEntry(from, path))) {
        if (to) directories.add(to + path.slice(from.length));
        if (removeSource) directories.delete(path);
      }
      for (const path of Object.keys(files).filter((path) => containsEntry(from, path))) {
        if (to) files[to + path.slice(from.length)] = files[path];
        if (removeSource) delete files[path];
      }
      for (const key of ["mainDocument", "bibliographyFile"] as const) {
        const path = workspace.projectConfig[key];
        if (removeSource && path && containsEntry(from, path))
          workspace.projectConfig = { ...workspace.projectConfig, [key]: to ? to + path.slice(from.length) : null };
      }
      result = { workspaceRevision: ++revision };
      break;
    }
    case "reveal_entry":
      result = { revealed: true };
      break;
    case "read_document": {
      const path = String(r.path);
      if (!(path in files)) fail("NOT_FOUND", path);
      result = {
        path,
        content: files[path],
        revision: fingerprint(path),
        workspaceRevision: revision,
      };
      break;
    }
    case "save_document": {
      const path = String(r.path);
      if (r.expectedRevision !== fingerprint(path))
        fail(
          "EXTERNAL_CHANGE",
          JSON.stringify({
            diskContent: files[path],
            diskRevision: fingerprint(path),
          }),
        );
      files[path] = String(r.content);
      revision++;
      result = {
        path,
        revision: fingerprint(path),
        workspaceRevision: revision,
      };
      break;
    }
    case "search_workspace": {
      const query = String(r.query).toLowerCase();
      result = {
        matches: Object.entries(files).flatMap(([path, content]) =>
          content
            .split("\n")
            .flatMap((line, index) =>
              line.toLowerCase().includes(query)
                ? [
                    {
                      path,
                      line: index + 1,
                      column: line.toLowerCase().indexOf(query) + 1,
                      preview: line,
                    },
                  ]
                : [],
            ),
        ),
        truncated: false,
      };
      break;
    }
    case "list_recovery":
      result = { buffers: [] };
      break;
    case "store_recovery":
      result = { saved: true };
      break;
    case "clear_recovery":
      result = { cleared: true };
      break;
    case "set_project_config": {
      workspace.projectConfig = r.config as ProjectConfig;
      const profile = workspace.projectConfig.pdfProfile;
      workspace.pdfEngineResolution = profile.kind === "latexmk"
        ? {
            engine: profile.engine,
            source: usesAutomaticPdfEngine(workspace.projectConfig) ? "default" : "project",
          }
        : null;
      revision++;
      result = {
        workspaceRevision: revision,
        projectConfig: workspace.projectConfig,
        pdfEngineResolution: workspace.pdfEngineResolution,
      };
      break;
    }
    case "get_project_config":
      result = {
        workspaceRevision: revision,
        projectConfig: workspace.projectConfig,
        pdfEngineResolution: workspace.pdfEngineResolution,
      };
      break;
    case "get_artifact":
      result = null;
      break;
    case "start_build":
      fail(
        "FIXTURE_ONLY",
        "Builds require the desktop app and a TeX installation.",
      );
      break;
    case "detect_tex":
      result = { installations: [], selected: null };
      break;
    default:
      fail("FIXTURE_ONLY", `${name} requires the desktop app.`);
  }
  return result as T;
}
