import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ComponentPropsWithRef,
  type InputHTMLAttributes,
  type TextareaHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { t, type Key, type Language } from "./i18n";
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
}: ButtonHTMLAttributes<HTMLButtonElement> & {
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
}: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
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
export function Tabs<Id extends string>({
  items,
  selected,
  onSelect,
  onClose,
  onDragStart,
  label,
  orientation = "horizontal",
  idPrefix,
}: {
  items: {
    id: Id;
    label: string;
    accessibleLabel?: string;
    dirty?: boolean;
    icon?: ReactNode;
  }[];
  selected: Id;
  onSelect: (id: Id) => void;
  onClose?: (id: Id) => void;
  onDragStart?: (id: Id, event: React.DragEvent<HTMLButtonElement>) => void;
  label?: string;
  orientation?: "horizontal" | "vertical";
  idPrefix?: string;
}) {
  const localized = useLocalized();
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={label}
      aria-orientation={orientation}
      onKeyDown={(event) => {
        if (!items.length) return;
        const index = items.findIndex((item) => item.id === selected);
        const advance = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
        const retreat = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
        const next =
          event.key === advance
            ? (index + 1) % items.length
            : event.key === retreat
              ? (index - 1 + items.length) % items.length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : -1;
        if (next >= 0) {
          event.preventDefault();
          onSelect(items[next].id);
          event.currentTarget
            .querySelectorAll<HTMLElement>("[role=tab]")
            [next]?.focus();
        }
      }}
    >
      {items.map((item) => (
        <div className="tab-wrap" key={item.id}>
          <button
            type="button"
            role="tab"
            id={idPrefix ? idPrefix + "-" + item.id : undefined}
            aria-controls={idPrefix ? idPrefix + "-" + item.id + "-panel" : undefined}
            aria-label={`${item.accessibleLabel ?? item.label}${item.dirty ? ` · ${localized("modified")}` : ""}`}
            title={item.accessibleLabel ?? item.label}
            tabIndex={selected === item.id ? 0 : -1}
            aria-selected={selected === item.id}
            className={`tab ${selected === item.id ? "active" : ""}`}
            draggable={!!onDragStart}
            onDragStart={(event) => onDragStart?.(item.id, event)}
            onClick={() => onSelect(item.id)}
          >
            {item.icon && <span aria-hidden="true" className="tab-icon">{item.icon}</span>}
            {item.label}
            {item.dirty && (
              <span aria-label={localized("modified")} className="dirty-dot">
                ●
              </span>
            )}
          </button>
          {onClose && (
            <IconButton
              icon="×"
              label={`${localized("close")} ${item.label}`}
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
        paddingInlineStart: `calc(var(--space-2) + ${depth} * var(--space-4))`,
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
        title={label}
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
