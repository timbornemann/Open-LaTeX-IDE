import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './bridge';
import { outlineSymbols, reviewCodeAction } from './lspActions';

afterEach(() => vi.restoreAllMocks());

describe('LSP review helpers', () => {
  it('builds one revision-guarded file diff from sorted UTF-16 edits', async () => {
    vi.spyOn(api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: 'A😀B\nlast', revision: 'rev-1', workspaceRevision: 1 });
    const changes = await reviewCodeAction('ws', { title: 'Fix', edits: [
      { path: 'main.tex', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } }, newText: 'done' },
      { path: 'main.tex', range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: 'X' },
    ] });
    expect(changes).toEqual([{ path: 'main.tex', before: 'A😀B\nlast', after: 'AXB\ndone', expectedRevision: 'rev-1' }]);
  });

  it('rejects escaping paths and overlapping edits', async () => {
    await expect(reviewCodeAction('ws', { title: 'Bad', edits: [{ path: '../other.tex', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'x' }] })).rejects.toThrow();
    vi.spyOn(api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: 'abcdef', revision: 'rev-1', workspaceRevision: 1 });
    await expect(reviewCodeAction('ws', { title: 'Bad', edits: [
      { path: 'main.tex', range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } }, newText: 'x' },
      { path: 'main.tex', range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }, newText: 'y' },
    ] })).rejects.toThrow('overlap');
  });

  it('reviews a versioned grammar suggestion only for the unchanged saved document', async () => {
    const read = vi.spyOn(api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: 'Das ist ein Beispil.', revision: 'disk-2', workspaceRevision: 2 });
    const action = { title: 'Use Beispiel', edits: [{ path: 'main.tex', expectedVersion: 2, range: { start: { line: 0, character: 12 }, end: { line: 0, character: 19 } }, newText: 'Beispiel' }] };
    await expect(reviewCodeAction('ws', action, { path: 'main.tex', lspVersion: 3 })).rejects.toThrow('stale');
    await expect(reviewCodeAction('ws', action, { path: 'main.tex', lspVersion: 2, documentDirty: true })).rejects.toThrow('Save');
    expect(read).not.toHaveBeenCalled();
    expect(await reviewCodeAction('ws', action, { path: 'main.tex', lspVersion: 2, documentDirty: false }))
      .toEqual([{ path: 'main.tex', before: 'Das ist ein Beispil.', after: 'Das ist ein Beispiel.', expectedRevision: 'disk-2' }]);
  });

  it('preserves TexLab sections and figures, skips noisy symbols, and navigates to the section command', () => {
    const range = (line: number, character = 0) => ({ start: { line, character }, end: { line, character: character + 1 } });
    const noise = Array.from({ length: 700 }, () => ({ name: 'Item', kind: 22, range: range(3) }));
    expect(outlineSymbols([
      { name: 'define \\macro', kind: 20, range: range(0) },
      { name: 'Chapter', kind: 2, range: range(4, 2), selectionRange: range(6, 8), children: [
        { name: 'Enumerate', kind: 10, range: range(6), children: noise },
        { name: 'Section', kind: 2, range: range(8), children: [{ name: 'Figure: Chart', kind: 6, range: range(9), selectionRange: range(9, 5) }] },
      ] },
      { name: 'Later', kind: 2, range: range(12) },
    ], 'main.tex')).toEqual({ nodes: [
      { name: 'Chapter', path: 'main.tex', line: 5, column: 3, children: [
        { name: 'Section', path: 'main.tex', line: 9, column: 1, children: [
          { name: 'Figure: Chart', path: 'main.tex', line: 10, column: 6, children: [] },
        ] },
      ] },
      { name: 'Later', path: 'main.tex', line: 13, column: 1, children: [] },
    ], truncated: false, hasSections: true });
  });

  it('keeps bibliography entries without field noise and rejects invalid targets', () => {
    const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } };
    expect(outlineSymbols([
      { name: 'entry', kind: 24, selectionRange: range, children: [{ name: 'title', kind: 8, range }] },
      { name: 'outside', kind: 24, location: { path: '../outside.bib', range } },
    ], 'references.bib')).toEqual({ nodes: [{ name: 'entry', path: 'references.bib', line: 2, column: 3, children: [] }], truncated: false, hasSections: false });
  });
});
