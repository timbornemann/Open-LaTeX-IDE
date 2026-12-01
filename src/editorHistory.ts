import { Annotation, Compartment, EditorState, Transaction, type ChangeSet, type Extension, type Text } from "@codemirror/state";
import { history, historyField } from "@codemirror/commands";
import type { EditorView, ViewUpdate } from "@codemirror/view";

export const programmaticSourceEdit = Annotation.define<boolean>();
const sharedHistoryEdit = Annotation.define<boolean>();
const historySlot = new Compartment();

type HistorySnapshot = { doc: Text; history: unknown };
type SourceChange = { from: number; to: number; insert: string };
const whitespace = /\s/;

function whitespaceEnd(text: string, start: number, limit: number) {
  while (start < limit && whitespace.test(text[start])) start++;
  return start;
}

function whitespaceChanges(previous: string, next: string, start: number, previousEnd: number, nextEnd: number) {
  const changes: SourceChange[] = [];
  let from = start;
  let into = start;
  while (from < previousEnd || into < nextEnd) {
    const to = whitespaceEnd(previous, from, previousEnd);
    const end = whitespaceEnd(next, into, nextEnd);
    const insert = next.slice(into, end);
    if (previous.slice(from, to) !== insert) {
      if (changes.length >= 8192) return null;
      changes.push({ from, to, insert });
    }
    if (to === previousEnd || end === nextEnd) return to === previousEnd && end === nextEnd ? changes : null;
    if (previous[to] !== next[end]) return null;
    from = to + 1;
    into = end + 1;
    while (from < previousEnd && into < nextEnd && previous[from] === next[into] && !whitespace.test(previous[from])) {
      from++;
      into++;
    }
  }
  return changes;
}

function snapshotOf(state: EditorState): HistorySnapshot {
  return { doc: state.doc, history: state.field(historyField) };
}

export function sourceChanges(state: EditorState, previous: string, next: string) {
  let from = 0;
  let to = previous.length;
  let end = next.length;
  while (from < to && from < end && previous.charCodeAt(from) === next.charCodeAt(from)) from++;
  while (to > from && end > from && previous.charCodeAt(to - 1) === next.charCodeAt(end - 1)) {
    to--;
    end--;
  }
  // Keep unchanged text between formatter edits so history locations map across each gap.
  const formatting = whitespaceChanges(previous, next, from, to, end);
  return state.changes(formatting ?? { from, to, insert: next.slice(from, end) });
}

function synchronizeView(view: EditorView, history: unknown, changes: ChangeSet) {
  const annotations = [programmaticSourceEdit.of(true), sharedHistoryEdit.of(true), Transaction.addToHistory.of(false)];
  const text = view.state.update({ changes, annotations });
  // The chosen history already describes the updated text. Install it after mapping the selection.
  const shared = text.state.update({ effects: historySlot.reconfigure(historyField.init(() => history)), annotations });
  view.dispatch([text, shared]);
}

/** Text history belongs to a document buffer, while view state belongs to each split. */
export class EditorDocumentHistory {
  private snapshot?: HistorySnapshot;
  private readonly views = new Set<EditorView>();

  createState(content: string, extensions: Extension) {
    this.reconcile(content);
    const snapshot = this.snapshot;
    return EditorState.create({
      doc: snapshot?.doc ?? content,
      extensions: [history(), extensions, historySlot.of(snapshot ? historyField.init(() => snapshot.history) : [])],
    });
  }

  attach(view: EditorView) {
    this.snapshot ??= snapshotOf(view.state);
    this.views.add(view);
    return () => { this.views.delete(view); };
  }

  /** Switch an existing view to a new disk baseline without replacing its editor UI. */
  install(view: EditorView, content: string) {
    const snapshot = snapshotOf(this.createState(content, []));
    synchronizeView(view, snapshot.history, sourceChanges(view.state, view.state.doc.toString(), snapshot.doc.toString()));
  }

  /** Map history through a trusted model update while the document has no visible editor. */
  reconcile(content: string) {
    const snapshot = this.snapshot;
    if (!snapshot || this.views.size) return;
    const state = EditorState.create({ doc: snapshot.doc, extensions: historyField.init(() => snapshot.history) });
    const next = state.toText(content);
    if (state.doc.eq(next)) return;
    const changes = sourceChanges(state, state.doc.toString(), next.toString());
    this.snapshot = snapshotOf(state.update({ changes, annotations: Transaction.addToHistory.of(false) }).state);
  }

  observe(update: ViewUpdate) {
    if (!update.docChanged || !this.views.has(update.view) ||
        update.transactions.some((transaction) => transaction.annotation(sharedHistoryEdit))) return;

    if (update.transactions.some((transaction) => transaction.annotation(programmaticSourceEdit))) {
      // Each visible split applies model updates itself so it can keep local UI state.
      if (this.snapshot?.doc.eq(update.startState.doc)) this.snapshot = snapshotOf(update.state);
      return;
    }

    const snapshot = this.snapshot = snapshotOf(update.state);
    for (const peer of this.views) {
      if (peer === update.view) continue;
      const state = peer.state;
      const changes = state.doc.eq(update.startState.doc) ? update.changes
        : sourceChanges(state, state.doc.toString(), snapshot.doc.toString());
      synchronizeView(peer, snapshot.history, changes);
    }
  }
}
