import {
  autocompletion,
  CompletionContext,
  currentCompletions,
  nextSnippetField,
  snippet,
} from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, type TreeEntry } from "../bridge";
import { latexArgumentContext } from "../editorArgumentHints";
import { completeLatexPath } from "../editorPathCompletion";

type PathKind = Parameters<typeof completeLatexPath>[4];
const views: EditorView[] = [];
const rangeMethods = {
  getClientRects: () => [],
  getBoundingClientRect: () => new DOMRect(),
};
const rangeMethodNames = Object.keys(rangeMethods) as (keyof typeof rangeMethods)[];
const originalRangeMethods = Object.getOwnPropertyDescriptors(Range.prototype);

beforeEach(() => {
  for (const name of rangeMethodNames) {
    Object.defineProperty(Range.prototype, name, { configurable: true, value: rangeMethods[name] });
  }
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  for (const name of rangeMethodNames) {
    const original = originalRangeMethods[name];
    if (original) Object.defineProperty(Range.prototype, name, original);
    else delete (Range.prototype as Partial<Range>)[name];
  }
  vi.restoreAllMocks();
});

function entry(path: string, kind: TreeEntry["kind"] = "file"): TreeEntry {
  return { path, name: path.split("/").at(-1)!, kind };
}

function complete(marked: string, kind: PathKind, options?: {
  base?: string;
  activePath?: string;
  isCurrent?: () => boolean;
  view?: EditorView;
}): ReturnType<typeof completeLatexPath> {
  const pos = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = options?.view?.state ?? EditorState.create({ doc, selection: { anchor: pos } });
  const argument = latexArgumentContext(state, pos);
  if (!argument || argument.argument.path !== kind) throw new Error("Missing file argument");
  return completeLatexPath(new CompletionContext(state, pos, false), "project", options?.base ?? "",
    argument, kind, "en", options?.isCurrent, options?.activePath);
}

it("queries the main directory and uses a case-insensitive prefix with folders first", async () => {
  const listTree = vi.spyOn(api, "listTree").mockResolvedValue({
    entries: [
      entry("paper/part2.tex"), entry("paper/part1.tex"), entry("paper/Parts", "directory"),
      entry("paper/parts.pdf"), entry("paper/prelude.tex"),
    ],
    nextCursor: null,
    workspaceRevision: 7,
  });
  const result = await complete("\\input{paR|}", "tex", { base: "paper" });

  expect(listTree).toHaveBeenCalledWith("project", "paper", 0, 500);
  expect(result?.options.map((option) => option.label)).toEqual(["Parts/", "part1.tex", "part2.tex"]);
});

it("uses the nested project directory but replaces only the unfinished file name", async () => {
  const listTree = vi.spyOn(api, "listTree").mockResolvedValue({
    entries: [entry("chapters/Größe.tex")],
    nextCursor: null,
    workspaceRevision: 7,
  });
  const marked = "\\input{ ../chapters/gr|old.tex }";
  const view = new EditorView({ state: EditorState.create({ doc: marked.replace("|", ""), selection: { anchor: marked.indexOf("|") } }) });
  views.push(view);
  const result = (await complete(marked, "tex", { base: "paper", view }))!;
  const option = result.options[0];
  if (typeof option.apply !== "function") throw new Error("Missing file application");
  option.apply(view, option, result.from, result.to!);

  expect(listTree).toHaveBeenCalledWith("project", "chapters", 0, 500);
  expect(view.state.doc.toString()).toBe("\\input{ ../chapters/Größe.tex }");
  expect(view.state.sliceDoc(view.state.selection.main.head)).toBe(" }");
});

it("preserves the rest of the path when completing an intermediate folder", async () => {
  vi.spyOn(api, "listTree").mockResolvedValue({
    entries: [entry("chapters/nested", "directory"), entry("chapters/chapter.tex")],
    nextCursor: null,
    workspaceRevision: 7,
  });
  const marked = "\\input{chapters/n|est/chapter.tex}";
  const doc = marked.replace("|", "");
  const result = await complete(marked, "tex");

  expect(result?.options.map((option) => option.label)).toEqual(["nested/"]);
  expect(doc.slice(0, result?.from)).toBe("\\input{chapters/");
  expect(doc.slice(result?.to)).toBe("chapter.tex}");
});

it("filters image and bibliography extensions and leaves adjacent bibliography keys intact", async () => {
  vi.spyOn(api, "listTree").mockResolvedValue({
    entries: [entry("plots.png"), entry("plot.tex"), entry("project.bib")],
    nextCursor: null,
    workspaceRevision: 7,
  });
  expect((await complete("\\includegraphics[scale=1]{p|}", "graphic"))?.options.map((item) => item.label)).toEqual(["plots.png"]);
  expect((await complete("\\addbibresource{pr|}", "bib"))?.options.map((item) => item.label)).toEqual(["project.bib"]);
  expect((await complete("\\include{pl|}", "include"))?.options.map((item) => item.label)).toEqual(["plot"]);

  const marked = "\\bibliography{base, pr|evious, more}";
  const result = (await complete(marked, "bibliography"))!;
  const doc = marked.replace("|", "");
  expect(doc.slice(0, result.from)).toBe("\\bibliography{base, ");
  expect(result.options[0].label).toBe("project");
  expect(doc.slice(result.to)).toBe(", more}");
});

