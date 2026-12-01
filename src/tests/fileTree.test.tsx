import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { FileTree } from "../FileTree";
import type { TreeEntry } from "../bridge";
import { explorerDragType, useExplorerDrag } from "../explorerDrag";

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  HTMLElement.prototype.scrollTo = vi.fn();
});

it("moves keyboard focus across virtual rows without opening documents", () => {
  const entries = Array.from({ length: 5000 }, (_, index) => ({
    path: `file-${index}.tex`,
    name: `file-${index}.tex`,
    kind: "file" as const,
  }));
  const onOpen = vi.fn();
  const view = render(
    <FileTree
      entries={entries}
      expanded={{}}
      selected={null}
      onOpen={onOpen}
      onExpand={vi.fn()}
      onContext={vi.fn()}
    />,
  );
  expect(
    view.container.querySelectorAll('[role="treeitem"]').length,
  ).toBeLessThan(50);
  const first = screen.getByRole("treeitem", { name: "file-0.tex" });
  first.focus();
  for (let index = 0; index < 80; index += 1)
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toHaveTextContent("file-80.tex");
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(entries[80]);
});

it("distinguishes open and closed folders and draws the visible child branches", () => {
  const chapters: TreeEntry = { path: "chapters", name: "chapters", kind: "directory" };
  const intro: TreeEntry = { path: "chapters/intro.tex", name: "intro.tex", kind: "file" };
  const methods: TreeEntry = { path: "chapters/methods.tex", name: "methods.tex", kind: "file" };
  const props = { selected: null, onOpen: vi.fn(), onExpand: vi.fn(), onContext: vi.fn() };
  const view = render(<FileTree {...props} expanded={{}} entries={[chapters]} />);
  const folder = screen.getByRole("treeitem", { name: "chapters" });
  expect(folder.querySelector(".lucide-folder")).toBeInTheDocument();
  expect(folder).toHaveAttribute("aria-expanded", "false");

  view.rerender(<FileTree {...props} expanded={{ chapters: true }} entries={[chapters, intro, methods]} />);
  expect(folder.querySelector(".lucide-folder-open")).toBeInTheDocument();
  expect(folder).toHaveAttribute("aria-expanded", "true");
  const file = screen.getByRole("treeitem", { name: "intro.tex" });
  expect(file.querySelector(".lucide-file")).toBeInTheDocument();
  expect(file.closest(".explorer-tree-item")?.querySelector(".branch.continues")).toBeInTheDocument();
  expect(screen.getByRole("treeitem", { name: "methods.tex" }).closest(".explorer-tree-item")?.querySelector(".branch.last")).toBeInTheDocument();
  folder.focus();
  fireEvent.keyDown(folder, { key: "ArrowRight" });
  expect(file).toHaveFocus();
  fireEvent.keyDown(file, { key: "ArrowLeft" });
  expect(folder).toHaveFocus();
  expect(props.onOpen).not.toHaveBeenCalled();
});

it("opens file and project context at pointer or keyboard anchors", () => {
  const file: TreeEntry = { path: "main.tex", name: "main.tex", kind: "file" };
  const onContext = vi.fn();
  const onEntryKeyDown = vi.fn();
  const onScroll = vi.fn();
  render(
    <FileTree entries={[file]} expanded={{}} selected={null} label="Explorer"
      onOpen={vi.fn()} onExpand={vi.fn()} onContext={onContext}
      onEntryKeyDown={onEntryKeyDown} onScroll={onScroll}
    />,
  );
  const row = screen.getByRole("treeitem", { name: "main.tex" });
  const tree = screen.getByRole("tree", { name: "Explorer" });
  fireEvent.contextMenu(row, { clientX: 55, clientY: 90 });
  expect(onContext).toHaveBeenLastCalledWith(file, { x: 55, y: 90, target: row });
  expect(row).toHaveFocus();

  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 20, 90, 28));
  fireEvent.keyDown(row, { key: "F10", shiftKey: true });
  expect(onContext).toHaveBeenLastCalledWith(file, { x: 12, y: 48, target: row });
  fireEvent.keyDown(row, { key: "F2" });
  expect(onEntryKeyDown).toHaveBeenLastCalledWith(file, expect.objectContaining({ key: "F2" }));
  fireEvent.contextMenu(tree, { clientX: 27, clientY: 130 });
  expect(onContext).toHaveBeenLastCalledWith(null, { x: 27, y: 130, target: tree });
  fireEvent.scroll(tree);
  expect(onScroll).toHaveBeenCalledOnce();
});

