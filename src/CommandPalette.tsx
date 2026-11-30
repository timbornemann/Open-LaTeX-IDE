import { Search, X } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t, type Language } from "./i18n";
import { Button, Dialog, IconButton, TextField } from "./ui";
import "./commandPalette.css";

export type PaletteCommand = {
  id: string;
  label: string;
  group?: string;
  description?: string;
  keywords?: readonly string[];
  shortcut?: string;
  enabled?: boolean;
  action: () => unknown;
};

type CommandSection = { label?: string; commands: PaletteCommand[] };

function searchText(value: string, language: Language) {
  return value
    .toLocaleLowerCase(language)
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .replaceAll("ß", "ss")
    .trim()
    .replace(/\s+/g, " ");
}

function containsLetters(text: string, letters: string) {
  if (letters.length < 3 || !/^\p{Letter}{3,}$/u.test(letters)) return false;
  let index = 0;
  for (const letter of text) {
    if (letter === letters[index] && ++index === letters.length) return true;
  }
  return false;
}

function relevance(command: PaletteCommand, query: string, words: string[], language: Language) {
  const title = searchText(command.label, language);
  const shortcut = searchText(command.shortcut ?? "", language);
  const details = searchText(
    [command.group, command.description, ...(command.keywords ?? []), shortcut].filter(Boolean).join(" "),
    language,
  );
  const titleWords = title.split(/[^\p{Letter}\p{Number}]+/u);
  let score = title === query || shortcut === query ? 100
    : title.startsWith(query) ? 45
    : title.includes(query) ? 20 : 0;
  for (const word of words) {
    if (titleWords.includes(word)) score += 16;
    else if (titleWords.some((candidate) => candidate.startsWith(word))) score += 12;
    else if (title.includes(word)) score += 8;
    else if (details.includes(word)) score += 4;
    else if (containsLetters(title, word)) score += 1;
    else return 0;
  }
  return score;
}