it("uses the first import argument as the directory for the second", async () => {
  const listTree = vi.spyOn(api, "listTree").mockResolvedValue({
    entries: [entry("part.tex")],
    nextCursor: null,
    workspaceRevision: 7,
  });

  await complete("\\import{chapters/}{pa|}", "tex", { base: "paper" });
  await complete("\\subimport*{parts/}{pa|}", "tex", { base: "paper", activePath: "paper/chapters/section.tex" });

  expect(listTree.mock.calls).toEqual([
    ["project", "paper/chapters", 0, 500],
    ["project", "paper/chapters/parts", 0, 500],
  ]);
});

it("does not query absolute, dynamic, or escaping directories", async () => {
  const listTree = vi.spyOn(api, "listTree");
  await expect(complete("\\input{../../|}", "tex", { base: "paper" })).resolves.toBeNull();
  await expect(complete("\\input{/tmp/|}", "tex")).resolves.toBeNull();
  await expect(complete("\\input{|/tmp/file}", "tex")).resolves.toBeNull();
  await expect(complete("\\input{C:/|}", "tex")).resolves.toBeNull();
  await expect(complete("\\input{\\dir/|}", "tex")).resolves.toBeNull();
  expect(listTree).not.toHaveBeenCalled();
});

it("follows directory pages without mixing revisions", async () => {
  const listTree = vi.spyOn(api, "listTree")
    .mockResolvedValueOnce({ entries: [entry("unrelated.tex")], nextCursor: 500, workspaceRevision: 7 })
    .mockResolvedValueOnce({ entries: [entry("summary.tex")], nextCursor: null, workspaceRevision: 7 });

  expect((await complete("\\input{sum|}", "tex"))?.options.map((item) => item.label)).toEqual(["summary.tex"]);
  expect(listTree).toHaveBeenLastCalledWith("project", "", 500, 500);

  listTree
    .mockResolvedValueOnce({ entries: [entry("summary1.tex")], nextCursor: 500, workspaceRevision: 7 })
    .mockResolvedValueOnce({ entries: [entry("summary2.tex")], nextCursor: null, workspaceRevision: 8 });
  await expect(complete("\\input{sum|}", "tex")).resolves.toBeNull();
});

it("discards a pending list if the editor scope changes", async () => {
  let resolve: (page: Awaited<ReturnType<typeof api.listTree>>) => void = () => { throw new Error("No request"); };
  const listTree = vi.spyOn(api, "listTree").mockImplementation(() => new Promise((done) => { resolve = done; }));
  let current = true;
  const pending = complete("\\input{|}", "tex", { isCurrent: () => current });

  current = false;
  resolve({ entries: [entry("document.tex")], nextCursor: 500, workspaceRevision: 1 });
  await expect(pending).resolves.toBeNull();
  expect(listTree).toHaveBeenCalledTimes(1);
});

it("continues inside a folder, inserts the file, and keeps the snippet's Tab stop", async () => {
  vi.spyOn(api, "listTree").mockImplementation(async (_workspaceId, directory) => ({
    entries: directory ? [entry("chapters/chapter.tex")] : [entry("chapters", "directory")],
    nextCursor: null,
    workspaceRevision: 7,
  }));
  const view = new EditorView({
    state: EditorState.create({ extensions: autocompletion({
      override: [(context) => {
        const doc = context.state.doc.toString();
        return complete(doc.slice(0, context.pos) + "|" + doc.slice(context.pos), "tex", { view: context.view });
      }],
    }) }),
  });
  views.push(view);
  snippet("\\input{${1}}${0}")(view, null, 0, 0);

  const initial = (await complete("\\input{|}", "tex", { view }))!;
  const folder = initial.options[0];
  if (typeof folder.apply !== "function") throw new Error("Missing folder application");
  folder.apply(view, folder, initial.from, initial.to!);

  await waitFor(() => expect(currentCompletions(view.state).map((item) => item.label)).toEqual(["chapter.tex"]));
  const nested = (await complete("\\input{chapters/|}", "tex", { view }))!;
  const file = nested.options[0];
  if (typeof file.apply !== "function") throw new Error("Missing file application");
  file.apply(view, file, nested.from, nested.to!);
  expect(view.state.doc.toString()).toBe("\\input{chapters/chapter.tex}");
  expect(view.state.selection.main.head).toBe(view.state.doc.length - 1);
  expect(nextSnippetField(view)).toBe(true);
  expect(view.state.selection.main.head).toBe(view.state.doc.length);
});
