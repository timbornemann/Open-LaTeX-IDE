import { highlightSelectionMatches } from "@codemirror/search";
import { StateField, type EditorSelection } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  type DecorationSet,
} from "@codemirror/view";

const selectedText = Decoration.mark({ class: "cm-source-selected" });

function selectedRanges(selection: EditorSelection): DecorationSet {
  return Decoration.set(selection.ranges
    .filter((range) => !range.empty)
    .map((range) => selectedText.range(range.from, range.to)));
}

const selectedTextStyle = StateField.define<DecorationSet>({
  create: (state) => selectedRanges(state.selection),
  update: (previous, transaction) =>
    transaction.docChanged || transaction.selection
      ? selectedRanges(transaction.newSelection)
      : previous,
  provide: (field) => EditorView.decorations.from(field),
});

export const editorAppearance = [
  drawSelection({ drawRangeCursor: true }),
  highlightActiveLine(),
  highlightActiveLineGutter(),
  highlightSelectionMatches({ minSelectionLength: 2 }),
  selectedTextStyle,
  EditorView.theme({
    // CodeMirror paints selections below the text layer.
    ".cm-activeLine": {
      backgroundColor: "transparent",
      boxShadow: "inset 2px 0 var(--border)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--surfaceRaised)",
      color: "var(--text)",
    },
    ".cm-selectionBackground": { backgroundColor: "var(--selection) !important" },
    "&.cm-focused .cm-selectionBackground": { backgroundColor: "var(--accent) !important" },
    ".cm-source-selected, .cm-source-selected *": { color: "var(--text)" },
    "&.cm-focused .cm-source-selected, &.cm-focused .cm-source-selected *": {
      color: "var(--onAccent)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "transparent",
      borderRadius: "var(--radius)",
      boxShadow: "inset 0 0 0 1px var(--textMuted)",
    },
    ".cm-searchMatch .cm-selectionMatch, .cm-selectionMatch:has(.cm-searchMatch)": {
      boxShadow: "none",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeft: "2px solid var(--text)",
      marginLeft: "-1px",
    },
    "&.cm-focused > .cm-scroller > .cm-cursorLayer": { animationName: "none !important" },
    "@media (forced-colors: active)": {
      ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        forcedColorAdjust: "none",
        backgroundColor: "Highlight !important",
      },
      ".cm-source-selected, .cm-source-selected *, &.cm-focused .cm-source-selected, &.cm-focused .cm-source-selected *": {
        forcedColorAdjust: "none",
        color: "HighlightText",
      },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "CanvasText" },
    },
  }),
];
