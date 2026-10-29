import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";

export interface MenuAction {
  id: string;
  label: string;
  shortcut?: string;
  enabled: boolean;
  onSelect: () => void | Promise<void>;
  children?: MenuAction[];
  separatorBefore?: boolean;
  description?: string;
}

export function Menu({
  label,
  mnemonic,
  actions,
}: {
  label: string;
  mnemonic?: string;
  actions: MenuAction[];
}) {
  const [open, setOpen] = useState(false);
  const [submenuId, setSubmenuId] = useState<string | null>(null);
  const [submenuPosition, setSubmenuPosition] = useState({ left: 0, top: 0 });
  const [panelPosition, setPanelPosition] = useState({ left: 0, top: 0, maxHeight: 0 });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const focusWhenOpen = useRef<"first" | "last" | null>(null);
  const focusSubmenu = useRef(false);
  const menuId = useId();
  const submenu = actions.find((action) => action.id === submenuId);
  const submenuActions = submenu?.enabled ? submenu.children : undefined;

  function buttons(level: "root" | "sub") {
    const panel = level === "root" ? panelRef.current : submenuRef.current;
    return [...(panel?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  }

  function focusItem(level: "root" | "sub", index: number, direction = 1) {
    const entries = buttons(level);
    if (!entries.length) return;
    for (let count = 0; count < entries.length; count++) {
      const candidate = entries[(index + count * direction + entries.length * 2) % entries.length];
      if (candidate.getAttribute("aria-disabled") !== "true") {
        candidate.focus();
        if (level === "root" && candidate.dataset.actionId !== submenuId) setSubmenuId(null);
        return;
      }
    }
  }

  function close(restoreFocus: boolean) {
    setOpen(false);
    setSubmenuId(null);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function openMenu(focus: "first" | "last" = "first") {
    focusWhenOpen.current = focus;
    setOpen(true);
  }

  function activate(action: MenuAction) {
    if (!action.enabled) return;
    if (action.children) {
      if (!action.children.some((child) => child.enabled)) return;
      if (submenuId === action.id && submenuRef.current) {
        focusItem("sub", 0);
        return;
      }
      focusSubmenu.current = true;
      setSubmenuId(action.id);
      return;
    }
    // Unmount and dismiss before a native picker or a dialog can take focus.
    flushSync(() => close(false));
    triggerRef.current?.focus();
    void action.onSelect();
  }

  useLayoutEffect(() => {
    if (!open || !focusWhenOpen.current) return;
    const entries = buttons("root");
    focusItem("root", focusWhenOpen.current === "first" ? 0 : entries.length - 1, focusWhenOpen.current === "first" ? 1 : -1);
    focusWhenOpen.current = null;
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    function placePanel() {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 8;
      const width = panelRef.current?.offsetWidth || Math.min(320, window.innerWidth - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      const top = Math.max(margin, Math.min(rect.bottom + 4, window.innerHeight - margin));
      const maxHeight = Math.max(0, window.innerHeight - top - margin);
      setPanelPosition((previous) =>
        previous.left === left && previous.top === top && previous.maxHeight === maxHeight
          ? previous : { left, top, maxHeight });
    }
    function changedViewport() {
      setSubmenuId(null);
      placePanel();
    }
    placePanel();
    window.addEventListener("resize", changedViewport);
    document.addEventListener("scroll", changedViewport, true);
    return () => {
      window.removeEventListener("resize", changedViewport);
      document.removeEventListener("scroll", changedViewport, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !submenuActions || !submenuRef.current) return;
    const anchor = buttons("root").find((button) => button.dataset.actionId === submenuId);
    if (!anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const width = submenuRef.current.offsetWidth || 280;
    const height = submenuRef.current.offsetHeight || 200;
    const margin = 8;
    const right = anchorRect.right + 4;
    const left = anchorRect.left - width - 4;
    const fitRight = right + width <= window.innerWidth - margin;
    const fitLeft = left >= margin;
    const x = fitRight ? right : fitLeft ? left : Math.max(margin, Math.min(anchorRect.left, window.innerWidth - width - margin));
    const y = Math.max(margin, Math.min(anchorRect.top, window.innerHeight - height - margin));
    setSubmenuPosition({ left: x, top: y });
    if (focusSubmenu.current) {
      focusItem("sub", 0);
      focusSubmenu.current = false;
    }
  }, [open, submenuId, submenuActions]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector('[aria-modal="true"]')) return;
      const mnemonicPressed = !!mnemonic && event.altKey && event.key.toLowerCase() === mnemonic.toLowerCase();
      if ((event.key === "F10" && !event.altKey) || mnemonicPressed) {
        event.preventDefault();
        if (open) close(true);
        else openMenu();
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [mnemonic, open]);

  useEffect(() => {
    if (!open) return;
    function isInside(target: Node | null) {
      return !!target && (rootRef.current?.contains(target) || submenuRef.current?.contains(target));
    }
    function pointer(event: PointerEvent) {
      if (!isInside(event.target as Node)) close(false);
    }
    function focus(event: FocusEvent) {
      if (!isInside(event.target as Node)) close(false);
    }
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("focusin", focus, true);
    return () => {
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("focusin", focus, true);
    };
  }, [open]);

  function onMenuKey(event: React.KeyboardEvent<HTMLDivElement>, level: "root" | "sub") {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLButtonElement>("[role=menuitem]");
    if (!button) return;
    const entries = buttons(level);
    const index = entries.indexOf(button);
    const action = (level === "root" ? actions : submenuActions)?.find((entry) => entry.id === button.dataset.actionId);
    if (!action) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (level === "sub") {
        setSubmenuId(null);
        buttons("root").find((entry) => entry.dataset.actionId === submenuId)?.focus();
      } else close(true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusItem(level, index + (event.key === "ArrowDown" ? 1 : -1), event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusItem(level, event.key === "Home" ? 0 : entries.length - 1, event.key === "Home" ? 1 : -1);
    } else if (event.key === "ArrowRight" && level === "root" && action.children) {
      event.preventDefault();
      activate(action);
    } else if (event.key === "ArrowLeft" && level === "sub") {
      event.preventDefault();
      setSubmenuId(null);
      buttons("root").find((entry) => entry.dataset.actionId === submenuId)?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate(action);
    } else if (event.key === "Tab") {
      close(false);
    }
  }

  function renderItem(action: MenuAction, level: "root" | "sub") {
    const hasChildren = !!action.children;
    const enabled = action.enabled && (!hasChildren || action.children!.some((child) => child.enabled));
    return (
      <div className={`menu-item-wrap${action.separatorBefore ? " menu-group-start" : ""}`} role="none" key={action.id}>
        <button
          className="menu-item"
          type="button"
          role="menuitem"
          data-action-id={action.id}
          tabIndex={-1}
          aria-label={action.description ? `${action.label} — ${action.description}` : undefined}
          title={action.description ? `${action.label} — ${action.description}` : undefined}
          aria-keyshortcuts={action.shortcut}
          aria-disabled={!enabled}
          aria-haspopup={hasChildren ? "menu" : undefined}
          aria-expanded={hasChildren ? submenuId === action.id : undefined}
          onPointerEnter={() => {
            if (level === "root") {
              if (hasChildren && enabled) setSubmenuId(action.id);
              else setSubmenuId(null);
            }
          }}
          onClick={() => activate(action)}
        >
          <span className="menu-item-copy"><span className="menu-item-label">{action.label}</span>{action.description && <span className="menu-item-description" aria-hidden="true">{action.description}</span>}</span>
          {action.shortcut && <kbd className="menu-shortcut" aria-hidden="true">{action.shortcut}</kbd>}
          {hasChildren && <span className="menu-chevron" aria-hidden="true">›</span>}
        </button>
      </div>
    );
  }

  return (
    <div className="menu-root" ref={rootRef}>
      <button
        ref={triggerRef}
        className="menu-trigger"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => open ? close(true) : openMenu()}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openMenu(event.key === "ArrowUp" ? "last" : "first");
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            close(true);
          }
        }}
      >{label}</button>
      {open && <div id={menuId} className="menu-panel" role="menu" aria-label={label} ref={panelRef} style={panelPosition} onKeyDown={(event) => onMenuKey(event, "root")}>
        {actions.map((action) => renderItem(action, "root"))}
      </div>}
      {open && submenuActions && createPortal(
        <div className="menu-panel menu-submenu" role="menu" aria-label={submenu?.label} ref={submenuRef} style={{ left: submenuPosition.left, top: submenuPosition.top }} onKeyDown={(event) => onMenuKey(event, "sub")}>
          {submenuActions.map((action) => renderItem(action, "sub"))}
        </div>, document.body)}
    </div>
  );
}
