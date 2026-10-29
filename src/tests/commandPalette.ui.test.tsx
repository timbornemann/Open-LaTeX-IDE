import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../CommandPalette";
import { UILanguage } from "../ui";

describe("command palette keyboard operation", () => {
  it("focuses the query and executes the filtered command with Enter", () => {
    const settings = vi.fn();
    const build = vi.fn();
    const execute = vi.fn((action: () => unknown) => action());
    render(
      <UILanguage language="en">
        <CommandPalette
          language="en"
          commands={[
            { label: "Build PDF", action: build },
            { label: "Settings", action: settings },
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
            { label: "Öffnen", action: vi.fn() },
            { label: "Bauen", action: vi.fn() },
            { label: "Einstellungen", action: vi.fn() },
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
});
