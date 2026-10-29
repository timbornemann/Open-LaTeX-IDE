import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact } from "../bridge";

const mocks = vi.hoisted(() => ({ exportArtifact: vi.fn() }));
vi.mock("../bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("../bridge")>();
  return {
    ...original,
    api: { ...original.api, exportArtifact: mocks.exportArtifact },
  };
});
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({
        getViewport: () => ({ width: 100, height: 100 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: async () => ({ items: [] }),
      }),
      destroy: vi.fn(),
    }),
    destroy: vi.fn(),
  }),
  TextLayer: class {
    render() {
      return Promise.resolve();
    }
    cancel() {}
  },
  RenderingCancelledException: class extends Error {},
}));

import { Preview } from "../Preview";

const base: Omit<Artifact, "target" | "mimeType" | "dataBase64"> = {
  artifactId: "artifact-one",
  buildId: "build-one",
  workspaceRevision: 1,
  stale: false,
};

beforeEach(() => {
  mocks.exportArtifact.mockReset();
  mocks.exportArtifact.mockResolvedValue({ saved: true, format: "zip" });
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => ({ drawImage: vi.fn() })),
  });
});

describe("artifact export UI", () => {
  it("names the complete HTML ZIP bundle and routes the selected target", async () => {
    const html: Artifact = {
      ...base,
      target: "html",
      mimeType: "text/html",
      dataBase64: btoa("<!doctype html><html><body>Formula</body></html>"),
      assets: {
        "formula.png": { mimeType: "image/png", dataBase64: "AA==" },
      },
    };
    const { rerender } = render(
      <Preview
        target="html"
        artifact={html}
        workspaceId="one"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    const exportHtml = screen.getByRole("button", { name: "Export HTML bundle" });
    expect(exportHtml.title).toContain("ZIP containing the HTML pages");
    fireEvent.click(exportHtml);
    await waitFor(() =>
      expect(mocks.exportArtifact).toHaveBeenCalledWith("one", "html"),
    );

    rerender(
      <Preview
        target="html"
        artifact={html}
        workspaceId="one"
        language="de"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "HTML-Paket exportieren" }),
    ).toBeTruthy();
  });

  it("keeps PDF export a distinct PDF action", async () => {
    mocks.exportArtifact.mockResolvedValue({ saved: true, format: "pdf" });
    render(
      <Preview
        target="pdf"
        artifact={{
          ...base,
          target: "pdf",
          mimeType: "application/pdf",
          dataBase64: "AA==",
        }}
        workspaceId="one"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() =>
      expect(mocks.exportArtifact).toHaveBeenCalledWith("one", "pdf"),
    );
  });
});
