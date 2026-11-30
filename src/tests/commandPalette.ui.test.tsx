import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette, type PaletteCommand } from "../CommandPalette";
import { UILanguage } from "../ui";

describe("command palette keyboard operation", () => {
  it("focuses the query and executes the filtered command with Enter", () => {
    const settings = vi.fn();
    const build = vi.fn();
    const execute = vi.fn((command: PaletteCommand) => command.action());
    render(
      <UILanguage language="en">
        <CommandPalette
          language="en"
          commands={[
            { id: "pdf", label: "Build PDF", action: build },
            { id: "settings", label: "Settings", action: settings },
          ]}
          onClose={vi.fn()}
          onExecute={execute}
        />
      </UILanguage>,
    );
    const query = screen.getByRole("combobox", { name: "Type a command" });
    expect(query).toHaveFocus();
    fireEvent.change(query, { target: { value: "Settings" } });
    expect(screen.getByRole("option", { name: "Settings" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(query, { key: "Enter" });
    expect(settings).toHaveBeenCalledOnce();
    expect(build).not.toHaveBeenCalled();
  });

  it("navigates options without moving focus and announces no matches", () => {
    const execute = vi.fn();
    render(
      <UILanguage language="de">
        <CommandPalette
          language="de"
          commands={[
            { id: "open", label: "Öffnen", action: vi.fn() },
            { id: "build", label: "Bauen", action: vi.fn() },
            { id: "settings", label: "Einstellungen", action: vi.fn() },
          ]}
          onClose={vi.fn()}
          onExecute={execute}
        />
      </UILanguage>,
    );
    const query = screen.getByRole("combobox", { name: "Befehl eingeben" });
    fireEvent.keyDown(query, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: "Bauen" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(query, { key: "End" });
    expect(screen.getByRole("option", { name: "Einstellungen" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(query, { key: "Home" });
    expect(screen.getByRole("option", { name: "Öffnen" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(query).toHaveFocus();
    fireEvent.change(query, { target: { value: "unbekannt" } });
    expect(screen.getByRole("status")).toHaveTextContent("Keine passenden Befehle");
    fireEvent.keyDown(query, { key: "Enter" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("groups recent commands and ranks case- and accent-insensitive cross-field matches", () => {
    const execute = vi.fn();
    render(
      <UILanguage language="de">
        <CommandPalette
          language="de"
          commands={[
            { id: "build", label: "PDF-Vorschau erstellen", group: "Erstellen", keywords: ["exportieren"], action: vi.fn() },
            { id: "open", label: "Projektordner öffnen", group: "Datei", shortcut: "Ctrl+Shift+O", action: vi.fn() },
            { id: "settings", label: "Einstellungen", group: "Ansicht", action: vi.fn() },
          ]}
          recentIds={["settings", "removed", "settings"]}
          onClose={vi.fn()}
          onExecute={execute}
        />
      </UILanguage>,
    );
    expect(screen.getByRole("group", { name: "Zuletzt verwendet" })).toContainElement(
      screen.getByRole("option", { name: "Einstellungen" }),
    );
    expect(screen.queryByRole("group", { name: "Ansicht" })).not.toBeInTheDocument();
    const query = screen.getByRole("combobox");
    fireEvent.change(query, { target: { value: "offnen DATEI" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    const open = screen.getByRole("option", { name: "Projektordner öffnen" });
    expect(open).toHaveTextContent("Ctrl+Shift+O");
    expect(query).toHaveAttribute("aria-activedescendant", open.id);
    fireEvent.change(query, { target: { value: "pdf exp" } });
    expect(screen.getByRole("option", { name: "PDF-Vorschau erstellen" })).toHaveAttribute("aria-selected", "true");
    fireEvent.change(query, { target: { value: "CTRL+SHIFT+O" } });
    expect(screen.getByRole("option", { name: "Projektordner öffnen" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Suche leeren" }));
    expect(query).toHaveFocus();
    expect(query).toHaveValue("");
  });

  it("explains unavailable matches and executes only an available choice", () => {
    const execute = vi.fn();
    render(
      <UILanguage language="en">
        <CommandPalette
          language="en"
          commands={[
            { id: "new", label: "New PDF", enabled: false, action: vi.fn() },
            { id: "open", label: "Open PDF", action: vi.fn() },
          ]}
          onClose={vi.fn()}
          onExecute={execute}
        />
      </UILanguage>,
    );
    expect(screen.queryByRole("option", { name: "New PDF" })).not.toBeInTheDocument();
    const query = screen.getByRole("combobox");
    fireEvent.change(query, { target: { value: "new" } });
    const unavailable = screen.getByRole("option", { name: "New PDF" });
    expect(unavailable).toHaveAccessibleDescription("Unavailable");
    expect(unavailable).toBeDisabled();
    expect(query).not.toHaveAttribute("aria-activedescendant");
    fireEvent.keyDown(query, { key: "Enter" });
    expect(execute).not.toHaveBeenCalled();
    fireEvent.change(query, { target: { value: "pdf" } });
    fireEvent.keyDown(query, { key: "ArrowDown" });
    fireEvent.keyDown(query, { key: "Enter" });
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "open" }));
  });

  it("restores focus to the palette trigger after Escape", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <UILanguage language="en">
          <button onClick={() => setOpen(true)}>Open palette</button>
          {open && <CommandPalette language="en" commands={[]} onClose={() => setOpen(false)} onExecute={vi.fn()} />}
        </UILanguage>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open palette" });
    trigger.focus();
    fireEvent.click(trigger);
    const query = screen.getByRole("combobox");
    expect(query).toHaveFocus();
    fireEvent.keyDown(query, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
