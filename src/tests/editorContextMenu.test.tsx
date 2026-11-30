import { EditorState } from "@codemirror/state";
import { history } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorContextMenu, editorContextHandlers, type EditorMenuRequest } from "../EditorContextMenu";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const clientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const boundingRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");

beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true, value: () => new DOMRect(),
  });
});
afterEach(() => {
  cleanup();
  if (clientRects) Object.defineProperty(Range.prototype, "getClientRects", clientRects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  if (boundingRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", boundingRect);
  else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});

function setup(readOnly = false) {
  const onFind = vi.fn();
  const onDefinition = vi.fn();
  const onError = vi.fn();
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  const readText = vi.fn<Clipboard["readText"]>().mockResolvedValue("pasted");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText, readText } });
  function Fixture() {
    const host = useRef<HTMLDivElement>(null);
    const [request, setRequest] = useState<EditorMenuRequest | null>(null);
    useLayoutEffect(() => {
      const view = new EditorView({
        parent: host.current!,
        doc: "Alpha beta gamma",
        extensions: [
          history(), EditorState.readOnly.of(readOnly), editorContextHandlers(setRequest),
        ],
      });
      return () => view.destroy();
    }, []);
    return <>
      <div ref={host} />
      <input aria-label="External search input" />
      {request && <EditorContextMenu
        request={request}
        language="en"
        onFind={onFind}
        onDefinition={onDefinition}
        onDismiss={() => setRequest(null)}
        onError={onError}
      />}
    </>;
  }
  const { container } = render(<Fixture />);
  const content = container.querySelector(".cm-content") as HTMLElement;
  const view = EditorView.findFromDOM(content)!;
  view.focus();
  return { view, content, readText, writeText, onFind, onDefinition, onError };
}

function context(content: HTMLElement) {
  fireEvent.contextMenu(content, { clientX: 95, clientY: 120 });
  return screen.getByRole("menu", { name: "Editor actions" });
}

function choose(action: string) {
  fireEvent.click(screen.getByRole("menuitem", { name: action }));
}

describe("source editor context menu", () => {
  it("opens at the pointer, preserves selected text, and uses the pointed position for navigation", () => {
    const { view, content, onDefinition } = setup();
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    vi.spyOn(view, "posAtCoords").mockReturnValue(10);
    expect(context(content)).toHaveStyle({ left: "95px", top: "120px" });
    expect(view.state.selection.main.to).toBe(5);
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeInTheDocument();
    choose("Go to definition");
    expect(onDefinition).toHaveBeenCalledExactlyOnceWith(10);
    expect(content).toHaveFocus();
    expect(view.state.selection.main.to).toBe(5);
  });

  it("targets a collapsed selection, opens at the caret via keyboard, and leaves other inputs alone", () => {
    const { view, content, onFind } = setup();
    vi.spyOn(view, "posAtCoords").mockReturnValue(8);
    context(content);
    expect(view.state.selection.main.head).toBe(8);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Paste" }), { key: "Escape" });
    expect(content).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(42, 72, 0, 18));
    fireEvent.keyDown(content, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toHaveStyle({ left: "42px", top: "90px" });
    choose("Find in file");
    expect(onFind).toHaveBeenCalledExactlyOnceWith(view, false);
    fireEvent.keyDown(content, { key: ".", ctrlKey: true });
    choose("Replace in file");
    expect(onFind).toHaveBeenLastCalledWith(view, true);
    fireEvent.contextMenu(screen.getByRole("textbox", { name: "External search input" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("copies and cuts the selection, and pastes through the editor history", async () => {
    const { view, content, readText, writeText } = setup();
    view.dispatch({ selection: { anchor: 6, head: 10 } });
    context(content);
    choose("Copy");
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("beta"));
    expect(view.state.doc.toString()).toBe("Alpha beta gamma");
    context(content);
    choose("Cut");
    await waitFor(() => expect(view.state.doc.toString()).toBe("Alpha  gamma"));
    expect(writeText).toHaveBeenCalledTimes(2);
    context(content);
    choose("Undo");
    expect(view.state.doc.toString()).toBe("Alpha beta gamma");
    context(content);
    choose("Redo");
    expect(view.state.doc.toString()).toBe("Alpha  gamma");
    fireEvent.keyDown(content, { key: "F10", shiftKey: true });
    choose("Paste");
    await waitFor(() => expect(readText).toHaveBeenCalledOnce());
    await waitFor(() => expect(view.state.doc.toString()).toBe("Alpha pasted gamma"));
    context(content);
    choose("Select all");
    expect(view.state.selection.main.to).toBe(view.state.doc.length);
  });

  it("leaves the buffer unchanged when pasting fails or the selection changes during a read", async () => {
    const { view, content, readText, onError } = setup();
    readText.mockRejectedValueOnce(new Error("Clipboard read unavailable"));
    context(content);
    choose("Paste");
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(view.state.doc.toString()).toBe("Alpha beta gamma");

    let finishRead!: (text: string) => void;
    readText.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    context(content);
    choose("Paste");
    view.dispatch({ selection: { anchor: 12 } });
    await act(async () => finishRead("must not be inserted"));
    expect(view.state.doc.toString()).toBe("Alpha beta gamma");
  });

  it("does not remove selected text when the clipboard write fails", async () => {
    const { view, content, writeText, onError } = setup();
    writeText.mockRejectedValueOnce(new Error("Clipboard write unavailable"));
    view.dispatch({ selection: { anchor: 6, head: 10 } });
    context(content);
    choose("Cut");
    await waitFor(() => expect(onError).toHaveBeenCalledWith("Could not copy to the clipboard."));
    expect(view.state.doc.toString()).toBe("Alpha beta gamma");
    expect(view.state.selection.main.to).toBe(10);
  });

  it("keeps copying available in a read-only editor without exposing edit commands", () => {
    const { view, content } = setup(true);
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    context(content);
    expect(screen.getByRole("menuitem", { name: "Cut" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Paste" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Copy" })).toHaveAttribute("aria-disabled", "false");
  });
});
