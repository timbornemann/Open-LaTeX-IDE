import { useEffect } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as bridge from './bridge';
import { LspTools } from './LspTools';
import { useWorkspace } from './model';

afterEach(() => vi.restoreAllMocks());

it('refreshes for unsaved edits after the workspace model sends its debounced LSP change', async () => {
  const workspace: bridge.Workspace = {
    workspaceId: 'outline-test', rootName: 'test', rootPath: 'test', workspaceRevision: 1, candidates: [],
    projectConfig: { schemaVersion: 1, mainDocument: 'main.tex', bibliographyFile: null, documentLanguage: 'auto', pdfProfile: { kind: 'latexmk', engine: 'pdflatex' }, htmlProfile: { kind: 'make4ht' }, customProfiles: [], outputDirectory: null },
  };
  const original = String.raw`\newcommand{\topic}[1]{\item \textbf{#1}}
\begin{enumerate}
\topic{Saved}
\end{enumerate}`;
  const changed = original.replace('Saved', 'Unsaved');
  const settings = { ...bridge.defaultSettings, autoSave: false, previewMode: 'manual' as const };
  let synchronizedText = original;
  let synchronizedVersion = 1;
  vi.spyOn(bridge, 'onNative').mockResolvedValue(() => {});
  vi.spyOn(bridge.api, 'listTree').mockResolvedValue({ entries: [], nextCursor: null, workspaceRevision: 1 });
  vi.spyOn(bridge.api, 'listRecovery').mockResolvedValue({ buffers: [] });
  vi.spyOn(bridge.api, 'readDocument').mockResolvedValue({ path: 'main.tex', content: original, revision: 'r1', workspaceRevision: 1 });
  vi.spyOn(bridge.api, 'lspOpenDocument').mockResolvedValue({ opened: true });
  vi.spyOn(bridge.api, 'lspPoll').mockResolvedValue({ events: [], ready: true });
  vi.spyOn(bridge.api, 'lspSetLanguage').mockResolvedValue({});
  vi.spyOn(bridge.api, 'storeRecovery').mockResolvedValue({ saved: true });
  const change = vi.spyOn(bridge.api, 'lspChangeDocument').mockImplementation(async (_workspace, _path, text, version) => {
    synchronizedText = text;
    synchronizedVersion = version;
    return { changed: true };
  });
  const request = vi.spyOn(bridge, 'requestLsp').mockImplementation(async (_workspace, _server, method, _path, _params, version) => {
    if (method !== 'textDocument/documentSymbol') return [] as never;
    if (version !== synchronizedVersion) throw { code: 'LSP_DOCUMENT_NOT_SYNCHRONIZED', localizationKey: 'errors.lsp_document_not_synchronized' };
    return [] as never;
  });
  const report = vi.fn();
  function Harness() {
    const model = useWorkspace(settings, report);
    useEffect(() => { void model.loadWorkspace(workspace).then(() => model.openDocument('main.tex')); }, []);
    return <>
      <button onClick={() => model.changeDocument('main.tex', changed)}>Edit</button>
      {model.workspace && model.active && <LspTools workspaceId={model.workspace.workspaceId} path={model.active} language="en" lspVersion={model.lspVersion(model.active)} content={model.documents[model.active]?.content ?? ''} onNavigate={vi.fn()} onReview={vi.fn()} onError={report}/>}
    </>;
  }
  const view = render(<Harness/>);
  expect(await view.findByRole('treeitem', { name: 'Saved' })).toBeTruthy();
  fireEvent.click(view.getByRole('button', { name: 'Edit' }));
  expect(change).not.toHaveBeenCalled();
  expect(await view.findByRole('treeitem', { name: 'Unsaved' })).toBeTruthy();
  expect(change).toHaveBeenCalledWith('outline-test', 'main.tex', changed, 2);
  expect(synchronizedText).toBe(changed);
  await waitFor(() => expect(request.mock.calls.some((call) => call[5] === 2)).toBe(true));
});
