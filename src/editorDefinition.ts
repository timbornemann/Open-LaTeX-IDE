import { closeCompletion, completionStatus } from "@codemirror/autocomplete";
import { StateEffect, StateField, type Text } from "@codemirror/state";
import { closeHoverTooltip, EditorView, hoverTooltip, showTooltip, type Tooltip } from "@codemirror/view";
import { api, requestLsp, type ProjectCommandDefinition, type ProjectCompletionSnapshot } from "./bridge";
import { displayAppError } from "./errorMessages";
import { t, type Language } from "./i18n";
import type { LspPosition, LspRange } from "./lspActions";

type Command = { name: string; from: number; to: number };
type DefinitionResult = { definitions: ProjectCommandDefinition[]; partial: boolean; activeVersion: number };
type Navigate = (path: string, line: number, column: number, range?: LspRange) => void;

function commandAt(doc: Text, position: number, side = 0): Command | undefined {
  const row = doc.lineAt(position);
  if (row.length > 16_384) return;
  let adjacent: Command | undefined;
  // Consume control symbols too so a doubled backslash cannot begin a second command.
  for (const match of row.text.matchAll(/%|\\([A-Za-z@]+|.)/g)) {
    const from = row.from + match.index;
    if (match[0] === "%" || from > position || (from === position && side < 0)) break;
    const name = match[1];
    const to = from + match[0].length;
    if (!/^[A-Za-z@]{1,128}$/.test(name)) continue;
    if (position < to) return { name, from, to };
    if (position === to && side <= 0) adjacent = { name, from, to };
  }
  return adjacent;
}

function selectedCommand(view: EditorView): Command | undefined {
  const { doc, selection } = view.state;
  const { from, to } = selection.main;
  if (selection.ranges.length !== 1 || from === to) return;
  const command = commandAt(doc, from);
  if (command && from >= command.from && from <= command.from + 1 && to === command.to) return command;
}

function relativePath(path: unknown): path is string {
  return typeof path === "string" && !!path && path.length <= 1024 &&
    !path.includes(":") && !/^[\\/]/.test(path) && !path.split(/[\\/]/).includes("..");
}

function validPosition(position?: LspPosition): position is LspPosition {
  return !!position && Number.isSafeInteger(position.line) && position.line >= 0 &&
    Number.isSafeInteger(position.character) && position.character >= 0;
}

function definitionRange(start: LspPosition, end?: LspPosition): LspRange | undefined {
  if (validPosition(end) && (end.line > start.line ||
    (end.line === start.line && end.character > start.character))) return { start, end };
}

