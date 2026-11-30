import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { LspPosition, LspRange } from "./lspActions";

export type SourceNavigation = {
  path: string;
  line: number;
  column: number;
  id: number;
  range?: LspRange;
};

const setDestination = StateEffect.define<DecorationSet>();
const destinationLine = Decoration.line({ class: "cm-source-navigation-line" });
const destinationRange = Decoration.mark({ class: "cm-source-navigation-range" });

const destination = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(markers, transaction) {
    for (const effect of transaction.effects)
      if (effect.is(setDestination)) return effect.value;
    if (transaction.docChanged ||
      (transaction.selection && !transaction.startState.selection.eq(transaction.newSelection)))
      return Decoration.none;
    return markers;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const sourceNavigationExtension = [
  destination,
  EditorView.baseTheme({
    ".cm-line.cm-source-navigation-line": {
      backgroundColor: "color-mix(in srgb, var(--selection) 65%, transparent)",
      boxShadow: "inset 3px 0 var(--accent)",
    },
    ".cm-source-navigation-range": {
      backgroundColor: "var(--selection)",
      outline: "1px solid var(--accent)",
      outlineOffset: "-1px",
    },
    "@media (forced-colors: active)": {
      ".cm-line.cm-source-navigation-line": { outline: "1px solid Highlight", outlineOffset: "-1px" },
    },
  }),
];

function rangeOffset(document: Text, { line, character }: LspPosition): number | undefined {
  if (!Number.isSafeInteger(line) || line < 0 || line >= document.lines ||
    !Number.isSafeInteger(character) || character < 0) return;
  const row = document.line(line + 1);
  if (character <= row.length) return row.from + character;
}

export function revealSourceNavigation(editor: EditorView, navigation?: SourceNavigation | null) {
  if (!navigation) {
    if (editor.state.field(destination).size)
      editor.dispatch({ effects: setDestination.of(Decoration.none) });
    return;
  }
  const document = editor.state.doc;
  const line = Number.isSafeInteger(navigation.line) ? navigation.line : 1;
  const column = Number.isSafeInteger(navigation.column) ? navigation.column : 1;
  const row = document.line(Math.max(1, Math.min(line, document.lines)));
  const position = Math.min(row.to, row.from + Math.max(0, column - 1));
  const markers = [destinationLine.range(row.from)];
  if (navigation.range) {
    const from = rangeOffset(document, navigation.range.start);
    const to = rangeOffset(document, navigation.range.end);
    if (from !== undefined && to !== undefined && to > from) markers.push(destinationRange.range(from, to));
  }
  editor.dispatch({
    selection: { anchor: position },
    effects: [
      setDestination.of(Decoration.set(markers, true)),
      EditorView.scrollIntoView(position, { y: "center" }),
    ],
  });
  editor.focus();
}
