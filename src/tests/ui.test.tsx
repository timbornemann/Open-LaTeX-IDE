import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Dialog, DiffReview, Tabs, TreeRow, UILanguage } from "../ui";

describe("shared interaction primitives", () => {
  it("keeps focus inside a dialog while rerendering a controlled input", () => {
    function Example() {
      const [value, setValue] = useState("");
      return (
        <Dialog title="Settings" onClose={() => {}}>
          <input
            aria-label="Name"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <button>Next</button>
        </Dialog>
      );
    }
    render(<Example />);
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "research" } });
    expect(input).toHaveFocus();
    expect(input).toHaveValue("research");
  });

  it("keeps the dialog's disclosure reachable and excludes its collapsed fields from focus wrapping", () => {
    render(
      <Dialog title="Settings" onClose={() => {}}>
        <details>
          <summary>Advanced</summary>
          <input aria-label="Installation path" />
        </details>
      </Dialog>,
    );
    const summary = screen.getByText("Advanced");
    const close = screen.getByRole("button", { name: "Close" });
    expect(summary).toHaveFocus();
    fireEvent.keyDown(summary, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(summary).toHaveFocus();
  });

  it("switches tabs with arrow keys", () => {
    function Example() {
      const [selected, setSelected] = useState("a");
      return (
        <Tabs
          items={[
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ]}
          selected={selected}
          onSelect={setSelected}
        />
      );
    }
    render(<Example />);
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "B" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "Home" });
    expect(screen.getByRole("tab", { name: "A" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "End" });
    expect(screen.getByRole("tab", { name: "B" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("keeps an empty group keyboard-safe after its last tab moves", () => {
    const onSelect = vi.fn();
    render(
      <Tabs
        items={[]}
        selected=""
        onSelect={onSelect}
        label="Empty editor group"
      />,
    );
    fireEvent.keyDown(
      screen.getByRole("tablist", { name: "Empty editor group" }),
      { key: "Home" },
    );
    fireEvent.keyDown(
      screen.getByRole("tablist", { name: "Empty editor group" }),
      { key: "ArrowRight" },
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("updates shared accessibility labels immediately when the UI language changes", () => {
    const content = (language: "en" | "de") => (
      <UILanguage language={language}>
        <Tabs
          items={[{ id: "a", label: "main.tex", dirty: true }]}
          selected="a"
          onSelect={() => {}}
        />
        <DiffReview
          changes={[{ path: "main.tex", before: "old", after: "new" }]}
        />
      </UILanguage>
    );
    const view = render(content("en"));
    expect(screen.getByRole("tab", { name: /Modified/ })).toBeInTheDocument();
    view.rerender(content("de"));
    expect(screen.getByRole("tab", { name: /Geändert/ })).toBeInTheDocument();
    expect(screen.getByText("Vorher")).toBeInTheDocument();
    expect(screen.getByText("Nachher")).toBeInTheDocument();
  });

  it("expands a directory with the keyboard", () => {
    let expanded = false;
    render(
      <TreeRow
        label="sections"
        depth={0}
        selected={false}
        directory
        expanded={false}
        onClick={() => {}}
        onExpand={() => {
          expanded = true;
        }}
      />,
    );
    fireEvent.keyDown(screen.getByRole("treeitem"), { key: "ArrowRight" });
    expect(expanded).toBe(true);
  });

  it("lets only the top close dialog handle Escape and restores conflict focus", () => {
    function Example() {
      const [closing, setClosing] = useState(true);
      const [local] = useState("unsaved local text");
      const [disk] = useState("external disk text");
      return (
        <>
          <Dialog
            title="External conflict"
            onClose={() => {
              throw new Error("conflict dialog must stay open");
            }}
          >
            <input aria-label="Local version" readOnly value={local} />
            <input aria-label="Disk version" readOnly value={disk} />
          </Dialog>
          {closing && (
            <Dialog title="Close window" onClose={() => setClosing(false)}>
              <input aria-label="Close choice" />
            </Dialog>
          )}
        </>
      );
    }
    render(<Example />);
    expect(screen.getByRole("textbox", { name: "Close choice" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Close choice" }), {
      key: "Escape",
    });
    expect(
      screen.queryByRole("dialog", { name: "Close window" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("textbox", { name: "Local version" }),
    ).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Local version" })).toHaveValue(
      "unsaved local text",
    );
    expect(screen.getByRole("textbox", { name: "Disk version" })).toHaveValue(
      "external disk text",
    );
  });

  it("keeps a progress dialog focused without a misleading close action", () => {
    const close = vi.fn();
    render(
      <Dialog title="Installing" dismissible={false} onClose={close}>
        <p>Downloading</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Installing" });
    expect(dialog).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Close" }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
  });

  it("skips disabled and hidden fields when choosing initial focus", () => {
    render(
      <Dialog title="Fields" onClose={() => {}}>
        <input aria-label="Disabled" disabled />
        <div style={{ display: "none" }}>
          <input aria-label="Hidden" />
        </div>
        <input aria-label="Ready" />
      </Dialog>,
    );
    expect(screen.getByRole("textbox", { name: "Ready" })).toHaveFocus();
  });

  it("traps Tab at the dialog root when no controls are available", () => {
    render(
      <Dialog title="Busy" dismissible={false} onClose={() => {}}>
        <p>Working</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Busy" });
    const event = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(dialog).toHaveFocus();
  });

  it("makes background and lower dialogs inert until the top closes", () => {
    function Example() {
      const [top, setTop] = useState(true);
      return (
        <>
          <button>Background</button>
          <Dialog title="Conflict" onClose={() => {}}>
            <input aria-label="Local" />
          </Dialog>
          {top && (
            <Dialog title="Close" onClose={() => setTop(false)}>
              <input aria-label="Choice" />
            </Dialog>
          )}
        </>
      );
    }
    const view = render(<Example />);
    const background = view.container;
    const lower = screen.getByRole("dialog", {
      name: "Conflict",
      hidden: true,
    });
    expect(background).toHaveAttribute("inert");
    expect(lower.parentElement).toHaveAttribute("inert");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Choice" }), {
      key: "Escape",
    });
    expect(lower.parentElement).not.toHaveAttribute("inert");
    expect(screen.getByRole("textbox", { name: "Local" })).toHaveFocus();
  });
});
