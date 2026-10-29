import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Dialog, UILanguage } from "../ui";
import { applyTheme, graphite } from "../theme";

describe("semantic theme surfaces in portaled views", () => {
  it("keeps a dialog under the active root tokens across a light/dark switch", () => {
    render(
      <UILanguage language="en">
        <Dialog title="Settings" onClose={() => {}}>
          <p>Appearance</p>
        </Dialog>
      </UILanguage>,
    );
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.closest("body")).toBe(document.body);
    applyTheme(graphite, "dark");
    expect(document.documentElement.style.getPropertyValue("--surface")).toBe(
      graphite.variants.dark.colors.surface,
    );
    applyTheme(graphite, "light");
    expect(document.documentElement.style.getPropertyValue("--surface")).toBe(
      graphite.variants.light.colors.surface,
    );
    expect(document.documentElement.style.getPropertyValue("--text")).toBe(
      graphite.variants.light.colors.text,
    );
    expect(dialog.isConnected).toBe(true);
  });

  it("does not load PDF.js viewer-wide dialog/sidebar selectors with a preview", () => {
    const previewSource = readFileSync(resolve("src/Preview.tsx"), "utf8");
    const textLayerCss = readFileSync(resolve("src/pdfTextLayer.css"), "utf8");
    expect(previewSource).not.toContain("pdfjs-dist/web/pdf_viewer.css");
    expect(textLayerCss).toContain(".pdf-page .textLayer");
    expect(textLayerCss).not.toMatch(/(^|\n)\s*\.(?:dialog|sidebar|outline)\b/);
  });
});
