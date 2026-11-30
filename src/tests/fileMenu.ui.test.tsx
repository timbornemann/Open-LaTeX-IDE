import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileMenu, type FileMenuAction } from "../FileMenu";

function action(id: string, enabled = true, onSelect = vi.fn()): FileMenuAction {
  return { id, label: id, enabled, onSelect };
}

describe("File menu", () => {
  it("opens from F10, navigates enabled actions, and restores trigger focus on Escape", () => {
    render(<FileMenu language="en" label="File" actions={[action("New"), action("Unavailable", false), action("Open")]} />);
    fireEvent.keyDown(document, { key: "F10" });
    expect(screen.getByRole("menuitem", { name: "New" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "New" }), { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Open" }), { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "New" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "New" }), { key: "End" });
    expect(screen.getByRole("menuitem", { name: "Open" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Open" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File" })).toHaveFocus();
  });

  it("shows a recent-project submenu with accessible full paths and supports arrow return", () => {
    const open = vi.fn();
    render(<FileMenu language="en" label="File" actions={[
      action("New"),
      { id: "recent", label: "Recent projects", enabled: true, onSelect: vi.fn(), children: [
        { id: "recent-1", label: "Thesis", description: "D:\\Research\\Long thesis folder", enabled: true, onSelect: open },
      ] },
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    const recent = screen.getByRole("menuitem", { name: "Recent projects" });
    fireEvent.keyDown(recent, { key: "ArrowRight" });
    const project = screen.getByRole("menuitem", { name: /Thesis.*Long thesis folder/ });
    expect(project).toHaveFocus();
    expect(recent).toHaveAttribute("aria-expanded", "true");
    expect(project).toHaveAttribute("title", "Thesis — D:\\Research\\Long thesis folder");
    fireEvent.keyDown(project, { key: "ArrowLeft" });
    expect(recent).toHaveFocus();
    expect(screen.queryByRole("menu", { name: "Recent projects" })).not.toBeInTheDocument();
    fireEvent.keyDown(recent, { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: /Thesis.*Long thesis folder/ }));
    expect(open).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("moves into a pointer-opened submenu on ArrowRight and closes it on root navigation", () => {
    render(<FileMenu language="en" label="File" actions={[
      action("New"),
      { id: "recent", label: "Recent", enabled: true, onSelect: vi.fn(), children: [action("Thesis")] },
      action("Save"),
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    const recent = screen.getByRole("menuitem", { name: "Recent" });
    fireEvent.pointerEnter(recent);
    expect(screen.getByRole("menu", { name: "Recent" })).toBeInTheDocument();
    recent.focus();
    fireEvent.keyDown(recent, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "Thesis" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Thesis" }), { key: "ArrowLeft" });
    fireEvent.keyDown(recent, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Save" })).toHaveFocus();
    expect(screen.queryByRole("menu", { name: "Recent" })).not.toBeInTheDocument();
  });

  it("does not activate disabled items and dismisses before running a picker action", () => {
    const picker = vi.fn(() => {
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "File" })).toHaveFocus();
    });
    const disabled = vi.fn();
    render(<FileMenu language="en" label="File" actions={[
      action("Unavailable", false, disabled),
      action("Open file", true, picker),
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    const unavailable = screen.getByRole("menuitem", { name: "Unavailable" });
    expect(unavailable).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(unavailable);
    expect(disabled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open file" }));
    expect(picker).toHaveBeenCalledOnce();
  });

  it("uses the language mnemonic, ignores the other mnemonic and active dialogs", () => {
    const actions = [action("Öffnen")];
    const view = render(<><FileMenu language="de" label="Datei" actions={actions} /><div role="dialog" aria-modal="true" aria-label="Modal" /></>);
    fireEvent.keyDown(document, { key: "d", altKey: true });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    view.rerender(<FileMenu language="de" label="Datei" actions={actions} />);
    fireEvent.keyDown(document, { key: "f", altKey: true });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "d", altKey: true });
    expect(screen.getByRole("menu", { name: "Datei" })).toBeInTheDocument();
  });

  it("dismisses on outside pointer activation without stealing its focus", () => {
    render(<><FileMenu language="en" label="File" actions={[action("Save")]} /><button>Other</button></>);
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    const other = screen.getByRole("button", { name: "Other" });
    fireEvent.pointerDown(other);
    other.focus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(other).toHaveFocus();
  });

  it("bounds a menu below a low toolbar in a short viewport and closes a detached submenu on scroll", () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 240 });
    try {
      render(<FileMenu language="en" label="File" actions={[
        { id: "recent", label: "Recent", enabled: true, onSelect: vi.fn(), children: [action("Thesis")] },
      ]} />);
      const trigger = screen.getByRole("button", { name: "File" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(380, 20, 40, 40));
      fireEvent.click(trigger);
      const panel = screen.getByRole("menu", { name: "File" });
      expect(panel).toHaveStyle({ left: "72px", top: "64px", maxHeight: "168px" });
      fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Recent" }));
      expect(screen.getByRole("menu", { name: "Recent" })).toBeInTheDocument();
      fireEvent.scroll(panel);
      expect(screen.queryByRole("menu", { name: "Recent" })).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });

  it("keeps a 200% menu and its compressed submenu next to their anchors", () => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const zoom = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "currentCSSZoom");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 680 });
    Object.defineProperty(HTMLElement.prototype, "currentCSSZoom", { configurable: true, value: 2 });
    try {
      render(<FileMenu language="en" label="File" actions={[
        { id: "recent", label: "Recent projects", enabled: true, onSelect: vi.fn(), children: [action("Thesis")] },
      ]} />);
      const file = screen.getByRole("button", { name: "File" });
      vi.spyOn(file, "getBoundingClientRect").mockReturnValue(new DOMRect(24, 10, 75, 60));
      fireEvent.click(file);
      expect(screen.getByRole("menu", { name: "File" })).toHaveStyle({
        left: "12px", top: "39px", maxHeight: "297px",
      });
      const recent = screen.getByRole("menuitem", { name: "Recent projects" });
      vi.spyOn(recent, "getBoundingClientRect").mockReturnValue(new DOMRect(32, 146, 624, 60));
      fireEvent.pointerEnter(recent);
      expect(screen.getByRole("menu", { name: "Recent projects" })).toHaveStyle({
        left: "332px", top: "73px", maxWidth: "176px",
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
      if (zoom) Object.defineProperty(HTMLElement.prototype, "currentCSSZoom", zoom);
      else Reflect.deleteProperty(HTMLElement.prototype, "currentCSSZoom");
    }
  });
});
