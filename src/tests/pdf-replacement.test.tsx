import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact } from "../bridge";

const mocks = vi.hoisted(() => ({
  tasks: [] as {
    promise: Promise<unknown>;
    destroy: ReturnType<typeof vi.fn>;
  }[],
  rendered: vi.fn(),
  viewport: vi.fn(),
  inverse: vi.fn(),
}));
vi.mock("../bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("../bridge")>();
  return {
    ...original,
    api: { ...original.api, synctexInverse: mocks.inverse },
  };
});
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: vi.fn(() => mocks.tasks.shift()),
  TextLayer: class {
    render() {
      return Promise.resolve();
    }
    cancel() {}
  },
  RenderingCancelledException: class extends Error {},
}));

import { Preview } from "../Preview";

const document = (name: string) => ({
  numPages: 1,
  getPage: vi.fn(async () => ({
    getViewport: ({ scale }: { scale: number }) => {
      mocks.viewport(scale);
      return { width: 100 * scale, height: 100 * scale };
    },
    render: () => {
      mocks.rendered(name);
      return { promise: Promise.resolve(), cancel: vi.fn() };
    },
    getTextContent: async () => ({ items: [] }),
  })),
});
const artifact = (id: string): Artifact => ({
  artifactId: id,
  target: "pdf",
  mimeType: "application/pdf",
  dataBase64: "AA==",
  stale: false,
  buildId: id,
  workspaceRevision: 1,
});
let notifyResize: (() => void) | undefined;

beforeEach(() => {
  Object.defineProperty(window, "devicePixelRatio", {
    configurable: true,
    value: 1,
  });
  mocks.tasks.length = 0;
  mocks.rendered.mockClear();
  mocks.viewport.mockClear();
  mocks.inverse.mockReset();
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      notifyResize = () => callback([], this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => ({ drawImage: vi.fn() })),
  });
  Element.prototype.scrollTo = vi.fn();
});