it("keeps the same scroll anchor and focused path when another folder adds rows", () => {
  const folder: TreeEntry = { path: "chapters", name: "chapters", kind: "directory" };
  const child: TreeEntry = { path: "chapters/intro.tex", name: "intro.tex", kind: "file" };
  const files = Array.from({ length: 50 }, (_, index): TreeEntry => ({
    path: `file-${index}.tex`, name: `file-${index}.tex`, kind: "file",
  }));
  const props = { selected: null, onOpen: vi.fn(), onExpand: vi.fn(), onContext: vi.fn() };
  const view = render(<FileTree {...props} expanded={{}} entries={[folder, ...files]} />);
  const tree = screen.getByRole("tree");
  tree.scrollTop = 18 * 28 + 5;
  fireEvent.scroll(tree);
  const focused = screen.getByRole("treeitem", { name: "file-17.tex" });
  focused.focus();
  view.rerender(<FileTree {...props} expanded={{ chapters: true }} entries={[folder, child, ...files]} />);
  expect(tree.scrollTop).toBe(19 * 28 + 5);
  expect(focused).toHaveFocus();
  expect(focused).toHaveAttribute("tabindex", "0");
});

it("keeps a focused file visible and identified across pin and unpin reordering", () => {
  const entries = Array.from({ length: 60 }, (_, index): TreeEntry => ({
    path: `file-${index}.tex`, name: `file-${index}.tex`, kind: "file",
  }));
  const file = entries[30];
  const props = { selected: null, expanded: {}, onOpen: vi.fn(), onExpand: vi.fn(), onContext: vi.fn() };
  const view = render(<FileTree {...props} entries={entries} />);
  const tree = screen.getByRole("tree");
  tree.scrollTop = 28 * 28;
  fireEvent.scroll(tree);
  const row = screen.getByRole("treeitem", { name: file.name });
  row.focus();

  view.rerender(<FileTree {...props} entries={[file, ...entries.filter((entry) => entry !== file)]}
    pinnedPaths={new Set([file.path])} pinnedLabel="Pinned" />);
  expect(tree.scrollTop).toBe(0);
  expect(row).toHaveFocus();
  expect(row).toHaveAccessibleDescription("Pinned");
  expect(row.closest(".explorer-tree-item")?.querySelector(".explorer-pin-indicator")).toBeInTheDocument();

  view.rerender(<FileTree {...props} entries={entries} />);
  expect(tree.scrollTop).toBeGreaterThan(0);
  expect(row).toHaveFocus();
  expect(row).not.toHaveAttribute("aria-description");
  expect(row.closest(".explorer-tree-item")?.querySelector(".explorer-pin-indicator")).toBeNull();
  expect(props.onOpen).not.toHaveBeenCalled();
});

function dataTransfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: "all",
    dropEffect: "none",
    get types() { return Array.from(data.keys()); },
    getData: (type: string) => data.get(type) ?? "",
    setData: (type: string, value: string) => { data.set(type, value); },
  };
}

const dragFolder: TreeEntry = { path: "chapters", name: "chapters", kind: "directory" };
const dragNested: TreeEntry = { path: "chapters/methods", name: "methods", kind: "directory" };
const dragFile: TreeEntry = { path: "chapters/intro.tex", name: "intro.tex", kind: "file" };
const dragRootFile: TreeEntry = { path: "main.tex", name: "main.tex", kind: "file" };

function DragTree({
  onMove, onExpand = vi.fn(), workspaceId = "workspace", entries = [dragFolder, dragNested, dragFile, dragRootFile],
}: {
  onMove: (entry: TreeEntry, directory: string) => void;
  onExpand?: (entry: TreeEntry) => void;
  workspaceId?: string;
  entries?: TreeEntry[];
}) {
  const drag = useExplorerDrag({ workspaceId, enabled: true, onMove });
  return <>
    <div {...drag.rootProps} data-testid="project-root" />
    <FileTree entries={entries} selected={null} expanded={{ chapters: true }} drag={drag}
      onOpen={vi.fn()} onContext={vi.fn()} onExpand={onExpand} />
  </>;
}

