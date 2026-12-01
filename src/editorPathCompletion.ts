import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  insertCompletionText,
  pickedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { api, type TreeEntry } from "./bridge";
import type { LatexArgumentContext } from "./editorArgumentHints";
import { parentDirectory } from "./explorerPaths";
import { t, type Language } from "./i18n";
import type { LatexArgument } from "./latexCompletionCatalog";

type PathKind = NonNullable<LatexArgument["path"]>;

const pageSize = 500;
const pageLimit = 4;
const suggestionLimit = 100;
const pathLengthLimit = 1024;
const unsafePathText = /[\\\u0000-\u001f{}%#^~$:&|*<>"]/;
const graphicsExtensions = new Set(["pdf", "png", "jpg", "jpeg", "eps", "mps", "svg", "bmp", "gif", "webp"]);

function workspaceDirectory(base: string, prefix: string): string | null {
  if (prefix.startsWith("/") || unsafePathText.test(prefix)) return null;
  const parts = base ? base.split("/") : [];
  for (const part of prefix.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

function pathRange(context: CompletionContext, argument: LatexArgumentContext, kind: PathKind) {
  const { pos, state } = context;
  if (pos < argument.from || pos > argument.to || argument.to - argument.from > pathLengthLimit) return null;
  const value = state.sliceDoc(argument.from, argument.to);
  const caret = pos - argument.from;
  const start = kind === "bibliography" && caret > 0 ? value.lastIndexOf(",", caret - 1) + 1 : 0;
  const comma = kind === "bibliography" ? value.indexOf(",", caret) : -1;
  const segment = value.slice(start, comma < 0 ? undefined : comma);
  const from = Math.min(pos, argument.from + start + segment.length - segment.trimStart().length);
  const to = Math.max(pos, argument.from + start + segment.trimEnd().length);
  const typed = state.sliceDoc(from, pos);
  if (typed.startsWith("/") || unsafePathText.test(typed)) return null;

  const slash = typed.lastIndexOf("/") + 1;
  const suffix = state.sliceDoc(pos, to);
  if ((!typed && suffix.startsWith("/")) || unsafePathText.test(suffix)) return null;
  const followingSlash = suffix.indexOf("/");
  return {
    from: from + slash,
    to: followingSlash < 0 ? to : pos + followingSlash + 1,
    directory: typed.slice(0, slash),
    prefix: typed.slice(slash).toLowerCase(),
    foldersOnly: followingSlash >= 0 || kind === "directory",
  };
}

function fileName(name: string, kind: PathKind): string | undefined {
  if (kind === "file") return name;
  const extension = name.slice(name.lastIndexOf(".") + 1);
  switch (kind) {
    case "tex":
      return /\.(tex|ltx)$/i.test(name) ? name : undefined;
    case "include":
      return name.endsWith(".tex") ? name.slice(0, -4) : undefined;
    case "graphic":
      return name.includes(".") && graphicsExtensions.has(extension.toLowerCase()) ? name : undefined;
    case "bib":
      return /\.bib$/i.test(name) ? name : undefined;
    case "bibliography":
      return name.endsWith(".bib") ? name.slice(0, -4) : undefined;
  }
}

export async function completeLatexPath(
  context: CompletionContext,
  workspaceId: string,
  baseDirectory: string,
  argument: LatexArgumentContext,
  kind: PathKind,
  language: Language,
  isCurrent = () => true,
  activePath?: string,
): Promise<CompletionResult | null> {
  const range = pathRange(context, argument, kind);
  if (!range) return null;
  const command = argument.name.replace(/\*$/, "");
  const isImport = command === "import" || command === "subimport";
  const base = command === "subimport" && activePath ? parentDirectory(activePath) : baseDirectory;
  const importDirectory = isImport && argument.index === 1 ? argument.previousArguments[0]?.trim() : "";
  const importBase = workspaceDirectory(base, importDirectory ?? "");
  const directory = importBase === null ? null : workspaceDirectory(importBase, range.directory);
  if (directory === null) return null;

  let canceled = context.aborted;
  context.addEventListener("abort", () => { canceled = true; }, { onDocChange: true });
  const current = () => !canceled && isCurrent();
  const entries = new Map<string, { entry: TreeEntry; text: string }>();
  let cursor = 0;
  let revision: number | undefined;
  try {
    for (let pageIndex = 0; pageIndex < pageLimit && current(); pageIndex++) {
      const page = await api.listTree(workspaceId, directory, cursor, pageSize);
      if (!current() || (revision !== undefined && revision !== page.workspaceRevision)) return null;
      revision = page.workspaceRevision;
      for (const entry of page.entries) {
        const { name } = entry;
        if (!name || name.includes("/") || unsafePathText.test(name) ||
          (kind === "bibliography" && name.includes(",")) ||
          (name.startsWith(".") && !range.prefix.startsWith(".")) ||
          !name.toLowerCase().startsWith(range.prefix)) continue;
        const text = entry.kind === "directory" ? name + "/" : range.foldersOnly ? undefined : fileName(name, kind);
        if (text) entries.set(text, { entry, text });
      }
      if (page.nextCursor === null || page.nextCursor <= cursor || entries.size >= suggestionLimit) break;
      cursor = page.nextCursor;
    }
  } catch {
    return null;
  }
  if (!current() || !entries.size) return null;

  const collator = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
  const options: Completion[] = [...entries.values()]
    .sort((a, b) => Number(b.entry.kind === "directory") - Number(a.entry.kind === "directory")
      || collator.compare(a.entry.name, b.entry.name))
    .slice(0, suggestionLimit)
    .map(({ entry, text }) => ({
      label: text,
      detail: t(language, entry.kind === "directory" ? "completionPathFolder" : "completionPathFile"),
      type: entry.kind === "directory" ? "namespace" : "text",
      apply: (view, completion, from, to) => {
        if (!isCurrent()) return;
        view.dispatch({
          ...insertCompletionText(view.state, text, from, to),
          annotations: pickedCompletion.of(completion),
        });
        if (entry.kind === "directory") startCompletion(view);
      },
    }));
  return { from: range.from, to: range.to, options, filter: false };
}
