import { ChevronDown, ChevronRight, File, Folder, FolderOpen, Pin } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TreeEntry } from "./bridge";
import type { ExplorerDrag } from "./explorerDrag";
import { parentDirectory } from "./explorerPaths";
import { TreeRow } from "./ui";

const rowHeight = 28;
const overscan = 8;
const hoverExpandDelay = 600;

function revealRow(index: number, scrollTop: number, height: number, maxScroll: number) {
  const top = index * rowHeight;
  return Math.max(0, Math.min(maxScroll,
    top < scrollTop ? top : Math.max(scrollTop, top + rowHeight - height),
  ));
}

export type ExplorerContextAnchor = {
  x: number;
  y: number;
  target: HTMLElement;
};

function branchGuides(path: string, lastChildren: Map<string, string>) {
  const guides: boolean[] = [];
  for (let parent = parentDirectory(path); parent; parent = parentDirectory(path)) {
    guides.push(lastChildren.get(parent) === path);
    path = parent;
  }
  return guides.reverse();
}

export function FileTree({
  entries,
  expanded,
  selected,
  cutPath,
  pinnedPaths,
  pinnedLabel,
  label,
  loading,
  drag,
  onOpen,
  onExpand,
  onContext,
  onEntryKeyDown,
  onScroll,
}: {
  entries: TreeEntry[];
  expanded: Record<string, boolean>;
  selected: string | null;
  cutPath?: string | null;
  pinnedPaths?: ReadonlySet<string>;
  pinnedLabel?: string;
  label?: string;
  loading?: Record<string, boolean>;
  drag?: ExplorerDrag;
  onOpen: (entry: TreeEntry) => void;
  onExpand: (entry: TreeEntry) => void;
  onContext: (entry: TreeEntry | null, anchor: ExplorerContextAnchor) => void;
  onEntryKeyDown?: (entry: TreeEntry | null, event: React.KeyboardEvent<HTMLDivElement>) => void;
  onScroll?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const previousEntries = useRef(entries);
  const previousPinnedPaths = useRef(pinnedPaths);
  const pendingKeyboardFocus = useRef(false);
  const scrollOffset = useRef(0);
  const dragScrollFrame = useRef<number | null>(null);
  const dragScrollY = useRef<number | null>(null);
  const onExpandRef = useRef(onExpand);
  onExpandRef.current = onExpand;
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(400);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);

  const { indices, lastChildren } = useMemo(() => {
    const indices = new Map<string, number>();
    const lastChildren = new Map<string, string>();
    for (const [index, entry] of entries.entries()) {
      indices.set(entry.path, index);
      lastChildren.set(parentDirectory(entry.path), entry.path);
    }
    return { indices, lastChildren };
  }, [entries]);

  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver((items) => setHeight(items[0].contentRect.height));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);

  const maxScroll = Math.max(0, entries.length * rowHeight - height);
  const first = Math.floor(Math.min(scrollTop, maxScroll) / rowHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(entries.length, first + Math.ceil(height / rowHeight) + overscan);
  const currentIndex = indices.get(focusedPath ?? selected ?? "");
  const reorderedPinIndex = focusedPath &&
    (previousPinnedPaths.current?.has(focusedPath) ?? false) !== (pinnedPaths?.has(focusedPath) ?? false)
    ? currentIndex : undefined;
  const focusedIndex = currentIndex !== undefined && currentIndex >= start && currentIndex < end
    ? currentIndex
    : first;
  const renderedRows = entries.slice(start, end).map((entry, offset) => ({ entry, index: start + offset }));
  const dragIndex = drag?.source ? indices.get(drag.source.path) : undefined;
  // Keep the drag source and a focused file being reordered mounted until the viewport catches up.
  for (const index of new Set([dragIndex, reorderedPinIndex])) {
    if (index !== undefined && (index < start || index >= end))
      renderedRows.push({ entry: entries[index], index });
  }
  if (renderedRows.length > end - start) renderedRows.sort((a, b) => a.index - b.index);

  const hoveredFolder = drag?.target ? entries[indices.get(drag.target) ?? -1] : undefined;
  const collapsedTarget = hoveredFolder?.kind === "directory" && !expanded[hoveredFolder.path] ? hoveredFolder : undefined;
  useEffect(() => {
    if (!collapsedTarget) return;
    const timer = window.setTimeout(() => onExpandRef.current(collapsedTarget), hoverExpandDelay);
    return () => window.clearTimeout(timer);
  }, [collapsedTarget]);

  const stopDragScroll = useCallback(() => {
    dragScrollY.current = null;
    if (dragScrollFrame.current !== null) cancelAnimationFrame(dragScrollFrame.current);
    dragScrollFrame.current = null;
  }, []);
  useEffect(() => {
    if (!drag?.source) stopDragScroll();
    return stopDragScroll;
  }, [drag?.source, stopDragScroll]);

  function scrollDuringDrag() {
    dragScrollFrame.current = null;
    const node = host.current;
    const y = dragScrollY.current;
    if (!node || y === null) return;
    const { top, bottom, height } = node.getBoundingClientRect();
    const margin = Math.min(rowHeight, height / 4);
    if (!margin || y < top || y > bottom) return;
    const speed = y < top + margin ? -Math.ceil((top + margin - y) / 3)
      : y > bottom - margin ? Math.ceil((y - bottom + margin) / 3) : 0;
    if (!speed) return;
    const before = node.scrollTop;
    node.scrollTop += speed;
    if (node.scrollTop === before) return;
    drag?.clearTarget();
    dragScrollFrame.current = requestAnimationFrame(scrollDuringDrag);
  }

  useLayoutEffect(() => {
    const previous = previousEntries.current;
    previousPinnedPaths.current = pinnedPaths;
    const node = host.current;
    if (previous === entries || !node) return;
    previousEntries.current = entries;
    const previousTop = scrollOffset.current;
    const revealPin = reorderedPinIndex !== undefined && node.contains(node.ownerDocument.activeElement);
    if (previousTop === 0 && !revealPin) return;
    const anchorIndex = Math.floor(previousTop / rowHeight);
    let path = previous[anchorIndex]?.path;
    while (path && !indices.has(path)) path = parentDirectory(path);
    const index = path ? indices.get(path) : undefined;
    const nextTop = revealPin ? revealRow(reorderedPinIndex, previousTop, height, maxScroll)
      : Math.min(maxScroll, index === undefined ? previousTop : index * rowHeight + previousTop % rowHeight);
    if (nextTop !== previousTop) {
      node.scrollTop = nextTop;
      scrollOffset.current = nextTop;
      setScrollTop(nextTop);
    }
  }, [entries, height, indices, maxScroll, pinnedPaths, reorderedPinIndex]);

  useLayoutEffect(() => {
    if (!pendingKeyboardFocus.current) return;
    const target = host.current?.querySelector<HTMLElement>(
      `[data-tree-index="${focusedIndex}"] .tree-label`,
    );
    if (target) {
      target.focus({ preventScroll: true });
      pendingKeyboardFocus.current = false;
    }
  }, [focusedIndex, start, end]);

  function rowFor(target: EventTarget) {
    const row = target instanceof Element ? target.closest<HTMLElement>("[data-tree-index]") : null;
    return row && host.current?.contains(row) ? row : null;
  }

  function dropDirectory(target: EventTarget) {
    const row = rowFor(target);
    if (!row) return "";
    const entry = entries[Number(row.dataset.treeIndex)];
    return entry?.kind === "directory" ? entry.path : undefined;
  }

  function stepFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    const row = rowFor(event.target);
    const current = Number(row?.dataset.treeIndex);
    const entry = entries[current] ?? null;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      const target = row?.querySelector<HTMLElement>(".tree-label") ?? event.currentTarget;
      const rect = target.getBoundingClientRect();
      onContext(entry, { x: rect.left, y: rect.bottom, target });
      return;
    }
    onEntryKeyDown?.(entry, event);
    if (event.defaultPrevented || !entry) return;

    let next = current;
    switch (event.key) {
      case "ArrowUp": next = Math.max(0, current - 1); break;
      case "ArrowDown": next = Math.min(entries.length - 1, current + 1); break;
      case "Home": next = 0; break;
      case "End": next = entries.length - 1; break;
      case "ArrowRight":
        if (expanded[entry.path] && parentDirectory(entries[current + 1]?.path ?? "") === entry.path)
          next = current + 1;
        break;
      case "ArrowLeft": next = indices.get(parentDirectory(entry.path)) ?? current; break;
      default: return;
    }
    event.preventDefault();
    if (next === current) return;
    pendingKeyboardFocus.current = true;
    setFocusedPath(entries[next].path);
    const top = revealRow(next, scrollTop, height, maxScroll);
    if (top !== scrollTop) {
      host.current?.scrollTo({ top });
      scrollOffset.current = top;
      setScrollTop(top);
    }
  }

  return (
    <div
      className="tree-scroll explorer-tree"
      role="tree"
      aria-label={label}
      aria-busy={entries.length === 0 && loading?.[""] ? true : undefined}
      tabIndex={entries.length === 0 ? 0 : -1}
      data-explorer-drop-target={drag?.target === "" ? "" : undefined}
      ref={host}
      onDragOver={drag ? (event) => {
        if (!drag.over(event, dropDirectory(event.target))) return;
        dragScrollY.current = event.clientY;
        if (dragScrollFrame.current === null) dragScrollFrame.current = requestAnimationFrame(scrollDuringDrag);
      } : undefined}
      onDragLeave={drag ? (event) => {
        if (drag.leave(event)) stopDragScroll();
      } : undefined}
      onDrop={drag ? (event) => {
        stopDragScroll();
        drag.drop(event, dropDirectory(event.target));
      } : undefined}
      onScroll={(event) => {
        scrollOffset.current = event.currentTarget.scrollTop;
        setScrollTop(scrollOffset.current);
        onScroll?.();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        const row = rowFor(event.target);
        const entry = entries[Number(row?.dataset.treeIndex)] ?? null;
        const target = row?.querySelector<HTMLElement>(".tree-label") ?? event.currentTarget;
        target.focus({ preventScroll: true });
        onContext(entry, { x: event.clientX, y: event.clientY, target });
      }}
      onKeyDown={stepFocus}
    >
      <div className="explorer-tree-list" style={{ height: entries.length * rowHeight }}>
        {renderedRows.map(({ entry, index }) => {
          const guides = branchGuides(entry.path, lastChildren);
          const directory = entry.kind === "directory";
          const open = directory && !!expanded[entry.path];
          const busy = directory && open && !!loading?.[entry.path];
          const pinned = !directory && pinnedPaths?.has(entry.path);
          const Icon = directory ? open ? FolderOpen : Folder : File;
          return (
            <div
              key={entry.path}
              data-tree-index={index}
              data-cut={cutPath === entry.path ? "" : undefined}
              data-explorer-pinned={pinned ? "" : undefined}
              data-explorer-drag-source={drag?.source?.path === entry.path ? "" : undefined}
              data-explorer-drop-target={drag?.target === entry.path ? "" : undefined}
              draggable={drag?.enabled}
              className="explorer-tree-item"
              style={{ top: index * rowHeight }}
              onDragStart={drag ? (event) => drag.start(event, entry) : undefined}
              onDragEnd={drag ? drag.end : undefined}
            >
              <span className="explorer-guides" aria-hidden="true">
                {guides.map((last, level) => (
                  <span
                    key={level}
                    className={level === guides.length - 1
                      ? `explorer-guide branch ${last ? "last" : "continues"}`
                      : `explorer-guide ${last ? "" : "continues"}`}
                  />
                ))}
              </span>
              <TreeRow
                label={entry.name}
                description={pinned ? pinnedLabel : undefined}
                depth={guides.length}
                directory={directory}
                expanded={open}
                busy={busy}
                icon={<Icon size={16} className={directory ? "explorer-folder-icon" : "explorer-file-icon"} />}
                disclosure={directory ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : false}
                selected={selected === entry.path}
                focused={focusedIndex === index}
                onFocus={() => setFocusedPath(entry.path)}
                onClick={() => onOpen(entry)}
                onExpand={() => onExpand(entry)}
              />
              {pinned && <Pin size={12} className="explorer-pin-indicator" aria-hidden="true" />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
