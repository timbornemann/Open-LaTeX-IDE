import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  icon?: ReactNode;
}

export type MenuAnchor = { x: number; y: number; target: HTMLElement; restoreFocus?: () => void };

export function anchoredPanelPosition(element: HTMLElement, x: number, y: number) {
  const margin = 8;
  const zoom = element.currentCSSZoom || 1;
  const maxWidth = Math.max(0, window.innerWidth - margin * 2);
  const maxHeight = Math.max(0, window.innerHeight - margin * 2);
  const width = Math.min(element.offsetWidth * zoom, maxWidth);
  const height = Math.min(element.scrollHeight * zoom, maxHeight);
  return {
    left: Math.max(margin, Math.min(x, window.innerWidth - width - margin)) / zoom,
    top: Math.max(margin, Math.min(y, window.innerHeight - height - margin)) / zoom,
    maxWidth: maxWidth / zoom,
    maxHeight: maxHeight / zoom,
  };
}

export function Menu({
  label,
  mnemonic,
  actions,
  context,
  onDismiss,
}: {
  label: string;
  mnemonic?: string;
  actions: MenuAction[];
  context?: MenuAnchor;
  onDismiss?: () => void;
}) {
  const [triggerOpen, setOpen] = useState(false);
  const open = context !== undefined || triggerOpen;
  const [submenuId, setSubmenuId] = useState<string | null>(null);
  const [submenuPosition, setSubmenuPosition] = useState({ left: 0, top: 0, maxWidth: 320, maxHeight: 0 });
  const [panelPosition, setPanelPosition] = useState<{ left: number; top: number; maxHeight: number; maxWidth?: number }>(
    { left: 0, top: 0, maxHeight: 0 },
  );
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

  function focusAnchor() {
    if (context?.restoreFocus) context.restoreFocus();
    else (context?.target ?? triggerRef.current)?.focus({ preventScroll: true });
  }

  function close(restoreFocus: boolean) {
    setOpen(false);
    setSubmenuId(null);
    if (restoreFocus) focusAnchor();
    onDismiss?.();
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
    focusAnchor();
    void action.onSelect();
  }

  useLayoutEffect(() => {
    if (!open || (!context && !focusWhenOpen.current)) return;
    const entries = buttons("root");
    const last = focusWhenOpen.current === "last";
    focusItem("root", last ? entries.length - 1 : 0, last ? -1 : 1);
    focusWhenOpen.current = null;
  }, [open, context]);

  useLayoutEffect(() => {
    if (!open) return;
    function placePanel() {
      if (context && panelRef.current) {
        const position = anchoredPanelPosition(panelRef.current, context.x, context.y);
        setPanelPosition((previous) =>
          previous.left === position.left && previous.top === position.top &&
          previous.maxHeight === position.maxHeight && previous.maxWidth === position.maxWidth ? previous : position);
        return;
      }
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const rect = trigger.getBoundingClientRect();
      const zoom = panel.currentCSSZoom || 1;
      const margin = 8;
      const maxWidth = Math.max(0, window.innerWidth - margin * 2) / zoom;
      const width = Math.min(panel.offsetWidth || 320, maxWidth) * zoom;
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)) / zoom;
      const top = Math.max(margin, Math.min(rect.bottom + 4 * zoom, window.innerHeight - margin));
      const maxHeight = Math.max(0, window.innerHeight - top - margin) / zoom;
      setPanelPosition((previous) =>
        previous.left === left && previous.top === top / zoom &&
          previous.maxWidth === maxWidth && previous.maxHeight === maxHeight
          ? previous : { left, top: top / zoom, maxWidth, maxHeight });
    }
    function changedViewport() {
      setSubmenuId(null);
      placePanel();
    }
    placePanel();
    const observer = context && typeof ResizeObserver !== "undefined" && panelRef.current
      ? new ResizeObserver(placePanel)
      : null;
    if (observer && panelRef.current) observer.observe(panelRef.current);
    window.addEventListener("resize", changedViewport);
    document.addEventListener("scroll", changedViewport, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", changedViewport);
      document.removeEventListener("scroll", changedViewport, true);
    };
  }, [open, context, actions.length]);

  useLayoutEffect(() => {
    if (!open || !submenuActions || !submenuRef.current) return;
    const anchor = buttons("root").find((button) => button.dataset.actionId === submenuId);
    if (!anchor) return;
    const panel = submenuRef.current;
    const anchorRect = anchor.getBoundingClientRect();
    const zoom = panel.currentCSSZoom || 1;
    const margin = 8;
    const viewportWidth = Math.max(0, window.innerWidth - margin * 2);
    const viewportHeight = Math.max(0, window.innerHeight - margin * 2);
    const preferredWidth = Math.min(320 * zoom, viewportWidth);
    const height = Math.min((panel.scrollHeight || 200) * zoom, viewportHeight);
    const right = anchorRect.right + 4 * zoom;
    const left = anchorRect.left - 4 * zoom;
    const rightSpace = window.innerWidth - margin - right;
    const leftSpace = left - margin;
    const preferRight = rightSpace >= preferredWidth || rightSpace >= leftSpace;
    const sideSpace = preferRight ? rightSpace : leftSpace;
    const fitsSide = sideSpace >= Math.min(150 * zoom, preferredWidth);
    const width = fitsSide ? Math.min(sideSpace, preferredWidth) : preferredWidth;
    const x = fitsSide ? (preferRight ? right : left - width)
      : Math.max(margin, Math.min(anchorRect.left, window.innerWidth - width - margin));
    const y = Math.max(margin, Math.min(anchorRect.top, window.innerHeight - height - margin));
    setSubmenuPosition({ left: x / zoom, top: y / zoom, maxWidth: width / zoom, maxHeight: viewportHeight / zoom });
    if (focusSubmenu.current) {
      focusItem("sub", 0);
      focusSubmenu.current = false;
    }
  }, [open, submenuId, submenuActions]);

  useEffect(() => {
    if (context) return;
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
  }, [mnemonic, open, context]);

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
  }, [open, context, onDismiss]);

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
          title={action.description ? `${action.label} — ${action.description}` : context ? action.label : undefined}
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
          {action.icon && <span aria-hidden="true" className="menu-item-icon">{action.icon}</span>}
          <span className="menu-item-copy"><span className="menu-item-label">{action.label}</span>{action.description && <span className="menu-item-description" aria-hidden="true">{action.description}</span>}</span>
          {action.shortcut && <kbd className="menu-shortcut" aria-hidden="true">{action.shortcut}</kbd>}
          {hasChildren && <span className="menu-chevron" aria-hidden="true">›</span>}
        </button>
      </div>
    );
  }

  const content = (
    <div className="menu-root" ref={rootRef}>
      {!context && <button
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
      >{label}</button>}
      {open && <div id={menuId} className={context ? "menu-panel context-menu" : "menu-panel"} role="menu" aria-label={label} ref={panelRef} style={panelPosition} onKeyDown={(event) => onMenuKey(event, "root")}>
        {actions.map((action) => renderItem(action, "root"))}
      </div>}
      {open && submenuActions && createPortal(
        <div className="menu-panel menu-submenu" role="menu" aria-label={submenu?.label} ref={submenuRef} style={submenuPosition} onKeyDown={(event) => onMenuKey(event, "sub")}>
          {submenuActions.map((action) => renderItem(action, "sub"))}
        </div>, document.body)}
    </div>
  );
  return context ? createPortal(content, document.body) : content;
}
