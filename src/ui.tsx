import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type TextareaHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Pin, X } from "lucide-react";
import { t, type Key, type Language } from "./i18n";
import type { MenuAnchor } from "./Menu";
const LanguageContext = createContext<Language>("en");
export function UILanguage({
  language,
  children,
}: {
  language: Language;
  children: ReactNode;
}) {
  return (
    <LanguageContext.Provider value={language}>
      {children}
    </LanguageContext.Provider>
  );
}
function useLocalized() {
  const language = useContext(LanguageContext);
  return (key: Key) => t(language, key);
}

export function Button({
  children,
  kind = "normal",
  className = "",
  ...props
}: ComponentPropsWithRef<"button"> & {
  kind?: "normal" | "primary" | "quiet" | "danger";
}) {
  return (
    <button className={`button button-${kind} ${className}`.trim()} {...props}>
      {children}
    </button>
  );
}
export function IconButton({
  icon,
  label,
  ...props
}: ComponentPropsWithRef<"button"> & {
  icon: ReactNode;
  label: string;
}) {
  return (
    <button
      className="icon-button"
      type="button"
      title={label}
      aria-label={label}
      {...props}
    >
      {icon}
    </button>
  );
}
export function TextField({
  label,
  ...props
}: ComponentPropsWithRef<"input"> & { label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input aria-label={label} {...props} />
    </label>
  );
}
export function TextAreaField({
  label,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <textarea aria-label={label} {...props} />
    </label>
  );
}
export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  );
}
const dialogStack: HTMLElement[] = [];
const backgroundState = new Map<
  HTMLElement,
  { inert: boolean; ariaHidden: string | null }
>();

function setInert(element: HTMLElement, inert: boolean) {
  element.inert = inert;
  if (inert) element.setAttribute("inert", "");
  else element.removeAttribute("inert");
}

function visibleFocusable(dialog: HTMLElement): HTMLElement[] {
  return [
    ...dialog.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], details > summary:first-of-type, [tabindex]",
    ),
  ].filter((candidate) => {
    if (
      candidate.matches(":disabled") ||
      Number(candidate.getAttribute("tabindex")) < 0 ||
      candidate.getAttribute("aria-disabled") === "true"
    )
      return false;
    for (
      let node: HTMLElement | null = candidate;
      node && node !== dialog;
      node = node.parentElement
    ) {
      if (
        node.hidden ||
        node.hasAttribute("inert") ||
        node.getAttribute("aria-hidden") === "true" ||
        (node instanceof HTMLDetailsElement && !node.open &&
          !node.querySelector(":scope > summary")?.contains(candidate))
      )
        return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden")
        return false;
    }
    return true;
  });
}

function synchronizeDialogs() {
  const top = dialogStack.at(-1);
  for (const child of [...document.body.children]) {
    if (!(child instanceof HTMLElement)) continue;
    if (!backgroundState.has(child))
      backgroundState.set(child, {
        inert: child.hasAttribute("inert"),
        ariaHidden: child.getAttribute("aria-hidden"),
      });
    const isTop = top?.parentElement === child;
    setInert(child, !!top && !isTop);
    if (top && !isTop) child.setAttribute("aria-hidden", "true");
    else {
      const original = backgroundState.get(child)!;
      if (original.ariaHidden === null) child.removeAttribute("aria-hidden");
      else child.setAttribute("aria-hidden", original.ariaHidden);
    }
  }
  if (!top) {
    for (const [child, original] of backgroundState) {
      setInert(child, original.inert);
      if (original.ariaHidden === null) child.removeAttribute("aria-hidden");
      else child.setAttribute("aria-hidden", original.ariaHidden);
    }
    backgroundState.clear();
  }
}

