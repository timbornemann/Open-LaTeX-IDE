import { describe, expect, it, vi } from 'vitest';
import { chooseOutlinePdfPoint } from './outlinePdfMatch';

const page = (items: { text: string; x: number; y: number }[]) => ({
  getTextContent: vi.fn(async () => ({ items: items.map(({ text, x, y }) => ({ str: text, transform: [1, 0, 0, 1, x, y] })) })),
  getViewport: () => ({ convertToViewportPoint: (x: number, y: number) => [x, y] }),
});

describe('outline PDF candidate matching', () => {
  it('chooses the candidate near split heading text rather than a distant repeated TOC title', async () => {
    const first = page([{ text: 'A heading', x: 90, y: 300 }]);
    const second = page([{ text: 'A ', x: 90, y: 73 }, { text: 'heading', x: 100, y: 73 }]);
    const document = { numPages: 2, getPage: vi.fn(async (number: number) => number === 1 ? first : second) };
    const candidates = [{ page: 1, x: 54, y: 115 }, { page: 2, x: 92, y: 74 }, { page: 2, x: 54, y: 74 }];
    expect(await chooseOutlinePdfPoint(document, candidates, 'A heading', () => true)).toEqual(candidates[1]);
  });

  it('ranks matching candidates by position even when the title occurs on multiple pages', async () => {
    const first = page([{ text: 'Repeated heading', x: 60, y: 130 }]);
    const second = page([{ text: 'Repeated heading', x: 90, y: 73 }]);
    const document = { numPages: 2, getPage: vi.fn(async (number: number) => number === 1 ? first : second) };
    const candidates = [{ page: 1, x: 60, y: 115 }, { page: 2, x: 91, y: 74 }];
    expect(await chooseOutlinePdfPoint(document, candidates, 'Repeated heading', () => true)).toEqual(candidates[1]);
  });

  it('keeps the first valid point if text is unavailable or does not match', async () => {
    const document = { numPages: 2, getPage: vi.fn(async () => page([{ text: 'unrelated', x: 1, y: 1 }])) };
    const candidates = [{ page: 1, x: 54, y: 115 }, { page: 2, x: 92, y: 74 }];
    expect(await chooseOutlinePdfPoint(document, candidates, 'Heading', () => true)).toEqual(candidates[0]);
    document.getPage.mockRejectedValueOnce(new Error('no text'));
    expect(await chooseOutlinePdfPoint(document, candidates, 'Heading', () => true)).toEqual(candidates[0]);
  });

  it('does not search past the per-page raw text budget even when earlier text compacts to nothing', async () => {
    const first = page([]);
    const second = page([{ text: '!'.repeat(200_000), x: 0, y: 0 }, { text: 'Heading', x: 90, y: 74 }]);
    const document = { numPages: 2, getPage: vi.fn(async (number: number) => number === 1 ? first : second) };
    const candidates = [{ page: 1, x: 54, y: 115 }, { page: 2, x: 92, y: 74 }];
    expect(await chooseOutlinePdfPoint(document, candidates, 'Heading', () => true)).toEqual(candidates[0]);
  });

  it('stops after cancellation and bounds the number of pages inspected', async () => {
    let finish!: (value: { items: unknown[] }) => void;
    let active = true;
    const pending = new Promise<{ items: unknown[] }>((resolve) => { finish = resolve; });
    const delayed = { getTextContent: () => pending, getViewport: () => ({ convertToViewportPoint: (x: number, y: number) => [x, y] }) };
    const document = { numPages: 20, getPage: vi.fn(async () => delayed) };
    const candidates = Array.from({ length: 20 }, (_, index) => ({ page: index + 1, x: 0, y: 0 }));
    const result = chooseOutlinePdfPoint(document, candidates, 'Heading', () => active);
    await vi.waitFor(() => expect(document.getPage).toHaveBeenCalledTimes(1));
    active = false;
    finish({ items: [] });
    expect(await result).toBeNull();
    expect(document.getPage).toHaveBeenCalledTimes(1);

    const bounded = { numPages: 20, getPage: vi.fn(async () => page([])) };
    await chooseOutlinePdfPoint(bounded, candidates, 'Heading', () => true);
    expect(bounded.getPage).toHaveBeenCalledTimes(8);
  });
});