function commandSections(
  commands: PaletteCommand[], recentIds: readonly string[], query: string, language: Language,
): CommandSection[] {
  const term = searchText(query, language);
  if (term) {
    const words = term.split(" ");
    const matches = commands
      .map((command) => ({ command, score: relevance(command, term, words, language) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => Number(a.command.enabled === false) - Number(b.command.enabled === false) || b.score - a.score);
    return matches.length ? [{ commands: matches.map(({ command }) => command) }] : [];
  }

  const available = commands.filter((command) => command.enabled !== false);
  const recent = new Set(recentIds);
  const byId = new Map(available.map((command) => [command.id, command]));
  const recentCommands = Array.from(recent).flatMap((id) => {
    const command = byId.get(id);
    return command ? [command] : [];
  });
  const groups = new Map<string | undefined, PaletteCommand[]>();
  for (const command of available) {
    if (recent.has(command.id)) continue;
    const group = groups.get(command.group);
    if (group) group.push(command);
    else groups.set(command.group, [command]);
  }
  const sections = Array.from(groups, ([label, items]) => ({ label, commands: items }));
  return recentCommands.length
    ? [{ label: t(language, "paletteRecent"), commands: recentCommands }, ...sections]
    : sections;
}

export function CommandPalette({
  language, commands, recentIds, onClose, onExecute,
}: {
  language: Language;
  commands: PaletteCommand[];
  recentIds?: readonly string[];
  onClose: () => void;
  onExecute: (command: PaletteCommand) => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const searchBox = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const sections = useMemo(
    () => commandSections(commands, recentIds ?? [], query, language),
    [commands, recentIds, query, language],
  );
  const matches = sections.flatMap((section) => section.commands);
  const available = matches.filter((command) => command.enabled !== false);
  const active = available.find((command) => command.id === selectedId) ?? available[0];
  const optionId = (command: PaletteCommand) => `${listId}-${encodeURIComponent(command.id)}`;
  const activeId = active ? optionId(active) : undefined;

  useLayoutEffect(() => {
    if (!activeId || !list.current) return;
    const option = document.getElementById(activeId);
    if (!option) return;
    const viewport = list.current.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    const zoom = list.current.currentCSSZoom || 1;
    if (row.top < viewport.top) list.current.scrollTop += (row.top - viewport.top) / zoom;
    else if (row.bottom > viewport.bottom) list.current.scrollTop += (row.bottom - viewport.bottom) / zoom;
  }, [activeId]);

  function changeQuery(value: string) {
    setQuery(value);
    setSelectedId(null);
    if (list.current) list.current.scrollTop = 0;
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !available.length) return;
    if (query && (event.key === "Home" || event.key === "End")) return;
    const index = available.findIndex((command) => command.id === active?.id);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % available.length; break;
      case "ArrowUp": next = (index - 1 + available.length) % available.length; break;
      case "Home": next = 0; break;
      case "End": next = available.length - 1; break;
      case "PageUp": next = Math.max(0, index - 6); break;
      case "PageDown": next = Math.min(available.length - 1, index + 6); break;
      case "Enter":
        if (active) {
          event.preventDefault();
          onExecute(active);
        }
        return;
      default: return;
    }
    event.preventDefault();
    setSelectedId(available[next].id);
  }

  const placeholder = t(language, "commandPlaceholder");

  return (
    <Dialog
      title={t(language, "commandPalette")}
      className="command-palette-dialog"
      onClose={onClose}
      actions={
        <div className="palette-key-hints">
          <span><kbd>↑</kbd><kbd>↓</kbd>{t(language, "paletteNavigate")}</span>
          <span><kbd>Enter</kbd>{t(language, "paletteRun")}</span>
          <span><kbd>Esc</kbd>{t(language, "close")}</span>
        </div>
      }
    >
      <div className="palette-query" ref={searchBox}>
        <Search size={18} aria-hidden="true" />
        <TextField
          label={placeholder}
          placeholder={placeholder}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          aria-controls={listId}
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
        />
        {query && (
          <IconButton icon={<X size={15} aria-hidden="true" />} label={t(language, "paletteClear")} onClick={() => {
            changeQuery("");
            searchBox.current?.querySelector("input")?.focus();
          }} />
        )}
      </div>
      <div className="palette-results" ref={list} id={listId} role="listbox" aria-label={t(language, "commandPalette")}>
        {sections.map((section, index) => {
          const headingId = `${listId}-group-${index}`;
          return (
            <div className="palette-group" key={headingId} role={section.label ? "group" : undefined} aria-labelledby={section.label ? headingId : undefined}>
              {section.label && <div id={headingId} className="palette-group-label">{section.label}</div>}
              {section.commands.map((command) => {
                const id = optionId(command);
                const disabled = command.enabled === false;
                const description = disabled ? t(language, "paletteUnavailable") : command.description;
                return (
                  <Button
                    key={command.id}
                    id={id}
                    className="palette-command"
                    kind="quiet"
                    type="button"
                    role="option"
                    aria-label={command.label}
                    aria-selected={id === activeId}
                    aria-disabled={disabled}
                    aria-describedby={description ? `${id}-description` : undefined}
                    disabled={disabled}
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onPointerMove={() => { if (!disabled) setSelectedId(command.id); }}
                    onClick={() => { if (!disabled) onExecute(command); }}
                  >
                    <span className="palette-command-content">
                      <span className="palette-command-label">{command.label}</span>
                      {description && <span className="palette-command-detail" id={`${id}-description`}>{description}</span>}
                    </span>
                    {command.shortcut && <kbd className="palette-shortcut">{command.shortcut}</kbd>}
                  </Button>
                );
              })}
            </div>
          );
        })}
      </div>
      {!matches.length && <p className="palette-empty" role="status">{t(language, "noCommands")}</p>}
    </Dialog>
  );
}