export function editorDefinitions({ workspaceId, path, latex, snapshot, version, language, navigate, report }: {
  workspaceId: string;
  path: string;
  latex: boolean;
  snapshot: (includeBuffers: boolean) => ProjectCompletionSnapshot | null;
  version: () => number | undefined;
  language: () => Language;
  navigate: Navigate;
  report: (message: string) => void;
}) {
  const setPreview = StateEffect.define<Tooltip | null>();
  const preview = StateField.define<Tooltip | null>({
    create: () => null,
    update(previous, transaction) {
      const replacement = transaction.effects.find((effect) => effect.is(setPreview));
      return replacement ? replacement.value : transaction.docChanged || transaction.selection ? null : previous;
    },
    provide: (field) => showTooltip.from(field),
  });

  let lookupPending: { name: string; scope: string; promise: Promise<DefinitionResult> } | null = null;
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  let explicitRequest: AbortController | undefined;

  function lookup(name: string, current: ProjectCompletionSnapshot) {
    if (lookupPending?.name === name && lookupPending.scope === current.scope) return lookupPending.promise;
    const request = {
      name, scope: current.scope, promise: api.projectCommandDefinitions(current, name),
    };
    lookupPending = request;
    void request.promise.finally(() => { if (lookupPending === request) lookupPending = null; }).catch(() => {});
    return request.promise;
  }

  async function matches(command: Command, current: ProjectCompletionSnapshot) {
    const result = await lookup(command.name, current);
    if (result.activeVersion !== current.activeVersion) return null;
    const definitions = Array.isArray(result.definitions) ? result.definitions.filter((item) =>
      item && relativePath(item.path) && Number.isSafeInteger(item.line) && item.line > 0 &&
      Number.isSafeInteger(item.column) && item.column > 0 && typeof item.preview === "string").slice(0, 8) : [];
    return { ...result, definitions };
  }

  function jump(command: Command, target: ProjectCommandDefinition) {
    const start = { line: target.line - 1, character: target.column - 1 };
    const end = { line: start.line, character: start.character + command.name.length + 1 };
    navigate(target.path, target.line, target.column, { start, end });
  }

  function dismiss(view: EditorView) {
    view.dispatch({ effects: [setPreview.of(null), closeHoverTooltip(hover)] });
  }

  function popup(command: Command, result: DefinitionResult, isCurrent: () => boolean, focus: boolean): Tooltip {
    return {
      pos: command.from,
      end: command.to,
      create(view) {
        const document = view.dom.ownerDocument;
        const dom = document.createElement("section");
        dom.className = "cm-command-definition";
        dom.setAttribute("aria-label", t(language(), "commandDefinition"));
        const name = document.createElement("code");
        name.className = "cm-command-definition-name";
        name.textContent = "\\" + command.name;
        dom.append(name);
        for (const target of result.definitions) {
          const entry = document.createElement("div");
          entry.className = "cm-command-definition-entry";
          const link = document.createElement("button");
          link.type = "button";
          link.className = "button button-quiet cm-command-definition-link";
          link.textContent = `${target.path}:${target.line}`;
          link.title = t(language(), "definition");
          link.setAttribute("aria-label", `${t(language(), "definition")} · ${link.textContent}`);
          link.addEventListener("click", () => {
            if (!isCurrent()) return;
            dismiss(view);
            jump(command, target);
          });
          entry.append(link);
          if (target.preview) {
            const excerpt = document.createElement("pre");
            excerpt.textContent = target.preview;
            entry.append(excerpt);
          }
          dom.append(entry);
        }
        if (result.partial) {
          const note = document.createElement("small");
          note.textContent = t(language(), "completionPartial");
          dom.append(note);
        }
        dom.addEventListener("keydown", (event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          dismiss(view);
          view.focus();
        });
        return {
          dom,
          mount: focus ? () => queueMicrotask(() => {
            if (dom.isConnected && isCurrent()) dom.querySelector("button")?.focus();
          }) : undefined,
        };
      },
    };
  }

  function currentScope(view: EditorView, current: ProjectCompletionSnapshot) {
    const { doc } = view.state;
    return () => view.dom.isConnected && view.state.doc === doc && snapshot(false)?.scope === current.scope;
  }

  const hover = hoverTooltip(async (view, position, side) => {
    if (!latex || view.composing || completionStatus(view.state) || view.state.field(preview)) return null;
    const command = commandAt(view.state.doc, position, side);
    if (!command) return null;
    const current = snapshot(true);
    if (!current) return null;
    const isCurrent = currentScope(view, current);
    try {
      const result = await matches(command, current);
      return result?.definitions.length && isCurrent() && !view.state.field(preview)
        ? popup(command, result, isCurrent, false) : null;
    } catch {
      return null;
    }
  }, { hoverTime: 450, hideOnChange: true });

  async function previewSelection(view: EditorView, command: Command) {
    if (!view.hasFocus || view.composing || completionStatus(view.state) || view.state.field(preview)) return;
    const current = snapshot(true);
    if (!current) return;
    const inScope = currentScope(view, current);
    const selection = view.state.selection;
    const isCurrent = () => inScope() && view.state.selection.eq(selection);
    try {
      const result = await matches(command, current);
      if (result?.definitions.length && isCurrent() && view.hasFocus && !view.state.field(preview)) {
        view.dispatch({ effects: [setPreview.of(popup(command, result, isCurrent, false)), closeHoverTooltip(hover)] });
      }
    } catch {
      // Passive previews stay quiet when the index is busy or unavailable.
    }
  }

  function cancel() {
    clearTimeout(selectionTimer);
    explicitRequest?.abort();
  }

  function invalidate(view: EditorView) {
    cancel();
    dismiss(view);
  }

  async function open(view: EditorView, position: number, showPreview = false) {
    invalidate(view);
    closeCompletion(view);
    const request = new AbortController();
    explicitRequest = request;
    const { doc, selection } = view.state;
    const positionVersion = version();
    const command = latex ? commandAt(doc, position) : undefined;
    const current = command ? snapshot(true) : null;
    const inScope = current ? currentScope(view, current) : () => true;
    const isCurrent = () => !request.signal.aborted && view.dom.isConnected &&
      view.state.doc === doc && view.state.selection.eq(selection) && version() === positionVersion && inScope();
    try {
      if (command && current) {
        const result = await matches(command, current).catch(() => null);
        if (!isCurrent()) return;
        if (result?.definitions.length) {
          if (!showPreview && result.definitions.length === 1) jump(command, result.definitions[0]);
          else view.dispatch({ effects: setPreview.of(popup(command, result, isCurrent, true)) });
          return;
        }
      }
      if (!isCurrent()) return;
      if (showPreview) {
        report(t(language(), "commandDefinitionNotFound"));
        view.focus();
        return;
      }
      const row = doc.lineAt(position);
      type Location = { path?: string; uri?: string; range?: Partial<LspRange> };
      const response = await requestLsp<Location | Location[] | null>(workspaceId, "texlab", "textDocument/definition", path, {
        textDocument: { uri: "" },
        position: { line: row.number - 1, character: position - row.from },
      }, positionVersion, request.signal);
      if (!isCurrent()) return;
      for (const target of Array.isArray(response) ? response : response ? [response] : []) {
        const targetPath = target?.path ?? target?.uri;
        const start = target?.range?.start;
        if (relativePath(targetPath) && validPosition(start)) {
          navigate(targetPath, start.line + 1, start.character + 1, definitionRange(start, target.range?.end));
          return;
        }
      }
      report(t(language(), "commandDefinitionNotFound"));
    } catch (error) {
      if (isCurrent()) report(displayAppError(error, language(), "commandDefinitionNotFound"));
    }
  }

  return {
    open,
    invalidate,
    cancel,
    canPreview: (view: EditorView, position: number) => latex && !!commandAt(view.state.doc, position),
    extension: [preview, hover, EditorView.updateListener.of((update) => {
      if (update.focusChanged && !update.view.hasFocus && update.state.field(preview)) {
        const { view } = update;
        queueMicrotask(() => {
          if (view.dom.isConnected && !view.dom.contains(view.dom.ownerDocument.activeElement)) dismiss(view);
        });
      }
      if (!update.selectionSet && !update.docChanged) return;
      cancel();
      if (!latex || update.docChanged || !update.view.hasFocus) return;
      const command = selectedCommand(update.view);
      if (command) selectionTimer = setTimeout(() => void previewSelection(update.view, command), 180);
    }), EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.key !== "Escape" || (!view.state.field(preview) && !view.state.field(hover.active).length)) return false;
        invalidate(view);
        return true;
      },
    })],
  };
}

