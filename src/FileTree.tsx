import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TreeEntry } from "./bridge";
import { TreeRow } from "./ui";

const rowHeight = 28;
export function FileTree({
  entries,
  expanded,
  selected,
  onOpen,
  onExpand,
  onContext,
}: {
  entries: TreeEntry[];
  expanded: Record<string, boolean>;
  selected: string | null;
  onOpen: (entry: TreeEntry) => void;
  onExpand: (entry: TreeEntry) => void;
  onContext: (entry: TreeEntry) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const pendingKeyboardFocus = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);
  const [focusedIndex, setFocusedIndex] = useState(0);
  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver((items) =>
      setHeight(items[0].contentRect.height),
    );
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 8);
  const count = Math.ceil(height / rowHeight) + 16;
  const end = Math.min(entries.length, start + count);
  useLayoutEffect(() => {
    if (
      !pendingKeyboardFocus.current ||
      focusedIndex < start ||
      focusedIndex >= end
    )
      return;
    host.current
      ?.querySelector<HTMLElement>(
        `[data-tree-index="${focusedIndex}"] .tree-label`,
      )
      ?.focus();
    pendingKeyboardFocus.current = false;
  }, [focusedIndex, start, end]);
  function stepFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowUp", "ArrowDown"].includes(event.key) || !entries.length)
      return;
    const active = document.activeElement?.closest(
      "[data-tree-index]",
    ) as HTMLElement | null;
    if (!active) return;
    const current = Number(active.dataset.treeIndex);
    const next = Math.max(
      0,
      Math.min(
        entries.length - 1,
        current + (event.key === "ArrowDown" ? 1 : -1),
      ),
    );
    event.preventDefault();
    if (next === current) return;
    pendingKeyboardFocus.current = true;
    setFocusedIndex(next);
    const top = Math.max(
      0,
      Math.min(
        next * rowHeight - height / 2,
        entries.length * rowHeight - height,
      ),
    );
    host.current?.scrollTo({ top });
    setScrollTop(top);
  }
  return (
    <div
      className="tree-scroll"
      role="tree"
      ref={host}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      onKeyDown={stepFocus}
    >
      <div style={{ height: entries.length * rowHeight, position: "relative" }}>
        {entries.slice(start, end).map((entry, offset) => (
          <div
            key={entry.path}
            data-tree-index={start + offset}
            style={{
              position: "absolute",
              top: (start + offset) * rowHeight,
              left: 0,
              right: 0,
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              onContext(entry);
            }}
          >
            <TreeRow
              label={entry.name}
              depth={entry.path.split("/").length - 1}
              directory={entry.kind === "directory"}
              expanded={expanded[entry.path]}
              selected={selected === entry.path}
              focused={focusedIndex === start + offset}
              onFocus={() => setFocusedIndex(start + offset)}
              onClick={() => onOpen(entry)}
              onExpand={() => onExpand(entry)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
