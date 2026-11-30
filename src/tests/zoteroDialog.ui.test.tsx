import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type ZoteroItem, type ZoteroPreviewResult } from "../bridge";
import { UILanguage } from "../ui";
import { ZoteroDialog, type ZoteroDialogRequest } from "../ZoteroDialog";

const journal: ZoteroItem = {
  key: "ABCD1234", title: "Practical LaTeX research", creators: "Alex Rivera", year: "2025", date: "2025-03",
  itemType: "journalArticle", publication: "Applied Documents", doi: "10.100/example", abstract: "A source summary.",
};
const book: ZoteroItem = {
  key: "EFGH5678", title: "Reading notes", creators: "Ada Writer", year: "2024", date: "2024",
  itemType: "book", publication: "Example Press", doi: "", abstract: "",
};

beforeEach(() => {
  vi.spyOn(api, "zoteroSearch").mockResolvedValue({ items: [journal, book], total: 2, nextStart: null });
  vi.spyOn(api, "zoteroCollections").mockResolvedValue({
    collections: [
      { key: "PARENT01", name: "Bibliography", parentKey: null },
      { key: "CHILD001", name: "Research", parentKey: "PARENT01" },
    ],
    total: 2, nextStart: null,
  });
  vi.spyOn(api, "zoteroBibliographies").mockResolvedValue({
    paths: ["notes.bib", "project.bib"], configuredPath: "project.bib", partial: false,
  });
});

afterEach(() => vi.restoreAllMocks());

function openDialog(overrides: Partial<React.ComponentProps<typeof ZoteroDialog>> = {}) {
  const props = {
    workspaceId: "fixture", language: "en" as const, onClose: vi.fn(),
    onPreview: vi.fn<(request: ZoteroDialogRequest) => Promise<ZoteroPreviewResult>>(),
    onApply: vi.fn<(preview: ZoteroPreviewResult) => Promise<void>>().mockResolvedValue(),
    ...overrides,
  };
  render(<UILanguage language={props.language}><ZoteroDialog {...props} /></UILanguage>);
  return { props, dialog: within(screen.getByRole("dialog", { name: "Zotero" })) };
}

describe("Zotero library and reviewed import", () => {
  it("browses, changes selection with arrow keys, and sends filters and page offsets to Zotero", async () => {
    vi.mocked(api.zoteroSearch).mockResolvedValue({ items: [journal, book], total: 44, nextStart: 30 });
    const { dialog } = openDialog();
    const first = await dialog.findByRole("button", { name: /Practical LaTeX research/ });
    expect(dialog.getByText("10.100/example")).toBeVisible();
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = dialog.getByRole("button", { name: /Reading notes/ });
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("aria-pressed", "true");
    expect(dialog.getByRole("heading", { name: "Reading notes" })).toBeVisible();
    expect(dialog.queryByText("10.100/example")).not.toBeInTheDocument();
    fireEvent.change(dialog.getByRole("combobox", { name: "Collection" }), { target: { value: "CHILD001" } });
    fireEvent.change(dialog.getByRole("combobox", { name: "Item type" }), { target: { value: "book" } });
    fireEvent.change(dialog.getByRole("combobox", { name: "Sort by" }), { target: { value: "year" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "Search Zotero" }), { target: { value: "Ada" } });
    fireEvent.submit(dialog.getByRole("textbox", { name: "Search Zotero" }).closest("form")!);
    await waitFor(() => expect(api.zoteroSearch).toHaveBeenLastCalledWith("Ada", {
      start: 0, limit: 30, sort: "year", collectionKey: "CHILD001", itemType: "book",
    }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "Next page" })).toBeEnabled());
    fireEvent.click(dialog.getByRole("button", { name: "Next page" }));
    expect(api.zoteroSearch).toHaveBeenLastCalledWith("Ada", expect.objectContaining({ start: 30 }));
  });

  it("offers bibliography-only use for dirty source, resolves a collision inline, and applies only after review", async () => {
    const changes = [{ path: "project.bib", before: "", after: "@article{fresh}", expectedRevision: "bib-revision" }];
    const onPreview = vi.fn<(request: ZoteroDialogRequest) => Promise<ZoteroPreviewResult>>()
      .mockResolvedValueOnce({ changes: [], collision: { existingKey: "old", suggestedKey: "fresh" } })
      .mockResolvedValueOnce({ changes, citationKey: "fresh", bibtex: "@article{fresh}" });
    const onSave = vi.fn<() => Promise<void>>().mockResolvedValue();
    const { props, dialog } = openDialog({
      onPreview, onSaveCitationSource: onSave,
      citationSource: { path: "main.tex", line: 12, column: 7, dirty: true },
    });
    await dialog.findByRole("button", { name: /Practical LaTeX research/ });
    const preview = dialog.getByRole("button", { name: "Preview import" });
    expect(preview).toBeDisabled();
    fireEvent.click(dialog.getByRole("button", { name: "Save source as-is" }));
    expect(onSave).toHaveBeenCalledOnce();
    await waitFor(() => expect(dialog.getByRole("checkbox", { name: "Insert citation in source" })).toBeEnabled());
    fireEvent.click(dialog.getByRole("checkbox", { name: "Insert citation in source" }));
    await waitFor(() => expect(preview).toBeEnabled());
    fireEvent.click(preview);
    expect(onPreview).toHaveBeenCalledWith({
      itemKey: journal.key, bibliographyPath: "project.bib", createBibliography: false, includeCitation: false, command: "cite",
    });
    expect(await dialog.findByRole("heading", { name: "Citation key already exists" })).toHaveFocus();
    fireEvent.click(dialog.getByRole("button", { name: "Create new key" }));
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ onCollision: "newKey", newKey: "fresh" }));
    const entry = await dialog.findByRole("region", { name: "BibTeX entry" });
    expect(within(entry).getByText("@article{fresh}")).toBeVisible();
    expect(props.onApply).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Import to bibliography" }));
    expect(props.onApply).toHaveBeenCalledWith({ changes, citationKey: "fresh", bibtex: "@article{fresh}" });
    expect(await dialog.findByText("Bibliography updated.")).toBeVisible();
    expect(dialog.getByRole("button", { name: /Practical LaTeX research/ })).toBeVisible();
  });

  it("can propose a new bibliography in a project with no existing .bib file", async () => {
    vi.mocked(api.zoteroBibliographies).mockResolvedValue({ paths: [], configuredPath: null, partial: false });
    const onPreview = vi.fn<(request: ZoteroDialogRequest) => Promise<ZoteroPreviewResult>>().mockResolvedValue({
      changes: [{ path: "studies.bib", before: "", after: "@article{research}", expectedRevision: "" }],
      bibtex: "@article{research}",
    });
    const { props, dialog } = openDialog({ language: "de", onPreview });
    const path = await dialog.findByRole("textbox", { name: "Pfad der neuen Bibliografiedatei" });
    fireEvent.change(path, { target: { value: "studies.bib" } });
    const preview = dialog.getByRole("button", { name: "Importvorschau" });
    await waitFor(() => expect(preview).toBeEnabled());
    fireEvent.click(preview);
    expect(props.onPreview).toHaveBeenCalledWith(expect.objectContaining({
      bibliographyPath: "studies.bib", createBibliography: true, includeCitation: false,
    }));
    const entry = await dialog.findByRole("region", { name: "BibTeX-Eintrag" });
    expect(within(entry).getByText("@article{research}")).toBeVisible();
    expect(props.onApply).not.toHaveBeenCalled();
  });
});
