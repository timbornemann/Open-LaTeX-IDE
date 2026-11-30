import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MainDocumentDialog, MainDocumentField } from "../MainDocumentDialog";
import { t } from "../i18n";

describe("main document chooser", () => {
  it("offers automatic mode with its detected path and prioritizes recognized roots", () => {
    const onChange = vi.fn();
    render(<MainDocumentField language="de" value="alte.tex" onChange={onChange} options={{
      paths: ["chapter.tex", "papers/main.ltx"], candidates: ["papers/main.ltx"], detectedPath: "papers/main.ltx",
    }} />);
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Hauptdokument" });
    expect([...select.options].map((option) => option.text)).toEqual([
      "Automatisch (papers/main.ltx)",
      "papers/main.ltx",
      "chapter.tex",
      "alte.tex",
    ]);
    fireEvent.change(select, { target: { value: "" } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("requires a usable choice before building and prevents overlapping saves", async () => {
    let finish!: () => void;
    const onChoose = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const onClose = vi.fn();
    render(<MainDocumentDialog language="en" build value="removed.tex" options={{
      paths: ["papers/article.tex", "papers/supplement.tex"], detectedPath: null,
    }} onClose={onClose} onChoose={onChoose} />);
    const dialog = screen.getByRole("dialog", { name: "Choose main document" });
    const select = screen.getByRole("combobox", { name: "Main document" });
    const submit = screen.getByRole("button", { name: "Choose and build" });
    expect(select).toHaveFocus();
    expect(submit).toBeDisabled();
    fireEvent.change(select, { target: { value: "" } });
    expect(submit).toBeDisabled();
    fireEvent.change(select, { target: { value: "papers/article.tex" } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    fireEvent.click(submit);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(submit).toBeDisabled();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("papers/article.tex");
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
  });

  it("retains the selected automatic mode after a failed project write", async () => {
    const onChoose = vi.fn().mockRejectedValue(new Error("write denied"));
    const onClose = vi.fn();
    render(<MainDocumentDialog language="en" value="main.tex" options={{
      paths: ["main.tex"], detectedPath: "main.tex",
    }} onClose={onClose} onChoose={onChoose} />);
    const select = screen.getByRole("combobox", { name: "Main document" });
    const submit = screen.getByRole("button", { name: "Apply" });
    expect(submit).toBeDisabled();
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(t("en", "operationFailed")));
    expect(select).toHaveValue("");
    expect(submit).toBeEnabled();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(null);
    expect(onClose).not.toHaveBeenCalled();
  });
});
