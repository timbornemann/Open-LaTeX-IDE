import { useEffect, useRef } from "react";
import { EditorSelection, EditorState, Compartment, Transaction } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  syntaxHighlighting,
  HighlightStyle,
  StreamLanguage,
} from "@codemirror/language";
import {
  autocompletion,
  completionKeymap,
  completionStatus,
  closeCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { tags } from "@lezer/highlight";
import type { Diagnostic, ProjectCompletionSnapshot, ReviewedChange } from "./bridge";
import { editorAppearance } from "./editorAppearance";
import { EditorDocumentHistory, programmaticSourceEdit, sourceChanges } from "./editorHistory";
import { editorContextHandlers, EditorContextMenu } from "./EditorContextMenu";
import { openEditorFind, openEditorReplace, useEditorSearch } from "./EditorSearch";
import { useEditorQuickFixes } from "./editorQuickFixes";
import { editorCompletions } from "./editorCompletion";
import { editorCompletionDetailsTheme } from "./editorCompletionDetails";
import { editorArgumentHints } from "./editorArgumentHints";
import { editorDefinitions, editorDefinitionTheme } from "./editorDefinition";
import { editorFigureDrop, type FigureDrop } from "./editorFigureDrop";
import type { LspRange } from "./lspActions";
import { t, type Language } from "./i18n";
import { mapEditorDiagnostics } from "./editorDiagnostics";
import { wrapMathInsertion } from "./mathInsertion";
import { codeMirrorShortcut, defaultKeybindings } from "./keybindings";
import { revealSourceNavigation, sourceNavigationExtension, type SourceNavigation } from "./sourceNavigation";
import { sourceLanguage } from "./sourceLanguage";

const latexMode = StreamLanguage.define({
  startState: () => ({ math: false }),
  token(stream, state) {
    if (stream.match("%")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("\\\\")) return null;
    if (stream.match(/\\(?:begin|end)\{[^}]*\}/)) return "keyword";
    if (
      stream.match(
        /\\(?:input|include|includegraphics|bibliography|addbibresource)\{[^}]*\}/,
      )
    )
      return "link";
    if (stream.match(/\\[A-Za-z@]+\*?/)) return "variableName";
    if (stream.match("$")) {
      state.math = !state.math;
      return "number";
    }
    if (state.math) {
      while (!stream.eol() && !stream.match("$", false)) stream.next();
      return "number";
    }
    stream.next();
    return null;
  },
});
const bibMode = StreamLanguage.define({
  startState: () => ({}),
  token(stream) {
    if (stream.match(/@[a-zA-Z]+/)) return "keyword";
    if (stream.match(/\b[a-zA-Z]+(?=\s*=)/)) return "variableName";
    if (stream.match("%")) {
      stream.skipToEnd();
      return "comment";
    }
    stream.next();
    return null;
  },
});
const syntaxStyle = HighlightStyle.define([
  { tag: tags.variableName, color: "var(--syntax-command)" },
  { tag: tags.keyword, color: "var(--syntax-environment)" },
  { tag: tags.number, color: "var(--syntax-math)" },
  { tag: tags.comment, color: "var(--syntax-comment)" },
  { tag: tags.link, color: "var(--syntax-path)" },
]);
const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--surface)",
    color: "var(--text)",
    fontSize: "var(--editor-font-size, 14px)",
  },
  ".cm-content": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.58",
    caretColor: "var(--text)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--surface)",
    color: "var(--textMuted)",
    border: "none",
  },
  ".cm-focused": { outline: "none" },
  ".cm-tooltip": { backgroundColor: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" },
  ".cm-tooltip-autocomplete > ul > li": { color: "var(--text)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "var(--onAccent)" },
  ".cm-completionDetail, .cm-completionIcon": { color: "var(--textMuted)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionDetail, .cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionIcon": { color: "var(--onAccent)" },
  ".cm-completionInfo": { backgroundColor: "var(--surfaceRaised)", color: "var(--text)", border: "1px solid var(--border)" },
  ".cm-snippetField": { backgroundColor: "var(--selection)", outline: "1px solid var(--accent)" },
  ".cm-snippetFieldPosition": { borderLeftColor: "var(--accent)" },
});
function formattedCompletionCursor(previous: string, next: string, cursor: number): number | undefined {
  const line = previous.slice(previous.lastIndexOf("\n", cursor - 1) + 1, cursor);
  const prefix = /\\(?:(?:begin|end)\{[A-Za-z@*_-]*|[A-Za-z@]*)$/.exec(line)?.[0];
  if (!prefix) return undefined;

  // Follow the command past indentation and line wrapping only while the source agrees.
  let mapped = 0;
  for (let position = 0; position < cursor; position++) {
    if (/\s/.test(previous[position])) continue;
    while (mapped < next.length && /\s/.test(next[mapped])) mapped++;
    if (previous[position] !== next[mapped]) return undefined;
    mapped++;
  }
  return next.endsWith(prefix, mapped) ? mapped : undefined;
}

export type EditorSearchRequest = { path: string; kind: "find" | "replace"; id: number };

export function Editor({
  workspaceId,
  path,
  value,
  documentHistory,
  formattedSaveVersion,
  onChange,
  onCompositionChange,
  onSave,
  onCursor,
  onSelection,
  diagnostics,
  getLspVersion,
  documentDirty,
  onReview,
  onForward,
  onDefinition,
  onError = () => {},
  keybindings = {},
  navigation,
  insertion,
  searchRequest,
  onSearchRequestHandled,
  completionSnapshot,
  completionContextKey,
  figureDrop,
  language = "en",
  lineWrapping = true,
}: {
  workspaceId: string;
  path: string;
  completionSnapshot?: (path: string, includeBuffers?: boolean) => ProjectCompletionSnapshot | null;
  completionContextKey?: string;
  figureDrop?: FigureDrop;
  language?: Language;
  lineWrapping?: boolean;
  value: string;
  documentHistory?: EditorDocumentHistory;
  formattedSaveVersion?: number;
  onChange: (text: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  onSave: () => void;
  onCursor: (line: number, column: number) => void;
  onSelection?: (text: string) => void;
  diagnostics: Diagnostic[];
  getLspVersion?: () => number | undefined;
  documentDirty?: boolean;
  onReview?: (changes: ReviewedChange[], title: string) => void;
  onForward: (line: number, column: number) => void;
  onDefinition: (path: string, line: number, column: number, range?: LspRange) => void;
  onError?: (message: string) => void;
  keybindings?: Record<string, string>;
  navigation?: SourceNavigation | null;
  insertion?: { path: string; text: string; id: number } | null;
  searchRequest?: EditorSearchRequest | null;
  onSearchRequestHandled?: (id: number) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const historyBinding = useRef<{ supplied?: EditorDocumentHistory; history: EditorDocumentHistory; detach: () => void } | null>(null);
  const appliedFormatVersion = useRef(formattedSaveVersion);
  const valueRef = useRef(value);
  valueRef.current = value;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const compositionRef = useRef(onCompositionChange);
  compositionRef.current = onCompositionChange;
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const cursorRef = useRef(onCursor);
  cursorRef.current = onCursor;
  const selectionRef = useRef(onSelection);
  selectionRef.current = onSelection;
  const forwardRef = useRef(onForward);
  forwardRef.current = onForward;
  const definitionRef = useRef(onDefinition);
  definitionRef.current = onDefinition;
  const definitions = useRef<ReturnType<typeof editorDefinitions> | null>(null);
  const lspVersionRef = useRef(getLspVersion);
  lspVersionRef.current = getLspVersion;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const completionRef = useRef(completionSnapshot);
  completionRef.current = completionSnapshot;
  const figureDropRef = useRef(figureDrop);
  figureDropRef.current = figureDrop;
  const languageRef = useRef(language);
  languageRef.current = language;
  const languageMode = useRef(new Compartment());
  const argumentHints = useRef(new Compartment());
  const keyboard = useRef(new Compartment());
  const accessibility = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const editorLabel = t(language, "editorSource").replace("{path}", path);
  const search = useEditorSearch(language);
  const quickFix = useEditorQuickFixes({
    workspaceId, path, language, diagnostics, getVersion: getLspVersion, documentDirty, onReview, onError,
  });
  const documentLanguage = sourceLanguage(path);
  const isBib = documentLanguage === "bibtex";
  const isLatex = documentLanguage === "latex";
  function forwardAt(editor: EditorView, position: number) {
    const row = editor.state.doc.lineAt(position);
    forwardRef.current(row.number, position - row.from + 1);
  }
  function definitionAt(editor: EditorView, position: number) {
    void definitions.current?.open(editor, position);
  }
  function editorKeymap(bindings: Record<string, string>) {
    return keymap.of([
      {
        key: codeMirrorShortcut(bindings.save ?? defaultKeybindings.save),
        run: () => {
          saveRef.current();
          return true;
        },
      },
      {
        key: codeMirrorShortcut(bindings.forward ?? defaultKeybindings.forward),
        run: (view) => {
          forwardAt(view, view.state.selection.main.head);
          return true;
        },
      },
      {
        key: codeMirrorShortcut(
          bindings.definition ?? defaultKeybindings.definition,
        ),
        run: (view) => {
          definitionAt(view, view.state.selection.main.head);
          return true;
        },
      },
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
      ...completionKeymap,
    ]);
  }
  useEffect(() => {
    if (!host.current) return;
    const history = documentHistory ?? new EditorDocumentHistory();
    const definition = editorDefinitions({
      workspaceId, path, latex: isLatex,
      snapshot: (includeBuffers) => completionRef.current?.(path, includeBuffers) ?? null,
      version: () => lspVersionRef.current?.(), language: () => languageRef.current,
      navigate: (...location) => definitionRef.current(...location),
      report: (message) => errorRef.current(message),
    });
    definitions.current = definition;
    const acceptsFigures = /\.(?:tex|ltx)$/i.test(path);
    let composing = false;
    let notifyComposition = compositionRef.current;
    function setComposing(next: boolean) {
      if (composing === next) return;
      if (next) notifyComposition = compositionRef.current;
      composing = next;
      notifyComposition?.(next);
    }
    const editor = new EditorView({
      parent: host.current,
      state: history.createState(valueRef.current, [
          EditorState.allowMultipleSelections.of(true),
          lineNumbers(),
          wrapping.current.of(lineWrapping ? EditorView.lineWrapping : []),
          sourceNavigationExtension,
          editorAppearance,
          bracketMatching(),
          search.extension,
          definition.extension,
          editorDefinitionTheme,
          editorContextHandlers((request) => {
            definition.invalidate(request.view);
            quickFix.open(request);
          }),
          EditorView.domEventObservers({
            compositionstart: () => setComposing(true),
            compositionend: () => setComposing(false),
          }),
          lintGutter(),
          editorCompletionDetailsTheme,
          editorFigureDrop(() => acceptsFigures ? figureDropRef.current : undefined),
          argumentHints.current.of(isLatex ? editorArgumentHints(language) : []),
          autocompletion({
            override: isLatex || isBib
              ? [editorCompletions(workspaceId, path, (name, include) => completionRef.current?.(name, include) ?? null, () => languageRef.current)]
              : [],
          }),
          syntaxHighlighting(syntaxStyle),
          editorTheme,
          accessibility.current.of(EditorView.contentAttributes.of({ "aria-label": editorLabel })),
          languageMode.current.of(isBib ? bibMode : isLatex ? latexMode : []),
          keyboard.current.of(editorKeymap(keybindings)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              historyBinding.current?.history.observe(update);
              quickFix.dismiss();
              if (!update.transactions.some((transaction) => transaction.annotation(programmaticSourceEdit)))
                changeRef.current(update.state.doc.toString());
            }
            if (update.view.hasFocus && (update.selectionSet || update.docChanged || update.focusChanged)) {
              const pos = update.state.doc.lineAt(
                update.state.selection.main.head,
              );
              cursorRef.current(
                pos.number,
                update.state.selection.main.head - pos.from + 1,
              );
              const selection = update.state.selection.main;
              selectionRef.current?.(
                update.state.doc.sliceString(selection.from, selection.to),
              );
            }
          }),
      ]),
    });
    historyBinding.current = { supplied: documentHistory, history, detach: history.attach(editor) };
    view.current = editor;
    return () => {
      historyBinding.current?.detach();
      historyBinding.current = null;
      definition.cancel();
      definitions.current = null;
      setComposing(false);
      editor.destroy();
      view.current = null;
    };
  }, [workspaceId, path]);
  useEffect(() => {
    const editor = view.current;
    const current = historyBinding.current;
    if (!editor || !current || current.supplied === documentHistory) return;
    const history = documentHistory ?? new EditorDocumentHistory();
    current.detach();
    history.install(editor, valueRef.current);
    historyBinding.current = { supplied: documentHistory, history, detach: history.attach(editor) };
  }, [documentHistory]);
  useEffect(() => {
    const editor = view.current;
    if (editor)
      editor.dispatch({
        effects: keyboard.current.reconfigure(editorKeymap(keybindings)),
      });
  }, [keybindings, path, workspaceId]);
  useEffect(() => {
    view.current?.dispatch({
      effects: accessibility.current.reconfigure(EditorView.contentAttributes.of({ "aria-label": editorLabel })),
    });
  }, [editorLabel]);
  useEffect(() => {
    view.current?.dispatch({
      effects: wrapping.current.reconfigure(lineWrapping ? EditorView.lineWrapping : []),
    });
  }, [lineWrapping]);
  useEffect(() => {
    view.current?.dispatch({
      effects: argumentHints.current.reconfigure(isLatex ? editorArgumentHints(language) : []),
    });
  }, [isLatex, language]);
  useEffect(() => {
    const editor = view.current;
    if (editor) {
      closeCompletion(editor);
      definitions.current?.invalidate(editor);
    }
  }, [completionContextKey]);
  useEffect(() => {
    const editor = view.current;
    const formatted = formattedSaveVersion !== undefined && formattedSaveVersion !== appliedFormatVersion.current;
    appliedFormatVersion.current = formattedSaveVersion;
    if (!editor) return;
    const previous = editor.state.doc.toString();
    if (previous !== value) {
      const next = editor.state.toText(value).toString();
      if (previous === next) return;
      const changes = sourceChanges(editor.state, previous, next);
      let selection: EditorSelection | undefined;
      if (formatted && completionStatus(editor.state)) {
        const current = editor.state.selection;
        const mapped = editor.hasFocus && current.main.empty
          ? formattedCompletionCursor(previous, next, current.main.head)
          : undefined;
        if (mapped !== undefined) selection = current.map(changes).replaceRange(EditorSelection.cursor(mapped));
        // TexLab edits use coordinates from the original document. Request fresh edits.
        closeCompletion(editor);
      }
      editor.dispatch({
        changes,
        selection,
        annotations: [programmaticSourceEdit.of(true), Transaction.addToHistory.of(false)],
      });
      if (selection) startCompletion(editor);
    }
  }, [value, formattedSaveVersion, documentHistory]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    editor.dispatch(
      setDiagnostics(
        editor.state,
        mapEditorDiagnostics(editor.state.doc, path, diagnostics),
      ),
    );
  }, [diagnostics, value, path, documentHistory]);
  useEffect(() => {
    const editor = view.current;
    if (editor) revealSourceNavigation(editor, navigation?.path === path ? navigation : null);
  }, [navigation?.id, navigation?.path, path, workspaceId]);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !searchRequest || searchRequest.path !== path) return;
    (searchRequest.kind === "replace" ? openEditorReplace : openEditorFind)(editor);
    onSearchRequestHandled?.(searchRequest.id);
  }, [searchRequest, path, onSearchRequestHandled]);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !insertion || insertion.path !== path) return;
    const selection = editor.state.selection.main;
    const selected = editor.state.doc.sliceString(selection.from, selection.to);
    const before = editor.state.doc.sliceString(0, selection.from);
    const latex = wrapMathInsertion(insertion.text, selected, before);
    editor.dispatch({
      changes: { from: selection.from, to: selection.to, insert: latex },
      selection: { anchor: selection.from + latex.length },
    });
    editor.focus();
  }, [insertion?.id, insertion?.path, path]);
  return (
    <div className="editor-host" ref={host} aria-label={`Editor ${path}`}>
      {search.panel}
      {quickFix.request && (
        <EditorContextMenu
          language={language}
          request={quickFix.request}
          quickFixes={quickFix.quickFixes}
          onFind={(editor, replace) => (replace ? openEditorReplace : openEditorFind)(editor)}
          onDefinition={isLatex || isBib ? (pos) => { if (view.current) definitionAt(view.current, pos); } : undefined}
          onDefinitionPreview={definitions.current?.canPreview(quickFix.request.view, quickFix.request.position)
            ? (pos) => { if (view.current) void definitions.current?.open(view.current, pos, true); } : undefined}
          onForward={isLatex ? (pos) => { if (view.current) forwardAt(view.current, pos); } : undefined}
          onDismiss={quickFix.dismiss}
          onError={onError}
        />
      )}
    </div>
  );
}
