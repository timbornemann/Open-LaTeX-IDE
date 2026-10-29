import { useEffect, useRef } from "react";
import { EditorState, Compartment, Annotation } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  drawSelection,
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
  type CompletionContext,
} from "@codemirror/autocomplete";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { tags } from "@lezer/highlight";
import { requestLsp, type Diagnostic } from "./bridge";
import { mapEditorDiagnostics } from "./editorDiagnostics";
import { wrapMathInsertion } from "./mathInsertion";
import {
  completionRange,
  completionText,
  type LspCompletion,
} from "./lspCompletion";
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
  ".cm-activeLine, .cm-activeLineGutter": {
    backgroundColor: "var(--surfaceRaised)",
  },
  ".cm-selectionBackground": { backgroundColor: "var(--selection) !important" },
  ".cm-focused": { outline: "none" },
});
const programmatic = Annotation.define<boolean>();
const commonCommands = [
  "\\begin",
  "\\end",
  "\\section",
  "\\subsection",
  "\\label",
  "\\ref",
  "\\cite",
  "\\textbf",
  "\\emph",
  "\\includegraphics",
  "\\frac",
  "\\sqrt",
  "\\sum",
  "\\int",
  "\\alpha",
  "\\beta",
  "\\gamma",
];
const snippets: Record<string, string> = {
  "\\begin": "\\begin{environment}\n  \n\\end{environment}",
  "\\frac": "\\frac{numerator}{denominator}",
  "\\section": "\\section{Title}",
  "\\cite": "\\cite{key}",
};
function localCompletions(context: CompletionContext) {
  const word = context.matchBefore(/\\[A-Za-z]*/);
  if (!word || (!context.explicit && word.from === word.to)) return null;
  return {
    from: word.from,
    options: commonCommands.map((label) => ({
      label,
      type: "keyword",
      apply: snippets[label] ?? label,
    })),
  };
}

type LspLocation = {
  path?: string;
  uri?: string;
  range: { start: { line: number; character: number } };
};

function remoteCompletions(workspaceId: string, path: string) {
  return async (context: CompletionContext) => {
    const word = context.matchBefore(/[\\\w@:-]*/);
    if (!context.explicit && (!word || word.from === word.to)) return null;
    const line = context.state.doc.lineAt(context.pos);
    try {
      const response = await requestLsp<
        LspCompletion[] | { items: LspCompletion[] }
      >(workspaceId, "texlab", "textDocument/completion", path, {
        textDocument: { uri: "" },
        position: { line: line.number - 1, character: context.pos - line.from },
      });
      if (context.aborted) return null;
      const items = Array.isArray(response)
        ? response
        : (response?.items ?? []);
      return {
        from: word?.from ?? context.pos,
        options: items.slice(0, 200).map((item) => ({
          label: item.label,
          detail: item.detail,
          type: "variable",
          apply: (
            view: EditorView,
            _completion: unknown,
            from: number,
            to: number,
          ) => {
            const range = completionRange(view.state.doc, item, from, to);
            const replacement = completionText(item);
            const selection = replacement.selection
              ? {
                  anchor: range.from + replacement.selection.from,
                  head: range.from + replacement.selection.to,
                }
              : { anchor: range.from + replacement.text.length };
            view.dispatch({
              changes: { ...range, insert: replacement.text },
              selection,
            });
          },
        })),
      };
    } catch {
      return null;
    }
  };
}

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
  onSave,
  onCursor,
  onSelection,
  diagnostics,
  onForward,
  onDefinition,
  onError = () => {},
  keybindings = {},
  navigation,
  insertion,
}: {
  workspaceId: string;
  path: string;
  value: string;
  onChange: (text: string) => void;
  onSave: () => void;
  onCursor: (line: number, column: number) => void;
  onSelection?: (text: string) => void;
  diagnostics: Diagnostic[];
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
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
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
  const language = useRef(new Compartment());
  const keyboard = useRef(new Compartment());
  const isBib = /\.bib$/i.test(path);
  const isLatex = /\.(?:tex|ltx|sty|cls|tikz)$/i.test(path);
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
          const pos = view.state.doc.lineAt(view.state.selection.main.head);
          forwardRef.current(
            pos.number,
            view.state.selection.main.head - pos.from + 1,
          );
          return true;
        },
      },
      {
        key: codeMirrorShortcut(
          bindings.definition ?? defaultKeybindings.definition,
        ),
        run: (view) => {
          const pos = view.state.doc.lineAt(view.state.selection.main.head);
          void findDefinition(
            workspaceId,
            path,
            pos.number,
            view.state.selection.main.head - pos.from + 1,
            definitionRef.current,
          ).catch((error) =>
            errorRef.current(
              error instanceof Error ? error.message : String(error),
            ),
          );
          return true;
        },
      },
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
      ...completionKeymap,
      ...searchKeymap,
    ]);
  }
  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: valueRef.current,
        extensions: [
          lineNumbers(),
          history(),
          drawSelection(),
          highlightActiveLine(),
          bracketMatching(),
          highlightSelectionMatches(),
          lintGutter(),
          autocompletion({
            override: isLatex
              ? [localCompletions, remoteCompletions(workspaceId, path)]
              : isBib
                ? [remoteCompletions(workspaceId, path)]
                : [],
          }),
          syntaxHighlighting(syntaxStyle),
          editorTheme,
          language.current.of(isBib ? bibMode : isLatex ? latexMode : []),
          keyboard.current.of(editorKeymap(keybindings)),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged &&
              !update.transactions.some((transaction) =>
                transaction.annotation(programmatic),
              )
            )
              changeRef.current(update.state.doc.toString());
            if (update.selectionSet) {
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
  }, [keybindings]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value)
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
        annotations: programmatic.of(true),
      });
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
    <div className="editor-host" ref={host} aria-label={`Editor ${path}`} />
  );
}
