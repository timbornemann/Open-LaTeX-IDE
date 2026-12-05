/* Development-only browser fixture. Never used by a packaged Tauri build. */
import type { CompletionBufferSnapshot, FigureImageSource, MainDocumentResolution, ProjectConfig, ProjectOutlineNode, ProjectOutlineResult, ReviewedChange, UserSettings, Workspace, ZoteroItem, ZoteroPreviewInput } from "./bridge";
import { graphite, type Theme } from "./theme";
import { usesAutomaticPdfEngine } from "./pdfEngine";
import { containsEntry, parentDirectory } from "./explorerPaths";
import { isFigureImageName } from "./figureImages";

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
\subsection{Evaluation protocol}
\input{sections/notes}
`,
  "sections/notes.tex": "Record the hardware differences for subsequent runs.\n",
  "references.bib":
    "@book{knuth1984,\n  author = {Donald Knuth},\n  title = {The TeXbook},\n  year = {1984}\n}\n",
};
const directories = new Set(["sections"]);
const zoteroFixtureCollections = [
  { key: "METADATA", name: "Research methods", parentKey: null },
  { key: "MAPTOOLS", name: "Mapping and localization", parentKey: "METADATA" },
  { key: "TEXTTYPE", name: "Typesetting", parentKey: null },
];
const zoteroFixtureItems: (ZoteroItem & { collection: string; citeKey: string })[] = [
  {
    key: "REVIEW01", title: "A practical guide to evaluating localization systems",
    creators: "Mira Bennett, A. Mensah", year: "2024", date: "2024-09-18",
    itemType: "journalArticle", publication: "Journal of Applied Research Methods",
    doi: "10.0000/fixture.42", abstract: "We compare evaluation metrics for indoor localization and describe reproducible procedures for estimating uncertainty in repeated experiments.",
    collection: "MAPTOOLS", citeKey: "bennett2024",
  },
  {
    key: "REVIEW02", title: "Experimental design for engineering projects",
    creators: "Sofia Chen", year: "2022", date: "2022", itemType: "book",
    publication: "Example Research Press", doi: "",
    abstract: "An introduction to planning experiments, documenting assumptions, and reporting results so that other teams can repeat the work.",
    collection: "METADATA", citeKey: "chen2022",
  },
  {
    key: "REVIEW03", title: "The TeXbook", creators: "Donald Knuth", year: "1984", date: "1984",
    itemType: "book", publication: "Addison-Wesley", doi: "", abstract: "",
    collection: "TEXTTYPE", citeKey: "knuth1984",
  },
];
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
  editorLineWrapping: true,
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
const isLaTeXSource = (path: string) => /\.(?:tex|ltx)$/i.test(path);
function projectSnapshot() {
  const config = workspace.projectConfig;
  const mainDocumentChoices = Object.keys(files)
    .filter((path) => isLaTeXSource(path) && (!config.outputDirectory || !containsEntry(config.outputDirectory, path)))
    .sort();
  const candidates = mainDocumentChoices.filter((path) =>
    /(?:^|[^\\])\\documentclass\s*(?:\[|\{)/.test(files[path].replace(/(?<!\\)%[^\r\n]*/g, "")),
  );
  const conventional = candidates.filter((path) => /^main\.(?:tex|ltx)$/i.test(path));
  const detectedMainDocument = candidates.length === 1 ? candidates[0] : conventional.length === 1 ? conventional[0] : null;
  const configured = config.mainDocument;
  let mainDocumentResolution: MainDocumentResolution | null = null;
  if (configured) {
    if (Object.hasOwn(files, configured)) mainDocumentResolution = { path: configured, source: "project" };
  } else if (detectedMainDocument) {
    mainDocumentResolution = { path: detectedMainDocument, source: "detected" };
  }
  const profile = config.pdfProfile;
  const pdfEngineResolution: Workspace["pdfEngineResolution"] = profile.kind === "latexmk"
    ? { engine: profile.engine, source: usesAutomaticPdfEngine(config) ? "default" : "project" }
    : null;
  return {
    workspaceRevision: revision,
    projectConfig: config,
    pdfEngineResolution,
    mainDocumentResolution,
    detectedMainDocument,
    mainDocumentChoices,
    mainDocumentChoicesPartial: false,
    candidates,
  };
}
const workspaceSnapshot = (): Workspace => ({ ...workspace, ...projectSnapshot() });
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

function demoOutline(mainPath: string, buffers: CompletionBufferSnapshot[], excludedPaths: string[], partial: boolean): ProjectOutlineResult {
  const nodes: ProjectOutlineNode[] = [];
  const headings: { level: number; node: ProjectOutlineNode }[] = [];
  const visited = new Set<string>();
  const add = (node: ProjectOutlineNode) => (headings.at(-1)?.node.children ?? nodes).push(node);
  const heading = /^\s*\\(section|subsection)\*?\{([^}]+)\}/;
  const input = /^\s*\\input\{([^}]+)\}/;
  const visit = (path: string) => {
    const text = buffers.find((buffer) => buffer.path === path)?.text ?? files[path];
    if (text === undefined || excludedPaths.includes(path) || visited.has(path) || visited.size >= 128) {
      partial = true;
      return;
    }
    visited.add(path);
    const lines = text.split(/\r?\n/);
    if (path !== mainPath && !lines.some((line) => heading.test(line)))
      add({ name: path.split('/').at(-1)!, path, line: 1, column: 1, children: [], kind: "file" });
    for (const [index, line] of lines.entries()) {
      const section = heading.exec(line);
      if (section) {
        const level = section[1] === "section" ? 0 : 1;
        while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
        const node: ProjectOutlineNode = { name: section[2], path, line: index + 1, column: line.indexOf("\\") + 1, children: [], kind: "heading" };
        add(node);
        headings.push({ level, node });
        continue;
      }
      const included = input.exec(line)?.[1];
      if (included) visit(included.endsWith(".tex") ? included : `${included}.tex`);
    }
  };
  visit(mainPath);
  return { nodes, partial };
}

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
    case "project_outline":
      result = demoOutline(String(r.mainPath), (r.buffers ?? []) as CompletionBufferSnapshot[], (r.excludedPaths ?? []) as string[], Boolean(r.partial));
      break;
    case "project_completion_symbols": {
      const buffers = r.buffers as { path: string; version: number; text: string }[];
      const active = buffers.find((buffer) => buffer.path === r.activePath);
      const method = buffers.find((buffer) => buffer.path === "sections/method.tex")?.text ?? files["sections/method.tex"] ?? "";
      if (typeof r.commandName === "string") {
        const excluded = Array.isArray(r.excludedPaths) && r.excludedPaths.includes("sections/method.tex");
        const definitions = r.commandName === "fixtureexample" && !excluded
          ? method.split(/\r?\n/).flatMap((row, index) => {
              const declaration = /^\s*(\\newcommand\{\\fixtureexample\}.*)/.exec(row);
              return declaration ? [{
                path: "sections/method.tex", line: index + 1, column: row.indexOf("\\fixtureexample") + 1, preview: declaration[1],
              }] : [];
            }) : [];
        result = { symbols: [], definitions: definitions.slice(0, 8), activeVersion: active?.version, partial: !!r.partial || excluded || definitions.length > 8 };
        break;
      }
      result = {
        symbols: method.includes("\\newcommand{\\fixtureexample}") ? [{ name: "fixtureexample", kind: "command", signature: "\\fixtureexample{arg1}{arg2}", requiredArguments: 2, source: "sections/method.tex" }] : [],
        activeVersion: active?.version,
        partial: !!r.partial,
      };
      break;
    }
    case "pick_workspace":
    case "current_workspace":
    case "restore_last_workspace":
    case "complete_workspace_open":
      result = workspaceSnapshot();
      break;
    case "list_recent_workspaces":
      result = { workspaces: [{ path: workspace.rootPath, rootName: workspace.rootName }] };
      break;
    case "prepare_workspace_open":
      result = { token: "fixture-open", target: { rootName: workspace.rootName, rootPath: workspace.rootPath, requestedFile: null }, replacesCurrent: false, currentWorkspaceId: workspace.workspaceId, focusedElsewhere: false, windowLabel: null };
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
    case "prepare_figure_image": {
      const source = r.source as FigureImageSource;
      if (source.kind === "project") {
        if (!isFigureImageName(source.path)) fail("FIGURE_IMAGE_UNSUPPORTED", source.path);
        if (!Object.hasOwn(files, source.path)) fail("NOT_FOUND", source.path);
        result = { path: source.path, workspaceRevision: revision, imported: false };
        break;
      }

      if (!isFigureImageName(source.name)) fail("FIGURE_IMAGE_UNSUPPORTED", source.name);
      const existing = Object.keys(files).find((path) =>
        path.split("/").at(-1) === source.name && files[path] === source.dataBase64,
      );
      if (existing) {
        result = { path: existing, workspaceRevision: revision, imported: false };
        break;
      }
      const safeName = source.name.replace(/[\\/{}%#$&^~:*?"<>|\u0000-\u001f]/g, "-");
      const extension = safeName.slice(safeName.lastIndexOf("."));
      const stem = safeName.slice(0, -extension.length) || "image";
      if (Object.hasOwn(files, "figures")) fail("ALREADY_EXISTS", "figures");
      let path = `figures/${stem}${extension}`;
      for (let suffix = 2; Object.hasOwn(files, path) || directories.has(path); suffix++) {
        path = `figures/${stem}-${suffix}${extension}`;
      }
      directories.add("figures");
      files[path] = source.dataBase64;
      result = { path, workspaceRevision: ++revision, imported: true };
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
    case "zotero_search": {
      const terms = String(r.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
      const matches = zoteroFixtureItems.filter((item) =>
        (!r.collectionKey || r.collectionKey === item.collection) &&
        (!r.itemType || r.itemType === item.itemType) &&
        terms.every((term) => [item.title, item.creators, item.year, item.publication, item.doi]
          .join(" ").toLowerCase().includes(term)));
      if (r.sort === "title") matches.sort((a, b) => a.title.localeCompare(b.title));
      if (r.sort === "creator") matches.sort((a, b) => a.creators.localeCompare(b.creators));
      if (r.sort === "year") matches.sort((a, b) => b.year.localeCompare(a.year));
      const start = Number(r.start ?? 0);
      const end = start + Number(r.limit ?? 30);
      result = { items: matches.slice(start, end), total: matches.length, nextStart: end < matches.length ? end : null };
      break;
    }
    case "zotero_collections":
      result = { collections: zoteroFixtureCollections, total: zoteroFixtureCollections.length, nextStart: null };
      break;
    case "zotero_bibliographies":
      result = {
        paths: Object.keys(files).filter((path) => /\.bib$/i.test(path)).sort(),
        configuredPath: workspace.projectConfig.bibliographyFile,
        partial: false,
      };
      break;
    case "zotero_preview_import": {
      const { itemKey, bibliographyPath, createBibliography, citation, onCollision, newKey } =
        r as unknown as ZoteroPreviewInput;
      const item = zoteroFixtureItems.find((candidate) => candidate.key === itemKey) ??
        fail("ZOTERO_INVALID_RESPONSE", itemKey);
      const exists = Object.hasOwn(files, bibliographyPath);
      if (createBibliography === true && exists) fail("ALREADY_EXISTS", bibliographyPath);
      if (!createBibliography && !exists) fail("FILE_NOT_FOUND", bibliographyPath);
      const before = exists ? files[bibliographyPath] : "";
      const key = newKey && onCollision ? newKey : item.citeKey;
      const hasEntry = (candidate: string) => before.split("\n").some((line) => line.includes("{" + candidate + ","));
      if (onCollision !== "reuse" && hasEntry(key)) {
        let suffix = 2;
        while (hasEntry(item.citeKey + suffix)) suffix++;
        result = { changes: [], collision: { existingKey: key, suggestedKey: item.citeKey + suffix } };
        break;
      }
      const bibtex = onCollision === "reuse" ? undefined :
        ["@" + (item.itemType === "journalArticle" ? "article" : "book") + "{" + key + ",",
          "  title = {" + item.title + "},", "  author = {" + item.creators + "},",
          "  year = {" + item.year + "}", "}", ""].join("\n");
      const citationText = "\\" + (citation?.command ?? "cite") + "{" + key + "}";
      const changes: ReviewedChange[] = [];
      if (bibtex) changes.push({
        path: bibliographyPath, before,
        after: before + (before && !before.endsWith("\n") ? "\n" : "") + bibtex,
        expectedRevision: exists ? fingerprint(bibliographyPath) : "absent",
      });
      if (citation) {
        const content = files[citation.path];
        if (content === undefined || citation.revision !== fingerprint(citation.path))
          fail("EXTERNAL_CHANGE", citation.path);
        const rows = content.split("\n");
        const index = Math.min(rows.length - 1, Math.max(0, (citation.line ?? 1) - 1));
        const offset = Math.max(0, (citation.column ?? 1) - 1);
        rows[index] = rows[index].slice(0, offset) + citationText + rows[index].slice(offset);
        changes.push({ path: citation.path, before: content, after: rows.join("\n"), expectedRevision: citation.revision });
      }
      result = { changes, citationKey: key, citationText, bibtex };
      break;
    }
    case "apply_reviewed_changes": {
      const changes = r.changes as ReviewedChange[];
      for (const change of changes) {
        const actual = Object.hasOwn(files, change.path) ? fingerprint(change.path) : "absent";
        if (change.expectedRevision !== actual) fail("EXTERNAL_CHANGE", change.path);
      }
      for (const change of changes) files[change.path] = change.after;
      result = { workspaceRevision: ++revision };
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
      const next = r.config as ProjectConfig;
      const path = next.mainDocument;
      if (path && path !== workspace.projectConfig.mainDocument && (!isLaTeXSource(path) || !Object.hasOwn(files, path)))
        fail("MAIN_DOCUMENT_INVALID", path);
      workspace.projectConfig = next;
      revision++;
      result = projectSnapshot();
      break;
    }
    case "get_project_config":
      result = projectSnapshot();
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
