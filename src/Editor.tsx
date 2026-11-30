import { useEffect, useRef } from "react";
import { EditorState, Compartment, Annotation, Transaction } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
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
  closeCompletion,
} from "@codemirror/autocomplete";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { tags } from "@lezer/highlight";
import { requestLsp, type Diagnostic, type ProjectCompletionSnapshot, type ReviewedChange } from "./bridge";
import { editorAppearance } from "./editorAppearance";
import { editorContextHandlers, EditorContextMenu } from "./EditorContextMenu";
import { openEditorFind, openEditorReplace, useEditorSearch } from "./EditorSearch";
import { useEditorQuickFixes } from "./editorQuickFixes";
import { editorCompletions } from "./editorCompletion";
import { t, type Language } from "./i18n";
import { mapEditorDiagnostics } from "./editorDiagnostics";
import { wrapMathInsertion } from "./mathInsertion";
import { codeMirrorShortcut, defaultKeybindings } from "./keybindings";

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
const programmatic = Annotation.define<boolean>();
export type EditorSearchRequest = { path: string; kind: "find" | "replace"; id: number };
type LspLocation = {
  path?: string;
  uri?: string;
  range: { start: { line: number; character: number } };
};

async function findDefinition(
  workspaceId: string,
  path: string,
  line: number,
  column: number,
  navigate: (path: string, line: number, column: number) => void,
) {
  const response = await requestLsp<LspLocation | LspLocation[] | null>(
    workspaceId,
    "texlab",
    "textDocument/definition",
    path,
    {
      textDocument: { uri: "" },
      position: { line: line - 1, character: column - 1 },
    },
  );
  const location = Array.isArray(response) ? response[0] : response;
  if (!location) return;
  const relativePath = location.path ?? location.uri;
  if (relativePath && !relativePath.startsWith("file:"))
    navigate(
      relativePath,
      location.range.start.line + 1,
      location.range.start.character + 1,
    );
}

export function Editor({
  workspaceId,
  path,
  value,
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
  language = "en",
}: {
  workspaceId: string;
  path: string;
  completionSnapshot?: (path: string, includeBuffers?: boolean) => ProjectCompletionSnapshot | null;
  completionContextKey?: string;
  language?: Language;
  value: string;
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
  onDefinition: (path: string, line: number, column: number) => void;
  onError?: (message: string) => void;
  keybindings?: Record<string, string>;
  navigation?: {
    path: string;
    line: number;
    column: number;
    id: number;
  } | null;
  insertion?: { path: string; text: string; id: number } | null;
  searchRequest?: EditorSearchRequest | null;
  onSearchRequestHandled?: (id: number) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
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
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const completionRef = useRef(completionSnapshot);
  completionRef.current = completionSnapshot;
  const languageRef = useRef(language);
  languageRef.current = language;
  const languageMode = useRef(new Compartment());
  const keyboard = useRef(new Compartment());
  const accessibility = useRef(new Compartment());
  const editorLabel = t(language, "editorSource").replace("{path}", path);
  const search = useEditorSearch(language);
  const quickFix = useEditorQuickFixes({
    workspaceId, path, language, diagnostics, getVersion: getLspVersion, documentDirty, onReview, onError,
  });
  const isBib = /\.bib$/i.test(path);
  const isLatex = /\.(?:tex|ltx|sty|cls|tikz)$/i.test(path);
  function forwardAt(editor: EditorView, position: number) {
    const row = editor.state.doc.lineAt(position);
    forwardRef.current(row.number, position - row.from + 1);
  }
  function definitionAt(editor: EditorView, position: number) {
    const row = editor.state.doc.lineAt(position);
    void findDefinition(workspaceId, path, row.number, position - row.from + 1, definitionRef.current)
      .catch((error) => errorRef.current(error instanceof Error ? error.message : String(error)));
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
      state: EditorState.create({
        doc: valueRef.current,
        extensions: [
          EditorState.allowMultipleSelections.of(true),
          lineNumbers(),
          history(),
          editorAppearance,
          bracketMatching(),
          search.extension,
          editorContextHandlers(quickFix.open),
          EditorView.domEventObservers({
            compositionstart: () => setComposing(true),
            compositionend: () => setComposing(false),
          }),
          lintGutter(),
          autocompletion({
            override: isLatex || isBib
              ? [editorCompletions(workspaceId, path, (name, include) => completionRef.current?.(name, include) ?? null, () => t(languageRef.current, "completionPartial"), () => ({
                  environment: t(languageRef.current, "completionEnvironment"),
                  numerator: t(languageRef.current, "completionNumerator"),
                  denominator: t(languageRef.current, "completionDenominator"),
                  title: t(languageRef.current, "completionTitle"),
                  key: t(languageRef.current, "completionKey"),
                }))]
              : [],
          }),
          syntaxHighlighting(syntaxStyle),
          editorTheme,
          accessibility.current.of(EditorView.contentAttributes.of({ "aria-label": editorLabel })),
          languageMode.current.of(isBib ? bibMode : isLatex ? latexMode : []),
          keyboard.current.of(editorKeymap(keybindings)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              quickFix.dismiss();
              if (!update.transactions.some((transaction) => transaction.annotation(programmatic)))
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
        ],
      }),
    });
    view.current = editor;
    return () => {
      setComposing(false);
      editor.destroy();
      view.current = null;
    };
  }, [workspaceId, path]);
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
    const editor = view.current;
    if (editor) closeCompletion(editor);
  }, [completionContextKey]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const previous = editor.state.doc.toString();
    if (previous !== value) {
      const next = editor.state.toText(value).toString();
      if (previous === next) return;
      let from = 0;
      let to = previous.length;
      let end = next.length;
      while (from < to && from < end && previous.charCodeAt(from) === next.charCodeAt(from)) from++;
      while (to > from && end > from && previous.charCodeAt(to - 1) === next.charCodeAt(end - 1)) {
        to--;
        end--;
      }
      editor.dispatch({
        changes: { from, to, insert: next.slice(from, end) },
        annotations: [programmatic.of(true), Transaction.addToHistory.of(false)],
      });
    }
  }, [value]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    editor.dispatch(
      setDiagnostics(
        editor.state,
        mapEditorDiagnostics(editor.state.doc, path, diagnostics),
      ),
    );
  }, [diagnostics, value, path]);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !navigation || navigation.path !== path) return;
    const line = editor.state.doc.line(
      Math.max(1, Math.min(navigation.line, editor.state.doc.lines)),
    );
    const position = Math.min(
      line.to,
      line.from + Math.max(0, navigation.column - 1),
    );
    editor.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: "center" }),
    });
    editor.focus();
  }, [navigation?.id, navigation?.path, path]);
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
          onForward={isLatex ? (pos) => { if (view.current) forwardAt(view.current, pos); } : undefined}
          onDismiss={quickFix.dismiss}
          onError={onError}
        />
      )}
    </div>
  );
}