describe("PDF replacement", () => {
  it("renders a successful replacement with the same page count", async () => {
    mocks.tasks.push(
      { promise: Promise.resolve(document("first")), destroy: vi.fn() },
      { promise: Promise.resolve(document("second")), destroy: vi.fn() },
    );
    const { rerender } = render(
      <Preview
        target="pdf"
        artifact={artifact("a")}
        workspaceId="w"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("first"));
    rerender(
      <Preview
        target="pdf"
        artifact={artifact("b")}
        workspaceId="w"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("second"));
  });

  it("keeps the prior parsed document when replacement parsing fails", async () => {
    const first = {
      promise: Promise.resolve(document("first")),
      destroy: vi.fn(),
    };
    let rejectReplacement!: (error: Error) => void;
    const replacement = new Promise<unknown>((_resolve, reject) => {
      rejectReplacement = reject;
    });
    mocks.tasks.push(first, { promise: replacement, destroy: vi.fn() });
    const onError = vi.fn();
    const { rerender } = render(
      <Preview
        target="pdf"
        artifact={artifact("a")}
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={vi.fn()}
      />,
    );
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("first"));
    rerender(
      <Preview
        target="pdf"
        artifact={artifact("bad")}
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={vi.fn()}
      />,
    );
    rejectReplacement(new Error("bad PDF"));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(first.destroy).not.toHaveBeenCalled();
    expect(mocks.rendered).not.toHaveBeenCalledWith("bad");
  });

  it("fits page width after the preview pane is resized", async () => {
    mocks.tasks.push({
      promise: Promise.resolve(document("fit")),
      destroy: vi.fn(),
    });
    const { container } = render(
      <Preview
        target="pdf"
        artifact={artifact("fit")}
        workspaceId="w"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    const scroll = container.querySelector(".pdf-scroll")!;
    Object.defineProperty(scroll, "clientWidth", {
      configurable: true,
      value: 240,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 300,
    });
    notifyResize?.();
    await waitFor(() => expect(mocks.viewport).toHaveBeenCalledWith(2));
  });

  it("shows the stale warning while retaining the last good page", async () => {
    mocks.tasks.push({
      promise: Promise.resolve(document("good")),
      destroy: vi.fn(),
    });
    const onError = vi.fn();
    const onInverse = vi.fn();
    const { rerender, getByText } = render(
      <Preview
        target="pdf"
        artifact={artifact("good")}
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={onInverse}
      />,
    );
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("good"));
    rerender(
      <Preview
        target="pdf"
        artifact={{ ...artifact("good"), stale: true }}
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={onInverse}
      />,
    );
    expect(
      getByText("Preview is from an earlier successful build"),
    ).toBeTruthy();
    expect(mocks.rendered).toHaveBeenCalledWith("good");
  });

  it("highlights a forward SyncTeX target after rendering and opens the exact inverse cursor", async () => {
    mocks.tasks.push({
      promise: Promise.resolve(document("sync")),
      destroy: vi.fn(),
    });
    mocks.inverse.mockResolvedValue({
      path: "chapters/intro.tex",
      line: 7,
      column: 3,
    });
    const onInverse = vi.fn();
    const onError = vi.fn();
    const { container, rerender } = render(
      <Preview
        target="pdf"
        artifact={artifact("sync")}
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={onInverse}
      />,
    );
    const scroll = container.querySelector(".pdf-scroll")!;
    Object.defineProperty(scroll, "clientWidth", {
      configurable: true,
      value: 240,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 300,
    });
    notifyResize?.();
    await waitFor(() => expect(mocks.viewport).toHaveBeenCalledWith(2));
    rerender(
      <Preview
        target="pdf"
        artifact={artifact("sync")}
        workspaceId="w"
        language="en"
        jump={{ page: 1, x: 10, y: 20 }}
        onError={onError}
        onInverse={onInverse}
      />,
    );
    await waitFor(() =>
      expect(container.querySelector(".synctex-marker")).toHaveProperty(
        "style",
      ),
    );
    const marker = container.querySelector<HTMLElement>(".synctex-marker")!;
    await waitFor(() => expect(marker.style.left).toBe("20px"));
    expect(marker.style.top).toBe("40px");
    expect(scroll.scrollTo).toHaveBeenCalled();
    fireEvent.doubleClick(container.querySelector(".pdf-page")!, {
      clientX: 40,
      clientY: 60,
    });
    await waitFor(() =>
      expect(mocks.inverse).toHaveBeenCalledWith("w", 1, 20, 30),
    );
    expect(onInverse).toHaveBeenCalledWith("chapters/intro.tex", 7, 3);
  });

  it("keeps text geometry at the canvas CSS scale when WebView zoom raises devicePixelRatio", async () => {
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    mocks.tasks.push({
      promise: Promise.resolve(document("zoomed")),
      destroy: vi.fn(),
    });
    mocks.inverse.mockResolvedValue({ path: "main.tex", line: 4, column: 2 });
    const onInverse = vi.fn();
    const { container } = render(
      <Preview
        target="pdf"
        artifact={artifact("zoomed")}
        workspaceId="w"
        language="en"
        onError={vi.fn()}
        onInverse={onInverse}
      />,
    );
    const scroll = container.querySelector(".pdf-scroll")!;
    Object.defineProperty(scroll, "clientWidth", {
      configurable: true,
      value: 240,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 300,
    });
    notifyResize?.();
    const layer = container.querySelector<HTMLElement>(".textLayer")!;
    const canvas = container.querySelector<HTMLCanvasElement>("canvas")!;
    await waitFor(() =>
      expect(layer.style.getPropertyValue("--total-scale-factor")).toBe("2"),
    );
    expect(canvas.style.width).toBe("200px");
    expect(canvas.width).toBe(400);
    const page = container.querySelector<HTMLElement>(".pdf-page")!;
    vi.spyOn(page, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
    } as DOMRect);
    fireEvent.doubleClick(page, { clientX: 140, clientY: 110 });
    await waitFor(() =>
      expect(mocks.inverse).toHaveBeenCalledWith("w", 1, 20, 30),
    );
    expect(onInverse).toHaveBeenCalledWith("main.tex", 4, 2);
  });
});