export const editorDefinitionTheme = EditorView.theme({
  ".cm-command-definition": {
    display: "grid", gap: "var(--space-2)",
    maxWidth: "min(30rem, calc(100vw - var(--space-4)))", maxHeight: "min(20rem, 45vh)",
    overflow: "auto", padding: "var(--space-2)", backgroundColor: "var(--surfaceRaised)", color: "var(--text)",
  },
  ".cm-command-definition-name": { fontFamily: "var(--font-mono)", fontWeight: "bold", overflowWrap: "anywhere" },
  ".cm-command-definition-entry": { display: "grid", gap: "var(--space-1)", minWidth: "0" },
  ".cm-command-definition-entry + .cm-command-definition-entry": { borderTop: "1px solid var(--border)", paddingTop: "var(--space-1)" },
  ".cm-command-definition-link": {
    justifySelf: "start", maxWidth: "100%", display: "block", minHeight: "var(--control-height)",
    paddingInline: "var(--space-1)", overflow: "hidden", textOverflow: "ellipsis", fontFamily: "var(--font-mono)",
  },
  ".cm-command-definition-link:hover, .cm-command-definition-link:focus-visible": {
    backgroundColor: "var(--selection)", boxShadow: "inset 0 0 0 1px var(--accent)",
  },
  ".cm-command-definition pre": {
    margin: "0", padding: "var(--space-2)", backgroundColor: "var(--surface)", borderRadius: "var(--radius)",
    fontFamily: "var(--font-mono)", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
  },
  ".cm-command-definition small": { color: "var(--textMuted)" },
});
