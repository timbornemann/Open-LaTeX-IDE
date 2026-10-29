import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FileTree } from "../FileTree";

it("moves keyboard focus across virtual rows without opening documents", () => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  HTMLElement.prototype.scrollTo = vi.fn();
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
