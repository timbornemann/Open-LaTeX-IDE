import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../bridge";
import { Editor } from "../Editor";
import type { LspCodeAction } from "../lspActions";

const spelling: bridge.Diagnostic = {
  source: "ltex", uri: "main.tex", severity: "information", message: "Möglicher Tippfehler",
  lspCode: "GERMAN_SPELLER_RULE",
  range: { startLine: 0, startColumn: 3, endLine: 0, endColumn: 10 },
};
const fix: LspCodeAction = {
  title: "„Beispiel“ verwenden",
  edits: [{
    path: "main.tex", expectedVersion: 3, newText: "Beispiel",
    range: { start: { line: 0, character: 3 }, end: { line: 0, character: 10 } },
  }],
};

function openEditor(overrides: Partial<React.ComponentProps<typeof Editor>> = {}) {
  const props = {
    workspaceId: "ws", path: "main.tex", value: "😀 Beispil im Text",
    onChange: vi.fn(), onSave: vi.fn(), onCursor: vi.fn(), diagnostics: [spelling],
    onForward: vi.fn(), onDefinition: vi.fn(), language: "de" as const,
    getLspVersion: () => 3, documentDirty: true, onError: vi.fn(),
    ...overrides,
  };
  const rendered = render(<Editor {...props} />);
  const content = screen.getByRole("textbox", { name: "Quelltexteditor für main.tex" });
  const view = EditorView.findFromDOM(content)!;
  const showFixes = (position = 5) => {
    vi.spyOn(view, "posAtCoords").mockReturnValue(position);
    fireEvent.contextMenu(content, { clientX: 80, clientY: 60 });
  };
  return { rendered, props, content, view, showFixes };
}

afterEach(() => vi.restoreAllMocks());

describe("Editor quick fixes", () => {
  it("requests the exact synchronized document version and applies only the chosen edit to a dirty buffer", async () => {
    const request = vi.spyOn(bridge, "requestLsp").mockResolvedValue([fix]);
    const { props, view, showFixes } = openEditor();
    showFixes();
    const item = await screen.findByRole("menuitem", { name: fix.title });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "ws", "ltex", "textDocument/codeAction", "main.tex",
      expect.objectContaining({
        context: { diagnostics: [expect.objectContaining({ source: "LTeX", code: spelling.lspCode })] },
      }),
      3, expect.any(AbortSignal),
    );
    expect(props.onChange).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(view.state.doc.toString()).toBe("😀 Beispiel im Text");
    expect(props.onChange).toHaveBeenCalledWith("😀 Beispiel im Text");
    expect(props.onSave).not.toHaveBeenCalled();
    showFixes(16);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rückgängig" }));
    expect(view.state.doc.toString()).toBe("😀 Beispil im Text");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("discards results when an edit happens while a request is pending", async () => {
    let finish!: (actions: LspCodeAction[]) => void;
    const request = vi.spyOn(bridge, "requestLsp").mockImplementation(() =>
      new Promise<LspCodeAction[]>((resolve) => { finish = resolve; }) as never);
    const { view, showFixes } = openEditor();
    showFixes();
    expect(screen.getByRole("menuitem", { name: "Schnellkorrekturen werden geladen…" })).toBeInTheDocument();
    await waitFor(() => expect(request).toHaveBeenCalledOnce());
    act(() => view.dispatch({ changes: { from: 0, insert: "Neuer " } }));
    await act(async () => finish([fix]));
    expect(screen.queryByRole("menuitem", { name: fix.title })).not.toBeInTheDocument();
    expect(view.state.doc.toString()).toBe("Neuer 😀 Beispil im Text");
  });

  it("waits for queued LSP changes and routes multi-file edits to the review", async () => {
    const other = { ...fix.edits[0], path: "chapter.tex", expectedVersion: null };
    const request = vi.spyOn(bridge, "requestLsp")
      .mockRejectedValueOnce({ code: "LSP_DOCUMENT_NOT_SYNCHRONIZED", localizationKey: "operationFailed", retryable: true })
      .mockResolvedValue([{ ...fix, edits: [fix.edits[0], other] }]);
    vi.spyOn(bridge.api, "readDocument").mockImplementation(async (_id, path) => ({
      path, content: "😀 Beispil im Text", revision: path + "-revision", workspaceRevision: 3,
    }));
    const onReview = vi.fn();
    const { props, view, showFixes } = openEditor({ onReview, documentDirty: false });
    showFixes();
    fireEvent.click(await screen.findByRole("menuitem", { name: fix.title }));
    await waitFor(() => expect(onReview).toHaveBeenCalledWith([
      expect.objectContaining({ path: "main.tex", after: "😀 Beispiel im Text", expectedRevision: "main.tex-revision" }),
      expect.objectContaining({ path: "chapter.tex", after: "😀 Beispiel im Text", expectedRevision: "chapter.tex-revision" }),
    ], fix.title));
    expect(request).toHaveBeenCalledTimes(2);
    expect(props.onChange).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("😀 Beispil im Text");
  });

  it("preserves a distant selection when another editor updates the shared buffer", () => {
    const { view, rendered, props } = openEditor({ value: "Before\nSelected text" });
    act(() => view.dispatch({ selection: { anchor: 7, head: 15 } }));
    rendered.rerender(<Editor {...props} value={"New prefix Before\nSelected text"} />);
    const { from, to } = view.state.selection.main;
    expect(view.state.doc.sliceString(from, to)).toBe("Selected");
    expect(props.onChange).not.toHaveBeenCalled();
  });
});
