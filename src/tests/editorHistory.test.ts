import { undo, redo } from "@codemirror/commands";
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorDocumentHistory, programmaticSourceEdit, sourceChanges } from "../editorHistory";

const cleanups = new Set<() => void>();
afterEach(() => { for (const close of cleanups) close(); });

function open(history: EditorDocumentHistory, content: string) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const change = vi.fn<(text: string) => void>();
  const editor = new EditorView({
    parent,
    state: history.createState(content, EditorView.updateListener.of((update) => {
      history.observe(update);
      if (update.docChanged && !update.transactions.some((transaction) => transaction.annotation(programmaticSourceEdit)))
        change(update.state.doc.toString());
    })),
  });
  const detach = history.attach(editor);
  const close = () => {
    cleanups.delete(close);
    detach();
    editor.destroy();
    parent.remove();
  };
  cleanups.add(close);
  return { editor, close, change, content: () => editor.state.doc.toString() };
}

describe("document history", () => {
  it("keeps undo and redo across view lifetimes without sharing history between files", () => {
    const history = new EditorDocumentHistory();
    const first = open(history, "LaTeX");
    first.editor.dispatch({ changes: { from: 5, insert: " document" }, userEvent: "input.type" });
    first.close();
    const other = open(new EditorDocumentHistory(), "LaTeX document");
    expect(undo(other.editor)).toBe(false);

    const reopened = open(history, "LaTeX document");
    expect(undo(reopened.editor)).toBe(true);
    expect(reopened.content()).toBe("LaTeX");
    reopened.close();
    const again = open(history, "LaTeX");
    expect(redo(again.editor)).toBe(true);
    expect(again.content()).toBe("LaTeX document");
  });

  it("shares undo and redo through distinct splits with one model notification per edit", () => {
    const history = new EditorDocumentHistory();
    const left = open(history, "notes");
    const right = open(history, "notes");
    right.editor.dispatch({ selection: { anchor: 2 } });
    left.editor.dispatch({ changes: { from: 5, insert: " here" }, selection: { anchor: 10 }, userEvent: "input.type" });
    expect(right.content()).toBe("notes here");
    expect(right.editor.state.selection.main.head).toBe(2);
    expect(left.change).toHaveBeenCalledExactlyOnceWith("notes here");
    expect(right.change).not.toHaveBeenCalled();

    expect(undo(right.editor)).toBe(true);
    expect(left.content()).toBe("notes");
    expect(right.change).toHaveBeenCalledExactlyOnceWith("notes");
    left.close();
    const third = open(history, "notes");
    expect(redo(third.editor)).toBe(true);
    expect(right.content()).toBe("notes here");
    expect(right.change).toHaveBeenCalledTimes(1);
  });

  it("maps inactive history across several formatting gaps around an edited token", () => {
    const history = new EditorDocumentHistory();
    const first = open(history, "begin\ntext\nend");
    first.editor.dispatch({ changes: { from: 8, insert: "X" }, userEvent: "input.type" });
    first.close();
    const formatted = "  begin\n    teXxt\n  end\n";
    history.reconcile(formatted);
    const reopened = open(history, formatted);
    expect(undo(reopened.editor)).toBe(true);
    expect(reopened.content()).toBe("  begin\n    text\n  end\n");
    expect(redo(reopened.editor)).toBe(true);
    expect(reopened.content()).toBe(formatted);
  });

  it("lets each split apply formatter changes before sharing later undo and redo", () => {
    const history = new EditorDocumentHistory();
    const left = open(history, "begin\ntext\nend");
    const right = open(history, "begin\ntext\nend");
    left.editor.dispatch({ changes: { from: 8, insert: "X" }, userEvent: "input.type" });
    const formatted = "  begin\n    teXxt\n  end\n";
    for (const split of [left, right]) {
      const state = split.editor.state;
      split.editor.dispatch({
        changes: sourceChanges(state, state.doc.toString(), formatted),
        annotations: [programmaticSourceEdit.of(true), Transaction.addToHistory.of(false)],
      });
    }
    expect(undo(right.editor)).toBe(true);
    expect(left.content()).toBe("  begin\n    text\n  end\n");
    expect(redo(left.editor)).toBe(true);
    expect(right.content()).toBe(formatted);
  });

  it("replaces history for a new disk baseline without replacing or blurring the view", () => {
    const history = new EditorDocumentHistory();
    const { editor, change } = open(history, "text\nfrom disk");
    editor.dispatch({ changes: { from: 4, insert: " edit" }, userEvent: "input.type" });
    editor.dispatch({ selection: { anchor: 2 } });
    editor.focus();
    const contentDOM = editor.contentDOM;

    new EditorDocumentHistory().install(editor, "text edit\nnew disk contents");

    expect(editor.contentDOM).toBe(contentDOM);
    expect(document.activeElement).toBe(contentDOM);
    expect(editor.state.selection.main.head).toBe(2);
    expect(undo(editor)).toBe(false);
    expect(change).toHaveBeenCalledExactlyOnceWith("text edit\nfrom disk");
  });
});