export function Dialog({
  title,
  children,
  onClose,
  actions,
  dismissible = true,
  className,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  actions?: ReactNode;
  dismissible?: boolean;
  className?: string;
}) {
  const localized = useLocalized();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = ref.current;
    if (element) dialogStack.push(element);
    synchronizeDialogs();
    const focusable = element ? visibleFocusable(element) : [];
    (
      focusable.find((target) => !!target.closest(".dialog-content")) ??
      focusable[0] ??
      element
    )?.focus();
    const key = (event: KeyboardEvent) => {
      if (dialogStack.at(-1) !== ref.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (dismissibleRef.current) closeRef.current();
      }
      if (event.key === "Tab") {
        const targets = ref.current ? visibleFocusable(ref.current) : [];
        if (!targets.length) {
          ref.current?.focus();
          event.preventDefault();
          return;
        }
        const first = targets[0],
          last = targets[targets.length - 1];
        if (!targets.includes(document.activeElement as HTMLElement)) {
          (event.shiftKey ? last : first).focus();
          event.preventDefault();
        } else if (event.shiftKey && document.activeElement === first) {
          last.focus();
          event.preventDefault();
        } else if (!event.shiftKey && document.activeElement === last) {
          first.focus();
          event.preventDefault();
        }
      }
    };
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      if (element) {
        const index = dialogStack.indexOf(element);
        if (index >= 0) dialogStack.splice(index, 1);
      }
      synchronizeDialogs();
      const top = dialogStack.at(-1);
      if (top) {
        const target =
          previous?.isConnected && top.contains(previous)
            ? previous
            : (visibleFocusable(top)[0] ?? top);
        target.focus();
      } else if (previous?.isConnected) previous.focus();
    };
  }, []);
  return createPortal(
    <div
      className="modal-backdrop"
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        if (dismissible && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-label={title}
        className={className ? "dialog " + className : "dialog"}
      >
        <header>
          <h2>{title}</h2>
          {dismissible && (
            <IconButton icon="×" label={localized("close")} onClick={onClose} />
          )}
        </header>
        <div className="dialog-content">{children}</div>
        {actions && <footer>{actions}</footer>}
      </div>
    </div>,
    document.body,
  );
}
export type TabDropTarget<Id extends string> = { id: Id; side: "before" | "after" };

function showTab(strip: HTMLElement, tab: HTMLElement) {
  const area = strip.getBoundingClientRect();
  const item = (tab.closest(".tab-wrap") ?? tab).getBoundingClientRect();
  const zoom = strip.currentCSSZoom || 1;
  if (item.left < area.left) strip.scrollLeft += (item.left - area.left) / zoom;
  else if (item.right > area.right) strip.scrollLeft += (item.right - area.right) / zoom;
}

function tabDropTarget<Id extends string>(strip: HTMLElement, x: number): TabDropTarget<Id> | null {
  let last: Id | undefined;
  for (const tab of strip.querySelectorAll<HTMLElement>("[data-tab-id]")) {
    const id = tab.dataset.tabId as Id;
    const rect = tab.getBoundingClientRect();
    if (x <= rect.right) return { id, side: x < rect.left + rect.width / 2 ? "before" : "after" };
    last = id;
  }
  return last === undefined ? null : { id: last, side: "after" };
}

