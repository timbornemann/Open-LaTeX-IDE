import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from './bridge';
import { LspTools } from './LspTools';

type ServiceEvent = { workspaceId: string; server: string; state: string };
let serviceEvent: ((event: ServiceEvent) => void) | undefined;
const props = { workspaceId: 'ws', path: 'main.tex', language: 'en' as const, lspVersion: 1, onNavigate: vi.fn(), onReview: vi.fn(), onError: vi.fn() };
const symbol = (name: string, line = 3) => ({ name, kind: 2, range: { start: { line, character: 2 }, end: { line, character: 3 } } });

beforeEach(() => {
  serviceEvent = undefined;
  vi.spyOn(bridge, 'onNative').mockImplementation(async (_name, handler) => { serviceEvent = handler as (event: ServiceEvent) => void; return () => {}; });
  vi.spyOn(bridge.api, 'lspPoll').mockResolvedValue({ events: [], ready: true });
  props.onNavigate.mockReset(); props.onReview.mockReset(); props.onError.mockReset();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('LSP tools', () => {
  it('loads automatically when TexLab becomes ready and navigates the section command', async () => {
    vi.mocked(bridge.api.lspPoll).mockResolvedValue({ events: [], ready: false });
    const request = vi.spyOn(bridge, 'requestLsp').mockResolvedValue([symbol('Chapter')] as never);
    const view = render(<LspTools {...props}/>);
    await waitFor(() => expect(serviceEvent).toBeDefined());
    expect(view.getByText('Loading outline…')).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
    act(() => serviceEvent?.({ workspaceId: 'ws', server: 'texlab', state: 'ready' }));
    const chapter = await view.findByRole('treeitem', { name: 'Chapter' });
    expect(request).toHaveBeenCalledWith('ws', 'texlab', 'textDocument/documentSymbol', 'main.tex', {}, 1, expect.any(AbortSignal));
    fireEvent.click(chapter);
    expect(props.onNavigate).toHaveBeenCalledWith('main.tex', 4, 3);
    expect(view.queryByRole('button', { name: 'Outline' })).toBeNull();
  });

  it('detects readiness from a poll snapshot even if another poll consumed the ready event', async () => {
    let ready = false;
    vi.mocked(bridge.api.lspPoll).mockImplementation(async () => ({ events: [], ready }));
    const request = vi.spyOn(bridge, 'requestLsp').mockResolvedValue([symbol('Ready by polling')] as never);
    const view = render(<LspTools {...props}/>);
    await waitFor(() => expect(bridge.api.lspPoll).toHaveBeenCalled());
    expect(request).not.toHaveBeenCalled();
    ready = true;
    expect(await view.findByRole('treeitem', { name: 'Ready by polling' }, { timeout: 2500 })).toBeTruthy();
  });

  it('ignores late results from an earlier revision, file, or workspace', async () => {
    const pending: { resolve: (value: never) => void; signal?: AbortSignal }[] = [];
    vi.spyOn(bridge, 'requestLsp').mockImplementation((_workspace, _server, method, _path, _params, _version, signal) => {
      if (method !== 'textDocument/documentSymbol') return Promise.resolve([] as never);
      return new Promise((resolve) => pending.push({ resolve, signal }));
    });
    const view = render(<LspTools {...props}/>);
    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(<LspTools {...props} lspVersion={2}/>);
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].signal?.aborted).toBe(true);
    view.rerender(<LspTools {...props} workspaceId="other" path="other.tex" lspVersion={1}/>);
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[1].signal?.aborted).toBe(true);
    await act(async () => pending[2].resolve([symbol('Current')] as never));
    expect(await view.findByRole('treeitem', { name: 'Current' })).toBeTruthy();
    await act(async () => { pending[0].resolve([symbol('Old revision')] as never); pending[1].resolve([symbol('Old file')] as never); });
    expect(view.queryByRole('treeitem', { name: 'Old revision' })).toBeNull();
    expect(view.queryByRole('treeitem', { name: 'Old file' })).toBeNull();
  });

  it('retains a collapsed tree while retrying until the unsaved revision reaches TexLab', async () => {
    let synchronized = false;
    const request = vi.spyOn(bridge, 'requestLsp').mockImplementation(async (_workspace, _server, method, _path, _params, version) => {
      if (method !== 'textDocument/documentSymbol') return [] as never;
      if (version === 2 && !synchronized) throw { code: 'LSP_DOCUMENT_NOT_SYNCHRONIZED', localizationKey: 'errors.lsp_document_not_synchronized' };
      return [{ ...symbol('Chapter'), children: [symbol(version === 2 ? 'Unsaved heading' : 'Saved heading', 8)] }] as never;
    });
    const view = render(<LspTools {...props}/>);
    const chapter = await view.findByRole('treeitem', { name: 'Chapter' });
    chapter.focus();
    fireEvent.keyDown(chapter, { key: 'ArrowLeft' });
    expect(chapter.getAttribute('aria-expanded')).toBe('false');
    view.rerender(<LspTools {...props} lspVersion={2}/>);
    expect(view.getByText('Updating outline…')).toBeTruthy();
    expect(chapter).toHaveFocus();
    await waitFor(() => expect(request.mock.calls.some((call) => call[5] === 2)).toBe(true));
    synchronized = true;
    await waitFor(() => expect(view.queryByText('Updating outline…')).toBeNull());
    expect(view.getByRole('treeitem', { name: 'Chapter' })).toHaveAttribute('aria-expanded', 'false');
    expect(chapter).toHaveFocus();
    fireEvent.keyDown(chapter, { key: 'ArrowRight' });
    expect(view.getByRole('treeitem', { name: 'Unsaved heading' })).toBeTruthy();
  });

  it('builds a list hierarchy from the unsaved buffer when TexLab finds no sections', async () => {
    vi.spyOn(bridge, 'requestLsp').mockResolvedValue([] as never);
    const content = String.raw`\newcommand{\topic}[1]{\item \textbf{#1}}
\begin{enumerate}
\topic{First}
\begin{itemize}
\item Detail
\end{itemize}
\end{enumerate}`;
    const view = render(<LspTools {...props} content={content}/>);
    expect(await view.findByRole('treeitem', { name: 'First' })).toHaveAttribute('aria-level', '1');
    const detail = view.getByRole('treeitem', { name: 'Detail' });
    expect(detail).toHaveAttribute('aria-level', '2');
    fireEvent.click(detail);
    expect(props.onNavigate).toHaveBeenCalledWith('main.tex', 5, 1);
    view.rerender(<LspTools {...props} lspVersion={2} content={content.replace('First', 'Revised')}/>);
    expect(await view.findByRole('treeitem', { name: 'Revised' })).toBeTruthy();
    expect(view.queryByRole('treeitem', { name: 'First' })).toBeNull();
  });

  it('keeps recognized sections ahead of fallback lists and merges figures when there are no sections', async () => {
    const content = String.raw`\begin{itemize}
\item List entry
\end{itemize}`;
    const request = vi.spyOn(bridge, 'requestLsp').mockResolvedValue([symbol('Section')] as never);
    const view = render(<LspTools {...props} content={content}/>);
    expect(await view.findByRole('treeitem', { name: 'Section' })).toBeTruthy();
    expect(view.queryByRole('treeitem', { name: 'List entry' })).toBeNull();
    request.mockResolvedValue([{ ...symbol('Figure: Chart', 8), kind: 6 }] as never);
    view.rerender(<LspTools {...props} content={content} lspVersion={2}/>);
    expect(await view.findByRole('treeitem', { name: 'Figure: Chart' })).toBeTruthy();
    expect(view.getAllByRole('treeitem').map((item) => item.textContent)).toEqual(['List entry', 'Figure: Chart']);
  });

  it('does not parse list commands in a plain-text file', async () => {
    vi.spyOn(bridge, 'requestLsp').mockResolvedValue([] as never);
    const view = render(<LspTools {...props} path="notes.txt" content={'\\begin{itemize}\n\\item Not a TeX source\n\\end{itemize}'}/>);
    expect(await view.findByText('No sections, figures, or tables found in this file.')).toBeTruthy();
    expect(view.queryByRole('treeitem', { name: 'Not a TeX source' })).toBeNull();
  });

  it('marks the existing outline as updating during restart and reloads after readiness', async () => {
    let count = 0;
    vi.spyOn(bridge, 'requestLsp').mockImplementation(async () => [symbol(++count === 1 ? 'Before restart' : 'After restart')] as never);
    const view = render(<LspTools {...props}/>);
    expect(await view.findByRole('treeitem', { name: 'Before restart' })).toBeTruthy();
    act(() => serviceEvent?.({ workspaceId: 'ws', server: 'texlab', state: 'restarted' }));
    expect(view.getByText('Updating outline…')).toBeTruthy();
    act(() => serviceEvent?.({ workspaceId: 'ws', server: 'texlab', state: 'ready' }));
    expect(await view.findByRole('treeitem', { name: 'After restart' })).toBeTruthy();
  });

  it('shows localized empty and error states and retries an error', async () => {
    const request = vi.spyOn(bridge, 'requestLsp').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([] as never);
    const view = render(<LspTools {...props} language="de"/>);
    expect(await view.findByText('Die Gliederung konnte nicht geladen werden. Versuche es erneut.')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Erneut versuchen' }));
    expect(await view.findByText('Keine Abschnitte, Abbildungen oder Tabellen in dieser Datei gefunden.')).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reviews quick fixes against a file revision and passes active diagnostic details', async () => {
    vi.spyOn(bridge.api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: 'wrong', revision: 'r1', workspaceRevision: 1 });
    const request = vi.spyOn(bridge, 'requestLsp').mockImplementation(async (_workspace, _server, method) => {
      if (method === 'textDocument/codeAction') return [{ title: 'Correct spelling', edits: [{ path: 'main.tex', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'right' }] }] as never;
      return [] as never;
    });
    const view = render(<LspTools {...props} language="de" position={{ line: 3, column: 15 }} diagnostics={[{ source: 'ltex', uri: 'main.tex', severity: 'information', message: 'Typo', lspCode: 'GERMAN_SPELLER_RULE', range: { startLine: 2, startColumn: 12, endLine: 2, endColumn: 19 } }]}/>);
    fireEvent.click(view.getByRole('button', { name: 'Schnellkorrekturen' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('ws', 'ltex', 'textDocument/codeAction', 'main.tex', { range: { start: { line: 2, character: 12 }, end: { line: 2, character: 19 } }, context: { diagnostics: [{ range: { start: { line: 2, character: 12 }, end: { line: 2, character: 19 } }, message: 'Typo', source: 'LTeX', code: 'GERMAN_SPELLER_RULE', severity: 3 }] } }, 1, undefined));
    fireEvent.click(await view.findByRole('button', { name: 'Correct spelling · Schnellkorrektur prüfen' }));
    await waitFor(() => expect(props.onReview).toHaveBeenCalledWith([{ path: 'main.tex', before: 'wrong', after: 'right', expectedRevision: 'r1' }], 'Correct spelling'));
  });
});
