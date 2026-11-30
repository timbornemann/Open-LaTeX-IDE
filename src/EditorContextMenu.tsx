import { closeCompletion } from "@codemirror/autocomplete";
import { redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  ClipboardPaste, Copy, LocateFixed, Redo2, Replace, ScanText, Scissors,
  Search, SquareDashed, Undo2, type LucideIcon,
} from "lucide-react";
import { writeClipboardText } from "./clipboard";
import { t, type Key, type Language } from "./i18n";
import { Menu, type MenuAction, type MenuAnchor } from "./Menu";

export type EditorMenuRequest = { view: EditorView; position: number; anchor: MenuAnchor };

export function editorContextHandlers(onOpen: (request: EditorMenuRequest) => void) {
  function open(view: EditorView, position: number, x: number, y: number) {
    closeCompletion(view);
    onOpen({
      view,
      position,
      anchor: {
        x, y, target: view.contentDOM,
        restoreFocus: () => { if (view.dom.isConnected) view.focus(); },
      },
    });
  }

  return EditorView.domEventHandlers({
    mousedown(event, view) {
      // Keep the browser from moving the editor selection before contextmenu fires.
      return event.button === 2 && view.contentDOM.contains(event.target as Node);
    },
    contextmenu(event, view) {
      if (!view.contentDOM.contains(event.target as Node)) return false;
      const main = view.state.selection.main;
      const position = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? main.head;
      if (main.empty && view.state.selection.ranges.length === 1 && position !== main.head) {
        view.dispatch({ selection: { anchor: position }, userEvent: "select.pointer" });
      }
      open(view, position, event.clientX, event.clientY);
      return true;
    },
    keydown(event, view) {
      const quickFixShortcut = (event.ctrlKey || event.metaKey) && !event.altKey &&
        !event.shiftKey && event.key === ".";
      const menuShortcut = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
      if (event.isComposing || (!menuShortcut && !quickFixShortcut)) return false;
      event.stopPropagation();
      const position = view.state.selection.main.head;
      const rect = view.coordsAtPos(position) ?? view.scrollDOM.getBoundingClientRect();
      const y = rect.bottom < window.innerHeight ? rect.bottom : rect.top;
      open(view, position, rect.left, y);
      return true;
    },
  });
}

function selectionIsCurrent(view: EditorView, original: EditorState) {
  return view.dom.isConnected &&
    view.contentDOM.ownerDocument.activeElement === view.contentDOM &&
    view.state.doc === original.doc &&
    view.state.selection.eq(original.selection);
}

async function copySelection(view: EditorView, cut: boolean) {
  const { state } = view;
  const ranges = state.selection.ranges.filter((range) => !range.empty);
  if (!ranges.length || (cut && state.readOnly)) return;
  let text = ranges.map((range) => state.sliceDoc(range.from, range.to)).join(state.lineBreak);
  for (const filter of state.facet(EditorView.clipboardOutputFilter)) text = filter(text, state);
  await writeClipboardText(text);
  if (cut && selectionIsCurrent(view, state) && !view.state.readOnly) {
    view.dispatch({
      changes: ranges.map(({ from, to }) => ({ from, to })),
      scrollIntoView: true,
      userEvent: "delete.cut",
    });
  }
}

async function pasteSelection(view: EditorView) {
  const { state } = view;
  if (state.readOnly) return;
  let text = await navigator.clipboard.readText();
  if (!text || !selectionIsCurrent(view, state) || view.state.readOnly) return;
  for (const filter of state.facet(EditorView.clipboardInputFilter)) text = filter(text, state);
  const content = state.toText(text);
  let lineNumber = 1;
  const transaction = state.selection.ranges.length > 1 && content.lines === state.selection.ranges.length
    ? state.changeByRange(({ from, to }) => {
      const insert = content.line(lineNumber++).text;
      return { changes: { from, to, insert }, range: EditorSelection.cursor(from + insert.length) };
    })
    : state.replaceSelection(content);
  view.dispatch(transaction, { userEvent: "input.paste", scrollIntoView: true });
}

export function EditorContextMenu({
  language, request, quickFixes = [], onFind, onDefinition, onDefinitionPreview, onForward, onDismiss, onError,
}: {
  language: Language;
  request: EditorMenuRequest;
  quickFixes?: MenuAction[];
  onFind: (view: EditorView, replace: boolean) => void;
  onDefinition?: (position: number) => void;
  onDefinitionPreview?: (position: number) => void;
  onForward?: (position: number) => void;
  onDismiss: () => void;
  onError: (message: string) => void;
}) {
  const { view, position, anchor } = request;
  const { state } = view;
  const hasSelection = state.selection.ranges.some((range) => !range.empty);
  const editable = !state.readOnly;
  const actions: MenuAction[] = [...quickFixes];
  function action(
    id: string, label: Key, Icon: LucideIcon, enabled: boolean,
    onSelect: () => unknown, shortcut?: string, separatorBefore = false,
  ) {
    actions.push({
      id, label: t(language, label), icon: <Icon size={15} />, enabled, shortcut, separatorBefore,
      onSelect: () => { if (view.dom.isConnected) void onSelect(); },
    });
  }
  function clipboard(write: boolean, operation: () => Promise<void>) {
    return () => operation().catch(() => onError(t(language, write ? "editorClipboardWriteFailed" : "editorClipboardReadFailed")));
  }
  action("undo", "editorUndo", Undo2, editable && undoDepth(state) > 0, () => undo(view), "Ctrl+Z", !!quickFixes.length);
  action("redo", "editorRedo", Redo2, editable && redoDepth(state) > 0, () => redo(view), "Ctrl+Y");
  action("cut", "explorerCut", Scissors, editable && hasSelection, clipboard(true, () => copySelection(view, true)), "Ctrl+X", true);
  action("copy", "explorerCopy", Copy, hasSelection, clipboard(true, () => copySelection(view, false)), "Ctrl+C");
  action("paste", "explorerPaste", ClipboardPaste, editable, clipboard(false, () => pasteSelection(view)), "Ctrl+V");
  action("selectAll", "editorSelectAll", SquareDashed, state.doc.length > 0, () => selectAll(view), "Ctrl+A");
  action("find", "editorFind", Search, true, () => onFind(view, false), "Ctrl+F", true);
  action("replace", "editorReplace", Replace, editable, () => onFind(view, true), "Ctrl+H");
  if (onDefinition) action("definition", "definition", ScanText, true, () => onDefinition(position), undefined, true);
  if (onDefinitionPreview) action("definition-preview", "commandDefinitionPreview", ScanText, true, () => onDefinitionPreview(position));
  if (onForward) action("forward", "forward", LocateFixed, true, () => onForward(position), undefined, !onDefinition);
  return <Menu label={t(language, "editorActions")} actions={actions} context={anchor} onDismiss={onDismiss} />;
}