export function Tabs<Id extends string>({
  items,
  selected,
  onSelect,
  onClose,
  onDragStart,
  scrollable = false,
  onContext,
  drop,
  label,
  orientation = "horizontal",
  idPrefix,
}: {
  items: {
    id: Id;
    label: string;
    accessibleLabel?: string;
    title?: string;
    dirty?: boolean;
    pinned?: boolean;
    icon?: ReactNode;
  }[];
  selected: Id;
  onSelect: (id: Id) => void;
  onClose?: (id: Id) => void;
  onDragStart?: (id: Id, event: React.DragEvent<HTMLButtonElement>) => void;
  scrollable?: boolean;
  onContext?: (id: Id, anchor: MenuAnchor) => void;
  drop?: {
    type: string;
    onDrop: (event: React.DragEvent<HTMLDivElement>, target: TabDropTarget<Id> | null) => void;
  };
  label?: string;
  orientation?: "horizontal" | "vertical";
  idPrefix?: string;
}) {
  const localized = useLocalized();
  const strip = useRef<HTMLDivElement>(null);
  const lastTabFocus = useRef<HTMLElement | null>(null);
  const dragPoint = useRef<number | null>(null);
  const dragFrame = useRef<number | null>(null);
  const [dropTarget, setDropTarget] = useState<TabDropTarget<Id> | null>(null);
  const selectedIndex = items.findIndex((item) => item.id === selected);

  function updateDropTarget(element: HTMLElement, x: number) {
    const next = tabDropTarget<Id>(element, x);
    setDropTarget((previous) =>
      previous?.id === next?.id && previous?.side === next?.side ? previous : next);
  }

  function scrollDuringDrag() {
    const element = strip.current;
    const x = dragPoint.current;
    if (!element || x === null) {
      dragFrame.current = null;
      return;
    }
    const rect = element.getBoundingClientRect();
    const edge = Math.min(rect.width / 3, 32 * (element.currentCSSZoom || 1));
    const distance = x < rect.left + edge ? x - rect.left - edge
      : x > rect.right - edge ? x - rect.right + edge : 0;
    const previous = element.scrollLeft;
    if (distance !== 0 && edge > 0) {
      element.scrollLeft += Math.sign(distance) * Math.min(14, 14 * Math.abs(distance) / edge);
    }
    if (element.scrollLeft === previous) {
      dragFrame.current = null;
      return;
    }
    updateDropTarget(element, x);
    dragFrame.current = requestAnimationFrame(scrollDuringDrag);
  }

  function clearDrop() {
    dragPoint.current = null;
    if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current);
    dragFrame.current = null;
    setDropTarget(null);
  }

  function reveal(tab: HTMLElement) {
    if (scrollable && strip.current) showTab(strip.current, tab);
  }

  useEffect(() => {
    const element = strip.current;
    if (!scrollable || !element) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaX || !event.deltaY || element.scrollWidth <= element.clientWidth)
        return;
      const scale = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? element.clientWidth : 1;
      const previous = element.scrollLeft;
      element.scrollLeft += event.deltaY * scale;
      if (element.scrollLeft !== previous) event.preventDefault();
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [scrollable]);

  useLayoutEffect(() => {
    const element = strip.current;
    if (!scrollable || !element || selectedIndex < 0) return;
    const reveal = () => {
      const tab = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (tab) showTab(element, tab);
    };
    reveal();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [scrollable, selected, selectedIndex]);

  useLayoutEffect(() => {
    const element = strip.current;
    const focused = lastTabFocus.current;
    if (!scrollable || !element || !focused || element.contains(focused)) return;
    lastTabFocus.current = null;
    if (element.ownerDocument.activeElement !== element.ownerDocument.body) return;
    const next = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? element;
    next.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!drop) return;
    window.addEventListener("dragend", clearDrop);
    return () => {
      window.removeEventListener("dragend", clearDrop);
      if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current);
      dragFrame.current = null;
      dragPoint.current = null;
    };
  }, [drop?.type]);

  return (
    <div
      className={scrollable ? "tabs tabs-scrollable" : "tabs"}
      ref={strip}
      role="tablist"
      aria-label={label}
      aria-orientation={orientation}
      tabIndex={scrollable ? -1 : undefined}
      onFocusCapture={scrollable ? (event) => {
        if (event.target instanceof HTMLElement && event.target !== event.currentTarget)
          lastTabFocus.current = event.target;
      } : undefined}
      onBlurCapture={scrollable ? (event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) lastTabFocus.current = null;
      } : undefined}
      onDragOver={drop ? (event) => {
        if (!event.dataTransfer.types.includes(drop.type)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        dragPoint.current = event.clientX;
        updateDropTarget(event.currentTarget, event.clientX);
        if (scrollable && dragFrame.current === null) dragFrame.current = requestAnimationFrame(scrollDuringDrag);
      } : undefined}
      onDragLeave={drop ? (event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) clearDrop();
      } : undefined}
      onDrop={drop ? (event) => {
        if (!event.dataTransfer.types.includes(drop.type)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = tabDropTarget<Id>(event.currentTarget, event.clientX);
        clearDrop();
        drop.onDrop(event, target);
      } : undefined}
      onKeyDown={(event) => {
        if (!items.length || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
        const advance = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
        const retreat = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
        const next =
          event.key === advance
            ? (selectedIndex + 1) % items.length
            : event.key === retreat
              ? selectedIndex < 0 ? items.length - 1 : (selectedIndex - 1 + items.length) % items.length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : -1;
        if (next >= 0) {
          event.preventDefault();
          const tab = event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[next];
          onSelect(items[next].id);
          if (tab) {
            reveal(tab);
            tab.focus({ preventScroll: scrollable });
          }
        }
      }}
    >
      {items.map((item) => (
        <div
          className="tab-wrap"
          key={item.id}
          data-tab-id={item.id}
          data-drop-side={dropTarget?.id === item.id ? dropTarget.side : undefined}
          onContextMenu={onContext ? (event) => {
            const target = event.currentTarget.querySelector<HTMLElement>('[role="tab"]');
            if (!target) return;
            event.preventDefault();
            event.stopPropagation();
            onContext(item.id, { x: event.clientX, y: event.clientY, target });
          } : undefined}
        >
          <button
            type="button"
            role="tab"
            id={idPrefix ? idPrefix + "-" + item.id : undefined}
            aria-controls={idPrefix ? idPrefix + "-" + item.id + "-panel" : undefined}
            aria-label={[
              item.accessibleLabel ?? item.label,
              item.pinned && localized("tabPinned"),
              item.dirty && localized("modified"),
            ].filter(Boolean).join(" · ")}
            title={item.title ?? item.accessibleLabel ?? item.label}
            tabIndex={selected === item.id ? 0 : -1}
            aria-selected={selected === item.id}
            className={`tab ${selected === item.id ? "active" : ""}`}
            draggable={!!onDragStart}
            onDragStart={(event) => onDragStart?.(item.id, event)}
            onFocus={scrollable ? (event) => reveal(event.currentTarget) : undefined}
            onKeyDown={onContext ? (event) => {
              if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
              event.preventDefault();
              event.stopPropagation();
              const target = event.currentTarget;
              const rect = target.getBoundingClientRect();
              onContext(item.id, { x: rect.left, y: rect.bottom, target });
            } : undefined}
            onClick={(event) => {
              reveal(event.currentTarget);
              onSelect(item.id);
            }}
            onAuxClick={scrollable && onClose ? (event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              onClose(item.id);
            } : undefined}
          >
            {item.icon && <span aria-hidden="true" className="tab-icon">{item.icon}</span>}
            {item.pinned && <span aria-hidden="true" className="tab-pin"><Pin size={13} /></span>}
            <span className="tab-title">{item.label}</span>
            {item.dirty && (
              <span aria-label={localized("modified")} className="dirty-dot">
                ●
              </span>
            )}
          </button>
          {onClose && (
            <IconButton
              icon={<X size={14} aria-hidden="true" />}
              label={`${localized("close")} ${item.accessibleLabel ?? item.label}`}
              onClick={() => onClose(item.id)}
            />
          )}
        </div>
      ))}
    </div>
  );
}
export function TreeRow({
  label,
  description,
  depth,
  selected,
  expanded,
  directory,
  icon,
  disclosure,
  busy,
  focused,
  onFocus,
  onClick,
  onExpand,
}: {
  label: string;
  description?: string;
  depth: number;
  selected: boolean;
  expanded?: boolean;
  directory: boolean;
  icon?: ReactNode;
  disclosure?: ReactNode;
  busy?: boolean;
  focused?: boolean;
  onFocus?: () => void;
  onClick: () => void;
  onExpand?: () => void;
}) {
  return (
    <div
      className={`tree-row ${selected ? "selected" : ""}`}
      onClick={onClick}
      style={{
        paddingInlineStart: `calc(var(--space-2) + min(${depth} * var(--space-4), var(--tree-indent-limit, 100%)))`,
      }}
    >
      <span
        className="tree-disclosure"
        aria-hidden="true"
        onClick={(event) => {
          if (directory && onExpand) {
            event.stopPropagation();
            onExpand();
          }
        }}
      >
        {disclosure ?? (directory ? (expanded ? "▾" : "▸") : "·")}
      </span>
      <button
        className="tree-label"
        role="treeitem"
        aria-level={depth + 1}
        aria-description={description}
        aria-selected={selected}
        aria-expanded={directory ? !!expanded : undefined}
        aria-busy={busy || undefined}
        tabIndex={focused ? 0 : -1}
        onFocus={onFocus}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            onClick();
            return;
          }
          if (
            directory &&
            ((event.key === "ArrowRight" && !expanded) ||
              (event.key === "ArrowLeft" && expanded))
          ) {
            event.preventDefault();
            onExpand?.();
          }
        }}
        title={description ? `${label}\n${description}` : label}
      >
        {icon ? (
          <>
            <span className="tree-entry-icon" aria-hidden="true">{icon}</span>
            <span className="tree-entry-name">{label}</span>
          </>
        ) : label}
      </button>
    </div>
  );
}
export function Splitter({
  orientation,
  label,
  value,
  onChange,
  min = 15,
  max = 85,
}: {
  orientation: "vertical" | "horizontal";
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
}) {
  const drag = useRef(false);
  return (
    <div
      className={`splitter splitter-${orientation}`}
      role="separator"
      aria-label={label}
      tabIndex={0}
      aria-orientation={orientation === "vertical" ? "vertical" : "horizontal"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      onKeyDown={(event) => {
        const delta =
          orientation === "vertical"
            ? event.key === "ArrowRight"
              ? 2
              : event.key === "ArrowLeft"
                ? -2
                : 0
            : event.key === "ArrowDown"
              ? 2
              : event.key === "ArrowUp"
                ? -2
                : 0;
        if (delta) {
          event.preventDefault();
          onChange(Math.min(max, Math.max(min, value + delta)));
        }
      }}
      onPointerDown={(event) => {
        drag.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        const parent = event.currentTarget.parentElement;
        if (!parent) return;
        const rect = parent.getBoundingClientRect();
        const next =
          orientation === "vertical"
            ? ((event.clientX - rect.left) / rect.width) * 100
            : ((event.clientY - rect.top) / rect.height) * 100;
        onChange(Math.min(max, Math.max(min, next)));
      }}
      onPointerUp={() => {
        drag.current = false;
      }}
      onPointerCancel={() => {
        drag.current = false;
      }}
    />
  );
}
export function Notice({
  kind = "info",
  children,
}: {
  kind?: "info" | "error" | "warning" | "success";
  children: ReactNode;
}) {
  return (
    <div
      className={`notice notice-${kind}`}
      role={kind === "error" ? "alert" : "status"}
    >
      {children}
    </div>
  );
}
export function DiffReview({
  changes,
}: {
  changes: { path: string; before: string; after: string }[];
}) {
  const localized = useLocalized();
  return (
    <div className="diff-review">
      {changes.map((change) => (
        <section key={change.path}>
          <h3>{change.path}</h3>
          <div className="diff-columns">
            <div>
              <small>{localized("before")}</small>
              <pre>{change.before}</pre>
            </div>
            <div>
              <small>{localized("after")}</small>
              <pre>{change.after}</pre>
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}
