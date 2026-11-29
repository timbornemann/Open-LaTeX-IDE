import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "../bridge";
import { ProblemsView } from "../ProblemsView";

const diagnostics: Diagnostic[] = [
  {
    source: "ltex",
    uri: "chapters/file2.tex",
    range: { startLine: 20, startColumn: 5, endLine: 20, endColumn: 8 },
    lspCode: 42,
    severity: "information",
    message: "Possible spelling problem",
  },
  {
    source: "latexmk",
    uri: "chapters/file10.tex",
    range: { startLine: 11, startColumn: 0, endLine: 11, endColumn: 0 },
    buildTarget: "pdf",
    severity: "error",
    message: "Undefined control sequence.\nl.12 \\missingcommand with additional context that remains visible.",
  },
  {
    source: "latexmk",
    uri: null,
    externalLocation: { path: "C:\\TeX\\texmf\\example.sty", line: 15 },
    severity: "warning",
    message: "Package warning in an installed dependency",
  },
  {
    source: "make4ht",
    uri: null,
    buildTarget: "html",
    severity: "error",
    message: "HTML conversion failed before reading the source",
  },
];

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const execCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
afterEach(() => {
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  if (execCommandDescriptor) Object.defineProperty(document, "execCommand", execCommandDescriptor);
  else Reflect.deleteProperty(document, "execCommand");
});

function setupClipboard(writeText = vi.fn().mockResolvedValue(undefined)) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

describe("Problems view", () => {
  it("displays complete messages and navigates only to workspace diagnostics", () => {
    const navigate = vi.fn();
    render(<ProblemsView language="en" diagnostics={diagnostics} onNavigate={navigate} />);

    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("chapters/file10.tex:12");
    expect(rows[0]).not.toHaveTextContent("chapters/file10.tex:12:1");
    expect(rows[0]).toHaveTextContent("PDF");
    expect(rows[0].querySelector(".problem-message")?.textContent).toBe(diagnostics[1].message);
    expect(rows[1]).toHaveTextContent("No file location");
    expect(rows[1]).toHaveTextContent("HTML");
    expect(rows[2]).toHaveTextContent("C:\\TeX\\texmf\\example.sty:15");
    expect(rows[3]).toHaveTextContent("chapters/file2.tex:21:6");
    expect(rows[3]).toHaveTextContent("Code 42");

    const jump = within(rows[0]).getByRole("button", { name: /Undefined control sequence/ });
    const selection = window.getSelection()!;
    selection.selectAllChildren(rows[0].querySelector(".problem-message")!);
    fireEvent.click(jump, { detail: 1 });
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(jump, { detail: 0 });
    selection.removeAllRanges();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(diagnostics[1]);
    expect(within(rows[1]).getAllByRole("button")).toHaveLength(1);
    expect(within(rows[2]).getAllByRole("button")).toHaveLength(1);
  });

  it("sorts, combines filters, and copies the displayed order and complete individual message", async () => {
    const writeText = setupClipboard();
    render(<ProblemsView language="en" diagnostics={diagnostics} onNavigate={vi.fn()} />);

    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "file" } });
    const fileRows = screen.getAllByRole("listitem");
    const workspaceRows = fileRows.filter((row) => row.textContent?.includes("chapters/"));
    expect(workspaceRows[0]).toHaveTextContent("chapters/file2.tex:21:6");
    expect(workspaceRows[1]).toHaveTextContent("chapters/file10.tex:12");
    expect(fileRows[3]).toHaveTextContent("No file location");

    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "source" } });
    const sourceRows = screen.getAllByRole("listitem");
    expect(sourceRows[0]).toHaveTextContent("Undefined control sequence");
    expect(sourceRows[3]).toHaveTextContent("HTML conversion failed");
    fireEvent.click(screen.getByRole("button", { name: "Copy displayed problems" }));
    await screen.findByText("Copied to clipboard");
    expect(writeText).toHaveBeenLastCalledWith(
      `Error · latexmk · PDF · chapters/file10.tex:12\n${diagnostics[1].message}\n\n` +
      `Warning · latexmk · C:\\TeX\\texmf\\example.sty:15\n${diagnostics[2].message}\n\n` +
      `Information · LTeX+ · chapters/file2.tex:21:6 · Code 42\n${diagnostics[0].message}\n\n` +
      `Error · make4ht · HTML\n${diagnostics[3].message}`,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Source" }), { target: { value: "latexmk" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Severity" }), { target: { value: "warning" } });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search problems" }), { target: { value: "EXAMPLE.STY installed" } });
    expect(screen.getByText("Showing 1 of 4")).toBeInTheDocument();
    const row = screen.getByRole("listitem");
    const filteredCopy = `Warning · latexmk · C:\\TeX\\texmf\\example.sty:15\n${diagnostics[2].message}`;
    fireEvent.click(screen.getByRole("button", { name: "Copy displayed problems" }));
    expect(await screen.findByText("Copied to clipboard")).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(filteredCopy);
    fireEvent.click(within(row).getByRole("button", { name: "Copy problem" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
    expect(writeText).toHaveBeenLastCalledWith(filteredCopy);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unmatched text" } });
    expect(screen.getByText("No problems match these filters.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy displayed problems" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
  });

  it("uses the WebView clipboard fallback and reports a localized copy failure", async () => {
    setupClipboard(vi.fn().mockRejectedValue(new Error("Clipboard API unavailable")));
    const execCommand = vi.fn().mockImplementation(() => {
      expect(document.querySelector("textarea.clipboard-selection")).toHaveValue(
        `Fehler · make4ht · HTML\n${diagnostics[3].message}`,
      );
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    render(<ProblemsView language="de" diagnostics={[diagnostics[3]]} onNavigate={vi.fn()} />);

    const copy = screen.getByRole("button", { name: "Angezeigte Probleme kopieren" });
    copy.focus();
    fireEvent.click(copy);
    expect(await screen.findByText("In die Zwischenablage kopiert")).toBeInTheDocument();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copy).toHaveFocus();
    expect(document.querySelector("textarea.clipboard-selection")).not.toBeInTheDocument();

    execCommand.mockReturnValue(false);
    fireEvent.click(copy);
    expect(await screen.findByRole("alert")).toHaveTextContent("Kopieren in die Zwischenablage fehlgeschlagen.");
  });

  it("keeps the empty Problems state separate from an empty filter result", () => {
    render(<ProblemsView language="de" diagnostics={[]} onNavigate={vi.fn()} />);
    expect(screen.getByText("Keine Probleme")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });
});
