import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";

type PageReference = Parameters<PDFDocumentProxy["getPageIndex"]>[0];
type ExplicitDestination = readonly [number | PageReference, { name: string }, ...(number | null)[]];
export type PdfBookmarkDestination = string | ExplicitDestination;
export type PdfBookmark = {
  id: string;
  title: string;
  destination: PdfBookmarkDestination | null;
  children: PdfBookmark[];
};
export type PdfBookmarkResult = { nodes: PdfBookmark[]; partial: boolean };
export type PdfBookmarkLocation = { page: number; position?: { x?: number; y: number } };

const MAX_NODES = 2_000;
const MAX_DEPTH = 24;
const MAX_TITLE_LENGTH = 512;
const MAX_DESTINATION_NAME_LENGTH = 4_096;

function properties(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

function explicitDestination(value: unknown): ExplicitDestination | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) return null;
  const [rawPage, rawMode, ...parameters] = value as unknown[];
  const mode = properties(rawMode)?.name;
  if (typeof mode !== "string" || !mode || mode.length > 16) return null;
  const reference = properties(rawPage);
  let page: number | PageReference;
  if (typeof rawPage === "number" && Number.isSafeInteger(rawPage) && rawPage >= 0) {
    page = rawPage;
  } else if (typeof reference?.num === "number" && Number.isSafeInteger(reference.num) && reference.num > 0 &&
    typeof reference.gen === "number" && Number.isSafeInteger(reference.gen) && reference.gen >= 0) {
    page = { num: reference.num, gen: reference.gen };
  } else return null;

  const coordinates: (number | null)[] = [];
  for (const parameter of parameters) {
    if (parameter !== null && (typeof parameter !== "number" || !Number.isFinite(parameter))) return null;
    coordinates.push(parameter);
  }
  return [page, { name: mode }, ...coordinates];
}

function bookmarkDestination(value: unknown): PdfBookmarkDestination | null {
  if (typeof value !== "string") return explicitDestination(value);
  return value.length > 0 && value.length <= MAX_DESTINATION_NAME_LENGTH ? value : null;
}

function internalDestination(item: Record<string, unknown>): PdfBookmarkDestination | null {
  // PDF.js outline metadata can also describe external links, attachments, and actions.
  if (item.url != null || item.unsafeUrl != null || item.action != null ||
    item.attachment != null || item.attachmentId != null || item.setOCGState != null) return null;
  return bookmarkDestination(item.dest);
}

/** Load the navigable subset of the PDF outline in document order. */
export async function loadPdfBookmarks(document: { getOutline(): Promise<unknown> }): Promise<PdfBookmarkResult> {
  const seen = new WeakSet<object>();
  let visited = 0;
  let partial = false;
  function collect(items: unknown, parent = "", depth = 0): PdfBookmark[] {
    if (!Array.isArray(items) || !items.length) return [];
    if (depth >= MAX_DEPTH) {
      partial = true;
      return [];
    }
    const nodes: PdfBookmark[] = [];
    for (let index = 0; index < items.length; index++) {
      if (visited >= MAX_NODES) {
        partial = true;
        break;
      }
      visited++;
      const item = properties(items[index]);
      if (!item) continue;
      if (seen.has(item)) {
        partial = true;
        continue;
      }
      seen.add(item);
      const id = parent ? `${parent}/${index}` : String(index);
      const children = collect(item.items, id, depth + 1);
      const title = typeof item.title === "string" ? item.title.slice(0, MAX_TITLE_LENGTH).replace(/\s+/gu, " ").trim() : "";
      if (!title) {
        nodes.push(...children);
        continue;
      }
      const destination = internalDestination(item);
      if (destination !== null || children.length) nodes.push({ id, title, destination, children });
    }
    return nodes;
  }
  const nodes = collect(await document.getOutline());
  return { nodes, partial };
}

type CoordinateDocument = Pick<PDFDocumentProxy, "getDestination" | "getPageIndex" | "numPages"> & {
  getPage(page: number): Promise<{
    getViewport(options: { scale: number }): Pick<PageViewport, "width" | "height" | "convertToPdfPoint" | "convertToViewportPoint">;
  }>;
};

/** Resolve one local destination without applying any PDF-specified zoom. */
export async function resolvePdfBookmark(document: CoordinateDocument, destination: PdfBookmarkDestination): Promise<PdfBookmarkLocation | null> {
  try {
    const requested = bookmarkDestination(destination);
    const target = typeof requested === "string" ? explicitDestination(await document.getDestination(requested)) : requested;
    if (!target) return null;
    const [pageRef, { name }, first, second, third, fourth] = target;
    const index = typeof pageRef === "number" ? pageRef : await document.getPageIndex(pageRef);
    if (!Number.isSafeInteger(index) || index < 0 || index >= document.numPages) return null;
    const page = index + 1;

    let pdfX: number | null | undefined;
    let pdfY: number | null | undefined;
    switch (name) {
      case "XYZ":
        pdfX = first;
        pdfY = second;
        break;
      case "FitR":
        if (first == null || second == null || third == null || fourth == null) return { page };
        pdfX = first;
        pdfY = second;
        break;
      case "FitH":
      case "FitBH":
        pdfY = first;
        break;
      case "FitV":
      case "FitBV":
        pdfX = first;
        break;
    }
    if (pdfX == null && pdfY == null) return { page };

    const viewport = (await document.getPage(page)).getViewport({ scale: 1 });
    if (!Number.isFinite(viewport.width) || viewport.width <= 0 || !Number.isFinite(viewport.height) || viewport.height <= 0) return { page };
    const [originX, originY] = viewport.convertToPdfPoint(0, 0);
    let [x, y] = viewport.convertToViewportPoint(pdfX ?? originX, pdfY ?? originY);
    if (name === "FitR" && third != null && fourth != null) {
      // Opposite corners are sufficient because the PDF viewport rotates by right angles.
      const [x2, y2] = viewport.convertToViewportPoint(third, fourth);
      x = Math.min(x, x2);
      y = Math.min(y, y2);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { page };
    return { page, position: { x: Math.max(0, Math.min(viewport.width, x)), y: Math.max(0, Math.min(viewport.height, y)) } };
  } catch {
    return null;
  }
}
