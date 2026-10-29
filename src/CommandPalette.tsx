import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { t, type Language } from "./i18n";
import { Button, Dialog, TextField } from "./ui";

export type PaletteCommand = { label: string; enabled?: boolean; action: () => unknown };

export function CommandPalette({
  language,
  commands,
  onClose,
  onExecute,
}: {
  language: Language;
  commands: PaletteCommand[];
  onClose: () => void;
  onExecute: (action: PaletteCommand["action"]) => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const listId = useId();
  const matches = useMemo(
    () =>
      commands.filter((command) =>
        command.label.toLocaleLowerCase(language).includes(
          query.trim().toLocaleLowerCase(language),
        ),
      ),
    [commands, language, query],
  );
  const active = Math.min(selected, Math.max(0, matches.length - 1));

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" && matches.length) {
      event.preventDefault();
      setSelected((current) => (current + 1) % matches.length);
    } else if (event.key === "ArrowUp" && matches.length) {
      event.preventDefault();
      setSelected((current) => (current - 1 + matches.length) % matches.length);
    } else if (event.key === "Home" && matches.length) {
      event.preventDefault();
      setSelected(0);
    } else if (event.key === "End" && matches.length) {
      event.preventDefault();
      setSelected(matches.length - 1);
    } else if (event.key === "Enter" && matches[active] && matches[active].enabled !== false) {
      event.preventDefault();
      onExecute(matches[active].action);
    }
  }

  return (
    <Dialog title={t(language, "commandPalette")} onClose={onClose}>
      <TextField
        className="palette-input"
        label={t(language, "commandPlaceholder")}
        autoFocus
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={matches.length ? `${listId}-${active}` : undefined}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelected(0);
        }}
        onKeyDown={onInputKeyDown}
      />
      <div
        className="command-list"
        id={listId}
        role="listbox"
        aria-label={t(language, "commandPalette")}
      >
        {matches.length ? (
          matches.map((command, index) => (
            <Button
              key={`${command.label}-${index}`}
              id={`${listId}-${index}`}
              className={index === active ? "selected" : ""}
              role="option"
              aria-selected={index === active}
              aria-disabled={command.enabled === false}
              disabled={command.enabled === false}
              tabIndex={-1}
              onMouseMove={() => setSelected(index)}
              onClick={() => onExecute(command.action)}
            >
              {command.label}
            </Button>
          ))
        ) : (
          <p className="command-empty" role="status">
            {t(language, "noCommands")}
          </p>
        )}
      </div>
    </Dialog>
  );
}
