import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bridge from './bridge';
import { LspTools } from './LspTools';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('LSP tools', () => {
  it('navigates nested outline and reviews quick fixes against a file revision', async () => {
    vi.spyOn(bridge.api, 'lspPoll').mockResolvedValue({ events: [] });
    vi.spyOn(bridge.api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: 'wrong', revision: 'r1', workspaceRevision: 1 });
    vi.spyOn(bridge, 'requestLsp').mockImplementation(async (_workspace, _server, method) => {
      if (method === 'textDocument/documentSymbol') return [{ name: 'Chapter', kind: 2, selectionRange: { start: { line: 3, character: 2 }, end: { line: 3, character: 3 } } }] as never;
      if (method === 'textDocument/codeAction') return [{ title: 'Correct spelling', edits: [{ path: 'main.tex', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'right' }] }] as never;
      return [] as never;
    });
    const onNavigate = vi.fn();
    const onReview = vi.fn();
    const view = render(<LspTools workspaceId="ws" path="main.tex" language="en" onNavigate={onNavigate} onReview={onReview} onError={vi.fn()}/>);
    fireEvent.click(view.getByRole('button', { name: 'Outline' }));
    await waitFor(() => expect(view.getByRole('button', { name: 'Chapter' })).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Chapter' }));
    expect(onNavigate).toHaveBeenCalledWith('main.tex', 4, 3);
    fireEvent.click(view.getByRole('button', { name: 'Quick fixes' }));
    await waitFor(() => expect(view.getByRole('button', { name: 'Correct spelling · Review quick fix' })).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Correct spelling · Review quick fix' }));
    await waitFor(() => expect(onReview).toHaveBeenCalledWith([{ path: 'main.tex', before: 'wrong', after: 'right', expectedRevision: 'r1' }], 'Correct spelling'));
  });

  it('requests LTeX suggestions with the active diagnostic code and range', async () => {
    vi.spyOn(bridge.api, 'lspPoll').mockResolvedValue({ events: [] });
    const request = vi.spyOn(bridge, 'requestLsp').mockResolvedValue([] as never);
    const view = render(<LspTools workspaceId="ws" path="main.tex" language="de" position={{ line: 3, column: 15 }} diagnostics={[{ source: 'ltex', uri: 'main.tex', severity: 'information', message: "'Beispil': Möglicher Tippfehler gefunden.", lspCode: 'GERMAN_SPELLER_RULE', range: { startLine: 2, startColumn: 12, endLine: 2, endColumn: 19 } }]} onNavigate={vi.fn()} onReview={vi.fn()} onError={vi.fn()}/>);
    fireEvent.click(view.getByRole('button', { name: 'Schnellkorrekturen' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('ws', 'ltex', 'textDocument/codeAction', 'main.tex', { range: { start: { line: 2, character: 12 }, end: { line: 2, character: 19 } }, context: { diagnostics: [{ range: { start: { line: 2, character: 12 }, end: { line: 2, character: 19 } }, message: "'Beispil': Möglicher Tippfehler gefunden.", source: 'LTeX', code: 'GERMAN_SPELLER_RULE', severity: 3 }] } }));
  });
});
