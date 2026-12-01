import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact, BuildEvent } from "../bridge";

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

const document = (name: string, numPages = 1) => ({
  numPages,
  getPage: vi.fn(async (_number: number) => ({
    getViewport: ({ scale }: { scale: number }) => {
      mocks.viewport(scale);
      return {
        width: 100 * scale, height: 100 * scale,
        convertToPdfPoint: (x: number, y: number) => [x / scale, y / scale],
        convertToViewportPoint: (x: number, y: number) => [x, y],
      };
    },
    render: () => {
      mocks.rendered(name);
      return { promise: Promise.resolve(), cancel: vi.fn() };
    },
    getTextContent: async (): Promise<{ items: { str: string; transform: number[] }[] }> => ({ items: [] }),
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
type BookmarkInput = {
  title: string;
  dest: string | (number | { num: number; gen: number } | { name: string } | null)[] | null;
  items: BookmarkInput[];
};
const bookmark = (title: string, dest: BookmarkInput["dest"], items: BookmarkInput[] = []): BookmarkInput => ({ title, dest, items });
const preview = (id: string, projectAsset = false) => (
  <Preview target="pdf" artifact={artifact(id)} workspaceId="w" language="en" projectAsset={projectAsset} onError={vi.fn()} onInverse={vi.fn()} />
);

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

describe("PDF bookmarks", () => {
  it("opens the outline inside the PDF, expands nested entries and scrolls to named and explicit destinations", async () => {
    const pageRef = { num: 23, gen: 0 };
    const pdf = {
      ...document("bookmarks", 3),
      getOutline: vi.fn(async () => [
        bookmark("First chapter", "chapter.1", [bookmark("Nested section", [2, { name: "XYZ" }, 20, 72, null])]),
        { ...bookmark("External action", null), url: "https://example.test/" },
      ]),
      getDestination: vi.fn(async () => [pageRef, { name: "Fit" }]),
      getPageIndex: vi.fn(async () => 1),
    };
    mocks.tasks.push({ promise: Promise.resolve(pdf), destroy: vi.fn() });
    const { container } = render(preview("bookmarks"));
    const scroll = container.querySelector<HTMLElement>(".pdf-scroll")!;
    Object.defineProperties(scroll, {
      clientWidth: { configurable: true, value: 132 },
      clientHeight: { configurable: true, value: 120 },
    });
    await act(async () => notifyResize?.());
    expect(await screen.findByText("Page 1 / 3")).toBeInTheDocument();
    for (const [index, sheet] of Array.from(scroll.querySelectorAll<HTMLElement>("[data-page-number]")).entries()) {
      Object.defineProperties(sheet, {
        offsetTop: { configurable: true, value: 16 + index * 120 },
        offsetHeight: { configurable: true, value: 100 },
      });
    }
    const toggle = screen.getByRole("button", { name: "Show PDF outline" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tree", { name: "PDF outline" })).not.toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Resize PDF outline" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const chapter = await screen.findByRole("treeitem", { name: "First chapter" });
    const outline = screen.getByRole("region", { name: "PDF outline" });
    const divider = screen.getByRole("separator", { name: "Resize PDF outline" });
    expect(outline).toHaveAttribute("id", toggle.getAttribute("aria-controls"));
    expect(scroll.nextElementSibling).toBe(divider);
    expect(divider.nextElementSibling).toBe(outline);
    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(divider).toHaveAttribute("aria-valuenow", "66");
    expect(scroll.parentElement?.style.gridTemplateColumns).toContain("66%");
    expect(pdf.getDestination).not.toHaveBeenCalled();
    expect(screen.queryByRole("treeitem", { name: "External action" })).not.toBeInTheDocument();

    if (chapter.getAttribute("aria-expanded") === "true") {
      chapter.focus();
      fireEvent.keyDown(chapter, { key: "ArrowLeft" });
    }
    expect(screen.queryByRole("treeitem", { name: "Nested section" })).not.toBeInTheDocument();
    chapter.focus();
    fireEvent.keyDown(chapter, { key: "ArrowRight" });
    const nested = screen.getByRole("treeitem", { name: "Nested section" });
    expect(nested).toHaveAttribute("aria-level", "2");

    fireEvent.keyDown(chapter, { key: "Enter" });
    expect(await screen.findByText("Page 2 / 3")).toBeInTheDocument();
    expect(pdf.getDestination).toHaveBeenCalledWith("chapter.1");
    expect(pdf.getPageIndex).toHaveBeenCalledWith(pageRef);
    expect(scroll.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 120 }));

    fireEvent.click(nested);
    expect(await screen.findByText("Page 3 / 3")).toBeInTheDocument();
    const [destination] = vi.mocked(scroll.scrollTo).mock.lastCall!;
    expect((destination as ScrollToOptions).top).toBeGreaterThan(256);
    expect((destination as ScrollToOptions).top).toBeLessThan(356);
    expect(container.querySelector(".synctex-marker")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide PDF outline" }));
    expect(scroll).toBe(container.querySelector(".pdf-scroll"));
    expect(screen.queryByRole("region", { name: "PDF outline" })).not.toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Resize PDF outline" })).not.toBeInTheDocument();
    expect(screen.getByText("Page 3 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show PDF outline" }));
    expect(screen.getByRole("separator", { name: "Resize PDF outline" })).toHaveAttribute("aria-valuenow", "66");
  });

  it("shows an empty outline for an ordinary PDF asset without bookmarks", async () => {
    const pdf = { ...document("asset"), getOutline: vi.fn(async () => null) };
    mocks.tasks.push({ promise: Promise.resolve(pdf), destroy: vi.fn() });
    render(preview("asset", true));
    expect(await screen.findByText("Page 1 / 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show PDF outline" }));
    expect(await screen.findByText("This PDF has no internal bookmarks.")).toBeInTheDocument();
    expect(screen.queryByRole("tree", { name: "PDF outline" })).not.toBeInTheDocument();
  });

  it("uses the displayed PDF's outline while a replacement loads and drops its pending destination when replaced", async () => {
    let finishDestination!: (value: [number, { name: string }]) => void;
    const first = {
      ...document("previous", 3),
      getOutline: vi.fn(async () => [bookmark("Previous bookmark", "delayed")]),
      getDestination: vi.fn(() => new Promise<[number, { name: string }]>((resolve) => { finishDestination = resolve; })),
    };
    const second = {
      ...document("replacement", 3),
      getOutline: vi.fn(async () => [bookmark("Replacement bookmark", [1, { name: "Fit" }])]),
    };
    let finishReplacement!: (value: typeof second) => void;
    mocks.tasks.push(
      { promise: Promise.resolve(first), destroy: vi.fn() },
      { promise: new Promise<typeof second>((resolve) => { finishReplacement = resolve; }), destroy: vi.fn() },
    );
    const { container, rerender } = render(preview("previous"));
    expect(await screen.findByText("Page 1 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show PDF outline" }));
    const old = await screen.findByRole("treeitem", { name: "Previous bookmark" });
    rerender(preview("replacement"));
    expect(old).toBeInTheDocument();
    fireEvent.click(old);
    await waitFor(() => expect(first.getDestination).toHaveBeenCalledWith("delayed"));
    await act(async () => finishReplacement(second));
    expect(await screen.findByRole("treeitem", { name: "Replacement bookmark" })).toBeInTheDocument();
    expect(screen.queryByRole("treeitem", { name: "Previous bookmark" })).not.toBeInTheDocument();
    const scroll = container.querySelector<HTMLElement>(".pdf-scroll")!;
    vi.mocked(scroll.scrollTo).mockClear();
    await act(async () => finishDestination([2, { name: "Fit" }]));
    expect(screen.getByText("Page 1 / 3")).toBeInTheDocument();
    expect(scroll.scrollTo).not.toHaveBeenCalled();
  });
});

describe("PDF build indicator", () => {
  const build: BuildEvent = { workspaceId: "w", target: "pdf", buildId: "build", workspaceRevision: 2, profileId: "latexmk", state: "running" };
  const renderBuild = (event: BuildEvent, result?: Artifact) => (
    <Preview target="pdf" workspaceId="w" language="de" build={event} artifact={result} onError={vi.fn()} onInverse={vi.fn()} />
  );

  it("shows observed phases and pass numbers without a percentage before a PDF exists", () => {
    const view = render(renderBuild({ ...build, state: "queued" }));
    expect(screen.getByRole("status")).toHaveTextContent("PDF-Build in Warteschlange");
    expect(screen.queryByRole("progressbar")).toBeNull();
    view.rerender(renderBuild(build));
    const progress = screen.getByRole("progressbar", { name: "Fortschritt beim PDF-Build" });
    expect(progress).not.toHaveAttribute("aria-valuenow");
    expect(progress).toHaveAccessibleDescription("Vorschau wird erstellt …");

    view.rerender(renderBuild({ ...build, stage: { phase: "typesetting", pass: 2 } }));
    expect(progress).toHaveAccessibleDescription("LaTeX-Satz läuft … · Durchlauf 2");
    view.rerender(renderBuild({ ...build, stage: { phase: "bibliography", pass: 1 } }));
    expect(progress).toHaveAccessibleDescription("Literaturverzeichnis wird erstellt … · Durchlauf 1");
    view.rerender(renderBuild({ ...build, state: "canceled" }));
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Build abgebrochen");
  });

  it("retains the last good PDF during a new build, failure and PDF loading", async () => {
    let acceptReplacement!: (value: unknown) => void;
    mocks.tasks.push(
      { promise: Promise.resolve(document("last good")), destroy: vi.fn() },
      { promise: new Promise((resolve) => { acceptReplacement = resolve; }), destroy: vi.fn() },
    );
    const old = artifact("old");
    const view = render(renderBuild({ ...build, state: "succeeded" }, old));
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("last good"));
    const scroller = screen.getByRole("region", { name: "PDF" });
    view.rerender(renderBuild({ ...build, stage: { phase: "indexing" } }, { ...old, stale: true }));
    expect(screen.getByRole("progressbar")).toHaveAccessibleDescription(/Stichwortverzeichnis wird erstellt/);
    expect(screen.getByRole("region", { name: "PDF" })).toBe(scroller);
    view.rerender(renderBuild({ ...build, state: "failed" }, { ...old, stale: true }));
    expect(screen.getByRole("status")).toHaveTextContent("Vorschau konnte nicht erstellt werden");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("region", { name: "PDF" })).toBe(scroller);

    view.rerender(renderBuild({ ...build, state: "succeeded" }, artifact("new")));
    expect(screen.getByRole("progressbar")).toHaveAccessibleDescription(/PDF wird geladen/);
    expect(screen.getByRole("region", { name: "PDF" })).toBe(scroller);
    await act(async () => acceptReplacement(document("replacement")));
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("replacement"));
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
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

  it("keeps the page-relative reading position and zoom when a live PDF is replaced", async () => {
    mocks.tasks.push(
      { promise: Promise.resolve(document("first", 3)), destroy: vi.fn() },
      { promise: Promise.resolve(document("second", 3)), destroy: vi.fn() },
    );
    const renderPreview = (id: string) => (
      <Preview target="pdf" artifact={artifact(id)} workspaceId="w" language="en" onError={vi.fn()} onInverse={vi.fn()} />
    );
    const { container, rerender } = render(renderPreview("a"));
    const scroll = container.querySelector<HTMLElement>(".pdf-scroll")!;
    Object.defineProperties(scroll, {
      clientWidth: { configurable: true, value: 132 },
      clientHeight: { configurable: true, value: 120 },
    });
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 132, 120));
    notifyResize?.();
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("first"));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(await screen.findByText("110%")).toBeInTheDocument();
    for (const [index, element] of Array.from(scroll.querySelectorAll<HTMLElement>("[data-page-number]")).entries()) {
      const top = 16 + index * 120;
      Object.defineProperties(element, {
        offsetTop: { configurable: true, value: top },
        offsetHeight: { configurable: true, value: 110 },
      });
      vi.spyOn(element, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(20, top - scroll.scrollTop, 110, 110),
      );
    }
    scroll.scrollTop = 153;
    fireEvent.scroll(scroll);
    expect(await screen.findByText("Page 2 / 3")).toBeInTheDocument();

    rerender(renderPreview("b"));
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("second"));
    expect(screen.getByText("Page 2 / 3")).toBeInTheDocument();
    expect(screen.getByText("110%")).toBeInTheDocument();
    expect(scroll.scrollTop).toBe(153);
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
    expect(screen.getByRole("status")).toHaveTextContent("The new PDF could not be displayed.");
    expect(screen.getByRole("status")).toHaveTextContent("Preview is from an earlier successful build");
    expect(first.destroy).not.toHaveBeenCalled();
    expect(mocks.rendered).not.toHaveBeenCalledWith("bad");
  });

  it("discards a pending PDF replacement when the user edits again before it loads", async () => {
    let finish!: (value: ReturnType<typeof document>) => void;
    const first = { promise: Promise.resolve(document("first")), destroy: vi.fn() };
    const replacement = {
      promise: new Promise<ReturnType<typeof document>>((resolve) => { finish = resolve; }),
      destroy: vi.fn(),
    };
    mocks.tasks.push(first, replacement, { promise: Promise.resolve(document("current")), destroy: vi.fn() });
    const renderPreview = (pdf: Artifact) => (
      <Preview target="pdf" artifact={pdf} workspaceId="w" language="en" onError={vi.fn()} onInverse={vi.fn()} />
    );
    const { rerender } = render(renderPreview(artifact("a")));
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("first"));
    rerender(renderPreview(artifact("b")));
    rerender(renderPreview({ ...artifact("b"), stale: true }));
    await act(async () => finish(document("obsolete")));

    expect(replacement.destroy).toHaveBeenCalledOnce();
    expect(first.destroy).not.toHaveBeenCalled();
    expect(mocks.rendered).not.toHaveBeenCalledWith("obsolete");
    expect(screen.getByRole("status")).toHaveTextContent("Preview is from an earlier successful build");

    rerender(renderPreview(artifact("c")));
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("current"));
    expect(screen.getByRole("status")).toHaveTextContent("Preview up to date");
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
      value: 232,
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
        autoPreview="waiting"
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={onInverse}
      />,
    );
    expect(getByText(/Waiting to update the preview/)).toHaveTextContent("Preview is from an earlier successful build");
    rerender(
      <Preview
        target="pdf"
        artifact={{ ...artifact("good"), stale: true }}
        autoPreview="failed"
        workspaceId="w"
        language="en"
        onError={onError}
        onInverse={onInverse}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Preview build failed. See Problems and Build log.");
    expect(screen.getByRole("status")).toHaveTextContent("Preview is from an earlier successful build");
    expect(mocks.rendered).toHaveBeenCalledWith("good");
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps pages in document order and updates navigation as the viewer scrolls", async () => {
    mocks.tasks.push({
      promise: Promise.resolve(document("continuous", 4)),
      destroy: vi.fn(),
    });
    const { container } = render(
      <Preview
        target="pdf"
        artifact={artifact("continuous")}
        workspaceId="w"
        language="en"
        onError={vi.fn()}
        onInverse={vi.fn()}
      />,
    );
    const scroll = container.querySelector<HTMLElement>(".pdf-scroll")!;
    Object.defineProperties(scroll, {
      clientWidth: { configurable: true, value: 132 },
      clientHeight: { configurable: true, value: 120 },
    });
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 132, 120));
    notifyResize?.();
    await waitFor(() => expect(mocks.rendered).toHaveBeenCalledWith("continuous"));
    const pageElements = Array.from(
      scroll.querySelectorAll<HTMLElement>("[data-page-number]"),
    );
    expect(pageElements.map((element) => element.dataset.pageNumber)).toEqual(["1", "2", "3", "4"]);
    for (const [index, element] of pageElements.entries()) {
      const top = 16 + index * 120;
      Object.defineProperties(element, {
        offsetTop: { configurable: true, value: top },
        offsetHeight: { configurable: true, value: 100 },
      });
      vi.spyOn(element, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(20, top - scroll.scrollTop, 100, 100),
      );
    }

    vi.mocked(scroll.scrollTo).mockClear();
    scroll.scrollTop = 133;
    fireEvent.scroll(scroll);
    expect(await screen.findByText("Page 2 / 4")).toBeInTheDocument();
    expect(screen.getByRole("spinbutton", { name: "Go to page" })).toHaveValue(2);
    expect(scroll.scrollTo).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() =>
      expect(scroll.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: expect.any(Number) }),
      ),
    );
    const [destination] = vi.mocked(scroll.scrollTo).mock.lastCall!;
    expect((destination as ScrollToOptions).top).toBeGreaterThan(200);
    expect(scroll.querySelectorAll("[data-page-number]")).toHaveLength(4);
  });

  it("highlights the forward SyncTeX page and uses the clicked page for inverse navigation", async () => {
    mocks.tasks.push({
      promise: Promise.resolve(document("sync", 4)),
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
      value: 232,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 300,
    });
    notifyResize?.();
    await waitFor(() => expect(mocks.viewport).toHaveBeenCalledWith(2));
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 896 });
    for (const [index, element] of Array.from(
      scroll.querySelectorAll("[data-page-number]"),
    ).entries()) {
      Object.defineProperties(element, {
        offsetTop: { configurable: true, value: 16 + index * 220 },
        offsetHeight: { configurable: true, value: 200 },
      });
    }
    vi.mocked(scroll.scrollTo).mockClear();
    rerender(
      <Preview
        target="pdf"
        artifact={artifact("sync")}
        workspaceId="w"
        language="en"
        jump={{ page: 3, x: 10, y: 20 }}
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
    const markedPage = marker.closest<HTMLElement>("[data-page-number]");
    expect(markedPage).toHaveAttribute("data-page-number", "3");
    expect(screen.getByText("Page 3 / 4")).toBeInTheDocument();
    await waitFor(() => expect(scroll.scrollTo).toHaveBeenCalled());
    const [destination] = vi.mocked(scroll.scrollTo).mock.lastCall!;
    const destinationTop = (destination as ScrollToOptions).top!;
    const markerOffset = markedPage!.offsetTop + Number.parseFloat(marker.style.top);
    expect(destinationTop).toBeLessThanOrEqual(markerOffset);
    expect(destinationTop + scroll.clientHeight).toBeGreaterThan(markerOffset);

    scroll.scrollTop = 450;
    fireEvent.scroll(scroll);
    const clickedPage = container.querySelector<HTMLElement>("[data-page-number='4']")!;
    vi.spyOn(clickedPage, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 226, 200, 200));
    await waitFor(() => expect(clickedPage).toHaveAttribute("data-synctex"));
    expect(screen.getByText("Page 3 / 4")).toBeInTheDocument();
    fireEvent.doubleClick(clickedPage, {
      clientX: 70,
      clientY: 286,
    });
    await waitFor(() =>
      expect(mocks.inverse).toHaveBeenCalledWith("w", 4, 20, 30, "sync"),
    );
    expect(onInverse).toHaveBeenCalledWith("chapters/intro.tex", 7, 3, expect.any(Function));
  });

  it("applies a multi-page jump after a newly revealed PDF finishes loading", async () => {
    let finish!: (value: ReturnType<typeof document>) => void;
    const pending = new Promise<ReturnType<typeof document>>((resolve) => { finish = resolve; });
    const pdf = document("delayed", 5);
    mocks.tasks.push({ promise: pending, destroy: vi.fn() });
    const { container, getByText } = render(<Preview target="pdf" artifact={artifact("delayed")} workspaceId="w" language="en" jump={{ page: 4, x: 10, y: 20, artifactId: 'delayed', workspaceId: 'w' }} onError={vi.fn()} onInverse={vi.fn()}/>);
    finish(pdf);
    await waitFor(() => expect(pdf.getPage).toHaveBeenCalledWith(4));
    await waitFor(() => expect(getByText('Page 4 / 5')).toBeInTheDocument());
    await waitFor(() => expect(container.querySelector('.pdf-scroll')!.scrollTo).toHaveBeenCalled());
  });

  it("scrolls again for a repeated click and ignores a jump for another artifact", async () => {
    mocks.tasks.push({ promise: Promise.resolve(document("repeat", 3)), destroy: vi.fn() });
    const onError = vi.fn(), onInverse = vi.fn();
    const jump = { page: 2, x: 30, y: 60, artifactId: 'repeat', workspaceId: 'w' };
    const { container, rerender } = render(<Preview target="pdf" artifact={artifact("repeat")} workspaceId="w" language="en" jump={jump} onError={onError} onInverse={onInverse}/>);
    const scroll = container.querySelector('.pdf-scroll')!;
    await waitFor(() => expect(scroll.scrollTo).toHaveBeenCalled());
    vi.mocked(scroll.scrollTo).mockClear();
    rerender(<Preview target="pdf" artifact={artifact("repeat")} workspaceId="w" language="en" jump={{ ...jump }} onError={onError} onInverse={onInverse}/>);
    await waitFor(() => expect(scroll.scrollTo).toHaveBeenCalled());
    vi.mocked(scroll.scrollTo).mockClear();
    rerender(<Preview target="pdf" artifact={artifact("repeat")} workspaceId="w" language="en" jump={{ ...jump, artifactId: 'different' }} onError={onError} onInverse={onInverse}/>);
    await waitFor(() => expect(container.querySelector('.synctex-marker')).toBeNull());
    expect(scroll.scrollTo).not.toHaveBeenCalled();
  });

  it("uses nearby PDF heading text to choose among SyncTeX pages", async () => {
    const pdf = document('candidates', 2);
    const getPage = pdf.getPage.getMockImplementation()!;
    pdf.getPage.mockImplementation(async (number) => {
      const result = await getPage(number);
      return { ...result, getTextContent: async () => ({ items: [{ str: 'Heading', transform: [1, 0, 0, 1, 90, number === 1 ? 300 : 74] }] }) };
    });
    mocks.tasks.push({ promise: Promise.resolve(pdf), destroy: vi.fn() });
    const { getByText, container } = render(<Preview target="pdf" artifact={artifact('candidates')} workspaceId="w" language="en" jump={{ page: 1, x: 54, y: 115, artifactId: 'candidates', title: 'Heading', candidates: [{ page: 1, x: 54, y: 115 }, { page: 2, x: 92, y: 74 }] }} onError={vi.fn()} onInverse={vi.fn()}/>);
    await waitFor(() => expect(getByText('Page 2 / 2')).toBeInTheDocument());
    await waitFor(() => expect(container.querySelector('.pdf-scroll')!.scrollTo).toHaveBeenCalled());
  });

  it("does not apply a pending title search after newer navigation invalidates it", async () => {
    let finish!: (value: { items: { str: string; transform: number[] }[] }) => void;
    const pending = new Promise<{ items: { str: string; transform: number[] }[] }>((resolve) => { finish = resolve; });
    let active = true;
    const pdf = document('canceled', 2);
    const getPage = pdf.getPage.getMockImplementation()!;
    const secondText = vi.fn(() => pending);
    pdf.getPage.mockImplementation(async (number) => {
      const result = await getPage(number);
      return number === 2 ? { ...result, getTextContent: secondText } : result;
    });
    mocks.tasks.push({ promise: Promise.resolve(pdf), destroy: vi.fn() });
    const { container } = render(<Preview target="pdf" artifact={artifact('canceled')} workspaceId="w" language="en" jump={{ page: 1, x: 1, y: 1, artifactId: 'canceled', title: 'Heading', candidates: [{ page: 1, x: 1, y: 1 }, { page: 2, x: 92, y: 74 }], isCurrent: () => active }} onError={vi.fn()} onInverse={vi.fn()}/>);
    await waitFor(() => expect(secondText).toHaveBeenCalled());
    active = false;
    finish({ items: [{ str: 'Heading', transform: [1, 0, 0, 1, 90, 74] }] });
    await waitFor(() => expect(container.querySelector('.synctex-marker')).toBeNull());
    expect(container.querySelector('.pdf-scroll')!.scrollTo).not.toHaveBeenCalled();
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
      value: 232,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 300,
    });
    notifyResize?.();
    await waitFor(() =>
      expect(container.querySelector<HTMLElement>(".textLayer")?.style.getPropertyValue(
        "--total-scale-factor",
      )).toBe("2"),
    );
    const canvas = container.querySelector<HTMLCanvasElement>("canvas")!;
    expect(canvas.style.width).toBe("200px");
    expect(canvas.width).toBe(400);
    const page = container.querySelector<HTMLElement>(".pdf-page")!;
    vi.spyOn(page, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
    } as DOMRect);
    await waitFor(() => expect(page).toHaveAttribute("data-synctex"));
    fireEvent.doubleClick(page, { clientX: 140, clientY: 110 });
    await waitFor(() =>
      expect(mocks.inverse).toHaveBeenCalledWith("w", 1, 20, 30, "zoomed"),
    );
    expect(onInverse).toHaveBeenCalledWith("main.tex", 4, 2, expect.any(Function));
  });
});
