import type { PdfPoint } from './outlineNavigation';

type TextPage = {
  getTextContent: () => Promise<{ items: unknown[] }>;
  getViewport: (options: { scale: number }) => { convertToViewportPoint: (x: number, y: number) => number[] };
};
type TextDocument = { numPages: number; getPage: (page: number) => Promise<TextPage> };
type TextSpan = { end: number; x: number; y: number };

const compact = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Match the outline title near a SyncTeX candidate using only bounded local PDF text. */
export async function chooseOutlinePdfPoint(
  document: TextDocument,
  rawCandidates: PdfPoint[],
  title: string,
  isCurrent: () => boolean,
): Promise<PdfPoint | null> {
  const candidates = rawCandidates.slice(0, 64).filter((point) =>
    Number.isSafeInteger(point.page) && point.page >= 1 && point.page <= document.numPages && Number.isFinite(point.x) && Number.isFinite(point.y));
  if (!candidates.length || !isCurrent()) return null;
  const fallback = candidates[0];
  const needle = compact(title.slice(0, 200));
  if (candidates.length === 1 || needle.length < 3) return fallback;
  const pages = [...new Set(candidates.map((point) => point.page))].slice(0, 8);
  let best: { point: PdfPoint; distance: number } | undefined;
  for (const pageNumber of pages) {
    if (!isCurrent()) return null;
    try {
      const page = await document.getPage(pageNumber);
      if (!isCurrent()) return null;
      const content = await page.getTextContent();
      if (!isCurrent()) return null;
      const viewport = page.getViewport({ scale: 1 });
      let text = '';
      let rawCharacters = 0;
      const spans: TextSpan[] = [];
      for (const raw of content.items.slice(0, 10_000)) {
        if (!isCurrent()) return null;
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as { str?: unknown; transform?: unknown };
        if (typeof item.str !== 'string' || !Array.isArray(item.transform) || item.transform.length < 6 ||
            !Number.isFinite(item.transform[4]) || !Number.isFinite(item.transform[5])) continue;
        const remaining = 200_000 - rawCharacters;
        if (remaining <= 0) break;
        const rawText = item.str.slice(0, remaining);
        rawCharacters += rawText.length;
        const fragment = compact(rawText).slice(0, Math.max(0, 200_000 - text.length));
        if (!fragment) continue;
        const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        text += fragment;
        spans.push({ end: text.length, x, y });
      }
      let offset = 0;
      for (let matchCount = 0; matchCount < 32; matchCount++) {
        const match = text.indexOf(needle, offset);
        if (match < 0) break;
        offset = match + 1;
        let low = 0, high = spans.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (spans[middle].end <= match) low = middle + 1; else high = middle;
        }
        const span = spans[low];
        if (!span) continue;
        for (const point of candidates) {
          if (point.page !== pageNumber) continue;
          const dx = point.x - span.x, dy = point.y - span.y;
          if (Math.abs(dx) > 220 || Math.abs(dy) > 48) continue;
          const distance = dx * dx + dy * dy;
          if (!best || distance < best.distance) best = { point, distance };
        }
      }
    } catch {
      // A missing/unreadable text layer leaves the ordinary SyncTeX result usable.
    }
  }
  return isCurrent() ? best?.point ?? fallback : null;
}