it("offers an internal file move and expands a collapsed destination while hovering", () => {
  vi.useFakeTimers();
  try {
    const onMove = vi.fn();
    const onExpand = vi.fn();
    render(<DragTree onMove={onMove} onExpand={onExpand} />);
    const source = screen.getByRole("treeitem", { name: "main.tex" });
    const target = screen.getByRole("treeitem", { name: "methods" });
    const transfer = dataTransfer();
    expect(source.closest(".explorer-tree-item")).toHaveAttribute("draggable", "true");

    fireEvent.dragStart(source, { dataTransfer: transfer });
    expect(transfer.effectAllowed).toBe("move");
    expect(source.closest(".explorer-tree-item")).toHaveAttribute("data-explorer-drag-source");
    fireEvent.dragOver(target, { dataTransfer: transfer });
    expect(target.closest(".explorer-tree-item")).toHaveAttribute("data-explorer-drop-target");
    expect(transfer.dropEffect).toBe("move");
    act(() => vi.advanceTimersByTime(600));
    expect(onExpand).toHaveBeenCalledExactlyOnceWith(dragNested);
    fireEvent.drop(target, { dataTransfer: transfer });
    expect(onMove).toHaveBeenCalledExactlyOnceWith(dragRootFile, "chapters/methods");
    expect(target.closest(".explorer-tree-item")).not.toHaveAttribute("data-explorer-drop-target");
  } finally {
    vi.useRealTimers();
  }
});

it("moves a nested entry to the root and ignores self, same-parent, descendant and foreign drops", () => {
  const onMove = vi.fn();
  render(<DragTree onMove={onMove} />);
  const folder = screen.getByRole("treeitem", { name: "chapters" });
  const nested = screen.getByRole("treeitem", { name: "methods" });
  const file = screen.getByRole("treeitem", { name: "intro.tex" });
  const root = screen.getByTestId("project-root");

  for (const [source, target] of [[folder, folder], [folder, nested], [file, folder], [folder, root]]) {
    const transfer = dataTransfer();
    fireEvent.dragStart(source, { dataTransfer: transfer });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    expect(transfer.dropEffect).toBe("none");
    fireEvent.drop(target, { dataTransfer: transfer });
  }
  const external = dataTransfer();
  external.setData(explorerDragType, "another-window");
  fireEvent.dragOver(root, { dataTransfer: external });
  fireEvent.drop(root, { dataTransfer: external });
  expect(onMove).not.toHaveBeenCalled();

  const transfer = dataTransfer();
  fireEvent.dragStart(nested, { dataTransfer: transfer });
  fireEvent.dragOver(root, { dataTransfer: transfer });
  expect(root).toHaveAttribute("data-explorer-drop-target");
  fireEvent.drop(root, { dataTransfer: transfer });
  expect(onMove).toHaveBeenCalledExactlyOnceWith(dragNested, "");
});

it("keeps a native drag source mounted during virtual scrolling and invalidates it on workspace switch", () => {
  const entries = [dragRootFile, ...Array.from({ length: 60 }, (_, index): TreeEntry => ({
    path: `file-${index}.tex`, name: `file-${index}.tex`, kind: "file",
  })), dragFolder];
  const onMove = vi.fn();
  const view = render(<DragTree entries={entries} onMove={onMove} />);
  const source = screen.getByRole("treeitem", { name: "main.tex" });
  const tree = screen.getByRole("tree");
  const transfer = dataTransfer();
  fireEvent.dragStart(source, { dataTransfer: transfer });
  tree.scrollTop = 42 * 28;
  fireEvent.scroll(tree);
  expect(source).toBeInTheDocument();

  view.rerender(<DragTree entries={entries} onMove={onMove} workspaceId="other" />);
  const folder = screen.getByRole("treeitem", { name: "chapters" });
  fireEvent.drop(folder, { dataTransfer: transfer });
  expect(onMove).not.toHaveBeenCalled();
  expect(source).not.toBeInTheDocument();
});
