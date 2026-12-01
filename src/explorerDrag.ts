import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import type { TreeEntry } from "./bridge";
import { containsEntry, parentDirectory } from "./explorerPaths";

export const explorerDragType = "application/x-open-latex-ide-explorer-entry";

type SurfaceEvent = DragEvent<HTMLDivElement>;
type DragSession = { workspaceId: string; entry: TreeEntry; token: string };
let nextToken = 0;

function isMoveTarget(entry: TreeEntry, directory: string | undefined): directory is string {
  return directory !== undefined && directory !== parentDirectory(entry.path) &&
    (entry.kind !== "directory" || !containsEntry(entry.path, directory));
}

export function useExplorerDrag({
  workspaceId, enabled, onMove,
}: {
  workspaceId: string | null | undefined;
  enabled: boolean;
  onMove: (entry: TreeEntry, directory: string) => void;
}) {
  const session = useRef<DragSession | null>(null);
  const [source, setSource] = useState<TreeEntry | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const clearTarget = useCallback(() => setTarget(null), []);
  const end = useCallback(() => {
    session.current = null;
    setSource(null);
    clearTarget();
  }, [clearTarget]);

  useEffect(() => {
    if (session.current && (!enabled || session.current.workspaceId !== workspaceId)) end();
  }, [enabled, workspaceId, end]);

  useEffect(() => {
    if (!source) return;
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
      window.removeEventListener("blur", end);
    };
  }, [source, end]);

  function localDrag(event: SurfaceEvent) {
    const active = session.current;
    return enabled && active && active.workspaceId === workspaceId &&
      Array.from(event.dataTransfer?.types ?? []).includes(explorerDragType) ? active : null;
  }

  function start(event: SurfaceEvent, entry: TreeEntry) {
    if (!enabled || !workspaceId || !event.dataTransfer) return;
    const token = String(++nextToken);
    event.dataTransfer.setData(explorerDragType, token);
    event.dataTransfer.effectAllowed = "move";
    session.current = { workspaceId, entry, token };
    setSource(entry);
    clearTarget();
  }

  function over(event: SurfaceEvent, directory: string | undefined) {
    const active = localDrag(event);
    if (!active) return false;
    event.preventDefault();
    event.stopPropagation();
    const allowed = isMoveTarget(active.entry, directory);
    event.dataTransfer.dropEffect = allowed ? "move" : "none";
    setTarget(allowed ? directory : null);
    return true;
  }

  function leave(event: SurfaceEvent) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return false;
    clearTarget();
    return true;
  }

  function drop(event: SurfaceEvent, directory: string | undefined) {
    const active = localDrag(event);
    if (!active) return;
    event.preventDefault();
    event.stopPropagation();
    const token = event.dataTransfer.getData(explorerDragType);
    end();
    if (token === active.token && isMoveTarget(active.entry, directory)) onMove(active.entry, directory);
  }

  return {
    enabled: enabled && !!workspaceId,
    source,
    target,
    start,
    over,
    leave,
    drop,
    end,
    clearTarget,
    rootProps: {
      "data-explorer-drop-target": target === "" ? "" : undefined,
      onDragOver: (event: SurfaceEvent) => over(event, ""),
      onDragLeave: leave,
      onDrop: (event: SurfaceEvent) => drop(event, ""),
    },
  };
}

export type ExplorerDrag = ReturnType<typeof useExplorerDrag>;
