import { describe, expect, it, vi } from "vitest";
import { loadPdfBookmarks, resolvePdfBookmark, type PdfBookmarkDestination } from "./pdfBookmarks";

const load = (items: unknown) => loadPdfBookmarks({ getOutline: async () => items });
const fit = [0, { name: "Fit" }] as const;

describe("PDF bookmarks", () => {
  it("keeps document order, nested local destinations, and headings for nested entries", async () => {
    expect(await load([
      { title: " Introduction\n ", dest: fit },
      { title: "Methods", items: [{ title: "Protocol", dest: "chapter.1" }] },
      { title: "Results", dest: [1, { name: "FitH" }, 200] },
    ])).toEqual({ nodes: [
      { id: "0", title: "Introduction", destination: fit, children: [] },
      { id: "1", title: "Methods", destination: null, children: [
        { id: "1/0", title: "Protocol", destination: "chapter.1", children: [] },
      ] },
      { id: "2", title: "Results", destination: [1, { name: "FitH" }, 200], children: [] },
    ], partial: false });
  });

  it("excludes external URLs, attachment navigation, PDF actions, and invalid leaves", async () => {
    const result = await load([
      { title: "Website", url: "https://example.test/", dest: fit },
      { title: "Unknown link", unsafeUrl: "other.pdf#chapter=3", dest: fit },
      { title: "Attachment", attachmentId: "complimentary.pdf", dest: fit },
      { title: "Print", action: "Print", dest: fit },
      { title: "Layer action", setOCGState: ["Toggle", "x"], dest: fit },
      { title: "Bad page", dest: [-1, { name: "Fit" }] },
      { title: "Bad coordinates", dest: [0, { name: "XYZ" }, Infinity, NaN] },
      { title: "External parent", url: "https://example.test/", dest: fit, items: [{ title: "Local child", dest: fit }] },
    ]);
    expect(result).toEqual({ nodes: [
      { id: "7", title: "External parent", destination: null, children: [
        { id: "7/0", title: "Local child", destination: fit, children: [] },
      ] },
    ], partial: false });
    expect(await load(null)).toEqual({ nodes: [], partial: false });
  });

  it("reports cyclic, overly deep, and oversized outlines as partial", async () => {
    const loop = { title: "Section", dest: fit, items: [] as unknown[] };
    loop.items.push(loop);
    expect(await load([loop])).toMatchObject({ nodes: [{ title: "Section", children: [] }], partial: true });

    let deep: unknown = { title: "Deepest", dest: fit };
    for (let depth = 0; depth < 40; depth++) deep = { title: `Level ${depth}`, dest: fit, items: [deep] };
    expect(await load([deep])).toMatchObject({ partial: true });

    const result = await load(Array.from({ length: 2_010 }, (_, index) => ({ title: `Chapter ${index}`, dest: fit })));
    expect(result.partial).toBe(true);
    expect(result.nodes).toHaveLength(2_000);
    expect(result.nodes.at(-1)?.title).toBe("Chapter 1999");
  });
});

function coordinateDocument(rotated = false) {
  const viewport = {
    width: rotated ? 700 : 500,
    height: rotated ? 500 : 700,
    convertToPdfPoint: (x: number, y: number) => rotated ? [y + 15, x + 25] : [x + 15, 725 - y],
    convertToViewportPoint: (x: number, y: number) => rotated ? [y - 25, x - 15] : [x - 15, 725 - y],
  };
  const getViewport = vi.fn(() => viewport);
  return {
    getViewport,
    document: {
      numPages: 8,
      getPage: vi.fn(async (_number: number) => ({ getViewport })),
      getPageIndex: vi.fn(async (_reference: { num: number; gen: number }) => 2),
      getDestination: vi.fn(async (_name: string): Promise<unknown[] | null> => [{ num: 13, gen: 0 }, { name: "XYZ" }, 75, 200, 3]),
    },
  };
}

describe("bookmark destinations", () => {
  it("resolves a named destination and an indirect page reference using the rotated page coordinate system", async () => {
    const { document, getViewport } = coordinateDocument(true);
    expect(await resolvePdfBookmark(document, "chapter.1")).toEqual({ page: 3, position: { x: 175, y: 60 } });
    expect(document.getDestination).toHaveBeenCalledWith("chapter.1");
    expect(document.getPageIndex).toHaveBeenCalledWith({ num: 13, gen: 0 });
    expect(document.getPage).toHaveBeenCalledWith(3);
    expect(getViewport).toHaveBeenCalledWith({ scale: 1 });
  });

  it.each<[PdfBookmarkDestination, { page: number; position?: { x: number; y: number } }]>([
    [[0, { name: "Fit" }], { page: 1 }],
    [[0, { name: "FitB" }], { page: 1 }],
    [[1, { name: "FitH" }, 500], { page: 2, position: { x: 0, y: 225 } }],
    [[1, { name: "FitBH" }, null], { page: 2 }],
    [[2, { name: "FitV" }, 60], { page: 3, position: { x: 45, y: 0 } }],
    [[2, { name: "FitBV" }, null], { page: 3 }],
    [[3, { name: "FitR" }, 30, 100, 150, 500], { page: 4, position: { x: 15, y: 225 } }],
    [[3, { name: "XYZ" }, -30, -1, 2], { page: 4, position: { x: 0, y: 700 } }],
    [[4, { name: "XYZ" }, null, null, null], { page: 5 }],
    [[5, { name: "OtherMode" }], { page: 6 }],
  ])("uses the position on the page or falls back to the page top (%j)", async (destination, result) => {
    const { document } = coordinateDocument();
    expect(await resolvePdfBookmark(document, destination)).toEqual(result);
    expect(document.getPage).toHaveBeenCalledTimes(result.position ? 1 : 0);
    expect(document.getDestination).not.toHaveBeenCalled();
    expect(document.getPageIndex).not.toHaveBeenCalled();
  });

  it("returns no location for missing names, unreadable page references, or out-of-range pages", async () => {
    const { document } = coordinateDocument();
    document.getDestination.mockResolvedValueOnce(null);
    expect(await resolvePdfBookmark(document, "missing")).toBeNull();
    document.getPageIndex.mockRejectedValueOnce(new Error("broken page reference"));
    expect(await resolvePdfBookmark(document, [{ num: 999, gen: 0 }, { name: "Fit" }])).toBeNull();
    expect(await resolvePdfBookmark(document, [8, { name: "Fit" }])).toBeNull();
    expect(document.getPage).not.toHaveBeenCalled();
  });
});
