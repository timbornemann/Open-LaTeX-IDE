import {
  ClipboardPaste, Copy, CopyPlus, FilePlus2, FolderOpen, FolderPlus, Link,
  ListTree, Pencil, Pin, PinOff, Scissors, Star, Trash2, type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TreeEntry } from "./bridge";
import { t, type Key, type Language } from "./i18n";
import { anchoredPanelPosition, Menu, type MenuAction, type MenuAnchor } from "./Menu";
import { Button, Notice, TextField } from "./ui";

export type ExplorerCommand =
  | "open" | "toggle" | "newFile" | "newFolder" | "rename" | "cut" | "copy"
  | "paste" | "duplicate" | "copyPath" | "copyRelativePath" | "reveal" | "setMain"
  | "togglePin" | "delete";

export function ExplorerMenu({
  language, entry, anchor, expanded, canPaste, isMain, isPinned, onDismiss, onAction,
}: {
  language: Language;
  entry: TreeEntry | null;
  anchor: MenuAnchor;
  expanded: boolean;
  canPaste: boolean;
  isMain: boolean;
  isPinned?: boolean;
  onDismiss: () => void;
  onAction: (command: ExplorerCommand) => void;
}) {
  const actions: MenuAction[] = [];
  function action(
    id: ExplorerCommand,
    label: Key,
    Icon: LucideIcon,
    options?: Pick<MenuAction, "separatorBefore" | "shortcut"> & { enabled?: boolean },
  ) {
    actions.push({
      id,
      label: t(language, label),
      icon: <Icon size={15} />,
      enabled: true,
      ...options,
      onSelect: () => onAction(id),
    });
  }

  if (entry?.kind === "file") {
    action("open", "explorerOpen", FolderOpen, { shortcut: "Enter" });
    if (/\.(tex|ltx)$/i.test(entry.path))
      action("setMain", "explorerSetMain", Star, { enabled: !isMain });
    action("togglePin", isPinned ? "explorerUnpin" : "explorerPin", isPinned ? PinOff : Pin);
  } else {
    if (entry)
      action("toggle", expanded ? "explorerCollapse" : "explorerExpand", ListTree);
    action("newFile", "newFile", FilePlus2, { separatorBefore: !!entry });
    action("newFolder", "newFolder", FolderPlus);
  }
  if (entry) {
    action("cut", "explorerCut", Scissors, { separatorBefore: true, shortcut: "Ctrl+X" });
    action("copy", "explorerCopy", Copy, { shortcut: "Ctrl+C" });
  }
  if (entry?.kind !== "file")
    action("paste", "explorerPaste", ClipboardPaste, { enabled: canPaste, shortcut: "Ctrl+V" });
  if (entry) {
    action("duplicate", "explorerDuplicate", CopyPlus);
    action("rename", "rename", Pencil, { shortcut: "F2" });
  }
  action("reveal", "explorerReveal", FolderOpen, { separatorBefore: true });
  action("copyPath", "explorerCopyPath", Link);
  if (entry) {
    action("copyRelativePath", "explorerCopyRelativePath", Link);
    action("delete", "delete", Trash2, { separatorBefore: true, shortcut: "Delete" });
  }

  return <Menu
    label={t(language, entry?.kind === "file" ? "explorerFileActions" : "explorerFolderActions")}
    actions={actions}
    context={anchor}
    onDismiss={onDismiss}
  />;
}

export type ExplorerNameRequest = {
  workspaceId: string;
  action: "rename" | "newFile" | "newFolder";
  parent: string;
  entry?: TreeEntry;
  anchor: MenuAnchor;
};

export function ExplorerNameEditor({
  language, request, onClose, onSubmit,
}: {
  language: Language;
  request: ExplorerNameRequest;
  onClose: () => void;
  onSubmit: (name: string) => Promise<string | undefined>;
}) {
  const title = useId();
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  const [value, setValue] = useState(request.entry?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [position, setPosition] = useState({ left: request.anchor.x, top: request.anchor.y, maxHeight: 0, maxWidth: 0 });

  useLayoutEffect(() => {
    const node = form.current;
    if (!node) return;
    function place() {
      const rect = request.anchor.target.isConnected ? request.anchor.target.getBoundingClientRect() : null;
      setPosition(anchoredPanelPosition(
        node!, rect?.width ? rect.left : request.anchor.x, rect?.height ? rect.bottom + 4 : request.anchor.y,
      ));
    }
    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    place();
    const input = node.querySelector("input");
    input?.focus({ preventScroll: true });
    if (input && request.entry) {
      const dot = request.entry.kind === "file" ? request.entry.name.lastIndexOf(".") : -1;
      input.setSelectionRange(0, dot > 0 ? dot : request.entry.name.length);
    }
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
    };
  }, [request]);

  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (!pending.current && !form.current?.contains(event.target as Node)) onClose();
    }
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [onClose]);

  async function submit() {
    if (pending.current) return;
    const name = value.trim();
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
      setError(t(language, "explorerInvalidName"));
      return;
    }
    pending.current = true;
    setBusy(true);
    try {
      const message = await onSubmit(name);
      if (message) setError(message);
      else onClose();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function closeAndFocus() {
    onClose();
    request.anchor.target.focus({ preventScroll: true });
  }

  return createPortal(
    <form
      ref={form}
      className="menu-panel explorer-name-editor"
      style={position}
      role="dialog"
      aria-labelledby={title}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !pending.current) {
          event.preventDefault();
          event.stopPropagation();
          closeAndFocus();
        }
      }}
    >
      <strong id={title}>{t(language, request.action)}</strong>
      <TextField
        label={t(language, "explorerEntryName")}
        value={value}
        readOnly={busy}
        onChange={(event) => { setValue(event.target.value); setError(undefined); }}
      />
      {error && <Notice kind="error">{error}</Notice>}
      <div className="explorer-name-actions">
        <Button type="button" disabled={busy} onClick={closeAndFocus}>{t(language, "cancel")}</Button>
        <Button type="submit" kind="primary" disabled={busy || !value.trim()}>{t(language, "confirm")}</Button>
      </div>
    </form>,
    document.body,
  );
}
