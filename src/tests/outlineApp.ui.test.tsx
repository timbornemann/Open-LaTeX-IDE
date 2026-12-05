import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bridge from '../bridge';
import type { Artifact, ProjectOutlineNode, UserSettings, Workspace } from '../bridge';

vi.mock('../fixture', async (importOriginal) => ({ ...(await importOriginal<typeof import('../fixture')>()), fixtureEnabled: false }));
vi.mock('../Editor', () => ({
  Editor: ({ path, value, onChange, onForward, navigation }: { path: string; value: string; onChange: (value: string) => void; onForward: (line: number, column: number) => void; navigation?: { line: number; column: number; groupId?: string } | null }) =>
    <div data-testid="source-editor" data-path={path} data-line={navigation?.line} data-column={navigation?.column} data-group={navigation?.groupId}><button onClick={() => onChange(`${value}\nUnsaved`)}>Edit source</button><button onClick={() => onForward(2, 1)}>Forward source</button></div>,
}));
vi.mock('../Preview', () => ({
  Preview: ({ target, artifact, jump, beginInverse, onInverse }: {
    target: string; artifact?: Artifact; jump?: { page: number; title?: string; candidates?: unknown[] } | null;
    beginInverse?: () => () => boolean;
    onInverse?: (path: string, line: number, column: number, isCurrent: () => boolean) => void;
  }) => (
    <div data-testid={`${target}-preview`} data-artifact={artifact?.artifactId} data-page={jump?.page} data-title={jump?.title} data-candidates={jump?.candidates?.length}>
      {target === 'pdf' && <button onClick={() => {
        const current = beginInverse?.();
        if (current?.()) onInverse?.('chapters/part.tex', 4, 2, () => true);
      }}>Jump from PDF</button>}
    </div>
  ),
}));
import { App } from '../App';

const workspace: Workspace = {
  workspaceId: 'fixture-ws', rootName: 'Fixture', rootPath: 'fixture', workspaceRevision: 1, candidates: ['main.tex'],
  projectConfig: { schemaVersion: 1, mainDocument: 'main.tex', bibliographyFile: null, documentLanguage: 'auto', pdfProfile: { kind: 'latexmk', engine: 'pdflatex' }, htmlProfile: { kind: 'make4ht' }, customProfiles: [], outputDirectory: null },
};
const source = '\\documentclass{article}\n\\section{First}\nText\n\\section{Second}\n\\input{chapters/part}\nMore\n';
const chapter = '% Included from main.tex\n\nText\n  \\subsection{Nested heading}\nMore\n';
const heading = (name: string, line: number, path = 'main.tex', column = 1, children: ProjectOutlineNode[] = []): ProjectOutlineNode =>
  ({ name, line, path, column, children, kind: 'heading' });
const pdf = (id: string): Artifact => ({ artifactId: id, buildId: id, target: 'pdf', mimeType: 'application/pdf', dataBase64: 'AA==', stale: false, workspaceRevision: 1 });
let settings: UserSettings;
let artifact: Artifact;
let listeners: Map<string, (value: unknown) => void>;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  settings = structuredClone(bridge.defaultSettings);
  settings.autoSave = false;
  settings.previewMode = 'manual';
  settings.workspaceSessions[workspace.workspaceId] = {
    tabs: ['main.tex'], active: 'main.tex', splitTabs: [], splitActive: null,
    groups: [
      { id: 'source', tabs: [{ kind: 'source', path: 'main.tex' }], active: 'source:main.tex' },
      { id: 'preview', tabs: [{ kind: 'pdf' }, { kind: 'html' }], active: 'html' },
    ], activeGroup: 'source', groupSizes: [55, 45],
  };
  artifact = pdf('pdf-1');
  listeners = new Map();
  vi.spyOn(bridge, 'onNative').mockImplementation(async (name, handler) => { listeners.set(name, handler as (value: unknown) => void); return () => listeners.delete(name); });
  vi.spyOn(bridge.api, 'getUserSettings').mockImplementation(async () => settings);
  vi.spyOn(bridge.api, 'setUserSettings').mockImplementation(async (next) => { settings = next; return next; });
  vi.spyOn(bridge.api, 'currentWorkspace').mockResolvedValue(workspace);
  vi.spyOn(bridge.api, 'listRecentWorkspaces').mockResolvedValue({ workspaces: [] });
  vi.spyOn(bridge.api, 'checkUpdate').mockResolvedValue({ available: false });
  vi.spyOn(bridge.api, 'listThemes').mockResolvedValue({ themes: [], selectedTheme: null, fallback: false });
  vi.spyOn(bridge.api, 'listTree').mockResolvedValue({ entries: [], nextCursor: null, workspaceRevision: 1 });
  vi.spyOn(bridge.api, 'listRecovery').mockResolvedValue({ buffers: [] });
  vi.spyOn(bridge.api, 'readDocument').mockImplementation(async (_workspace, path) => ({
    path, content: path === 'chapters/part.tex' ? chapter : source, revision: 'r1', workspaceRevision: 1,
  }));
  vi.spyOn(bridge.api, 'lspOpenDocument').mockResolvedValue({ opened: true });
  vi.spyOn(bridge.api, 'lspChangeDocument').mockResolvedValue({ changed: true });
  vi.spyOn(bridge.api, 'storeRecovery').mockResolvedValue({ saved: true });
  vi.spyOn(bridge.api, 'lspSetLanguage').mockResolvedValue({});
  vi.spyOn(bridge.api, 'lspPoll').mockResolvedValue({ events: [], ready: true });
  vi.spyOn(bridge.api, 'getArtifact').mockImplementation(async (_workspace, target) => target === 'pdf' ? artifact : null);
  vi.spyOn(bridge.api, 'synctexForward').mockResolvedValue({ page: 3, x: 20, y: 40 });
  vi.spyOn(bridge.api, 'synctexForwardCandidates').mockResolvedValue({ candidates: [{ page: 3, x: 20, y: 40 }] });
  vi.spyOn(bridge.api, 'projectOutline').mockResolvedValue({
    nodes: [heading('First', 2), heading('Second', 4, 'main.tex', 1, [heading('Nested heading', 4, 'chapters/part.tex', 3)])],
    partial: false,
  });
  vi.spyOn(bridge, 'requestLsp').mockResolvedValue([]);
  vi.spyOn(bridge.api, 'saveDocument');
  vi.spyOn(bridge.api, 'startBuild');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openOutline() {
  render(<App/>);
  await screen.findByTestId('source-editor');
  fireEvent.click(screen.getByRole('button', { name: 'Outline' }));
  await screen.findByRole('treeitem', { name: 'Second' });
}
async function loadPdfAndReturnToHtml() {
  fireEvent.click(screen.getByRole('tab', { name: 'PDF' }));
  await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-artifact', 'pdf-1'));
  fireEvent.click(screen.getByRole('tab', { name: 'HTML' }));
}

describe('outline source and PDF navigation', () => {
  it('starts from the detected main document even when no source tab is open', async () => {
    vi.mocked(bridge.api.currentWorkspace).mockResolvedValue({
      ...workspace,
      projectConfig: { ...workspace.projectConfig, mainDocument: null },
      mainDocumentResolution: { path: 'main.tex', source: 'detected' },
    });
    settings.workspaceSessions[workspace.workspaceId] = {
      tabs: [], active: null, splitTabs: [], splitActive: null,
      groups: [
        { id: 'empty-source', tabs: [], active: null },
        { id: 'preview', tabs: [{ kind: 'pdf' }], active: 'pdf' },
      ], activeGroup: 'preview', groupSizes: [55, 45],
    };
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Outline' }));

    expect(await screen.findByRole('treeitem', { name: 'Nested heading' })).toHaveAttribute('aria-level', '2');
    expect(screen.queryByTestId('source-editor')).toBeNull();
    expect(bridge.api.projectOutline).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: workspace.workspaceId, mainPath: 'main.tex', buffers: [] }));
    expect(bridge.api.readDocument).not.toHaveBeenCalled();
  });

  it('opens and highlights an included source beside its PDF while keeping the main outline visible', async () => {
    await openOutline();
    await loadPdfAndReturnToHtml();
    const parent = screen.getByRole('treeitem', { name: 'Second' });
    const entry = screen.getByRole('treeitem', { name: 'Nested heading' });
    expect(entry).toHaveAttribute('aria-level', '2');
    fireEvent.click(entry);

    const editor = await screen.findByTestId('source-editor');
    await waitFor(() => expect(editor).toHaveAttribute('data-path', 'chapters/part.tex'));
    expect(editor).toHaveAttribute('data-line', '4');
    expect(editor).toHaveAttribute('data-column', '3');
    expect(editor.closest('.workspace-group')).toHaveClass('focused-group');
    await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-page', '3'));
    expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-title', 'Nested heading');
    expect(bridge.api.synctexForwardCandidates).toHaveBeenCalledWith('fixture-ws', 'chapters/part.tex', 4, 3, 'pdf-1');
    expect(screen.getByRole('treeitem', { name: 'Second' })).toBe(parent);
    expect(screen.getByRole('treeitem', { name: 'Nested heading' })).toBe(entry);
    expect(bridge.api.saveDocument).not.toHaveBeenCalled();
    expect(bridge.api.startBuild).not.toHaveBeenCalled();
  });

  it.each([true, false])('reveals the destination beside the clicked PDF when a source pane exists: %s', async (sourcePane) => {
    settings.workspaceSessions[workspace.workspaceId] = {
      tabs: [], active: null, splitTabs: [], splitActive: null,
      groups: [
        ...(sourcePane ? [{ id: 'empty-source', tabs: [], active: null }] : []),
        { id: 'preview', tabs: [{ kind: 'pdf' }], active: 'pdf' },
      ], activeGroup: 'preview', groupSizes: sourcePane ? [55, 45] : [100],
    };
    vi.mocked(bridge.api.readDocument).mockImplementation(async (_workspace, path) => ({ path, content: source, revision: 'r1', workspaceRevision: 1 }));
    const { container } = render(<App/>);
    const jump = await screen.findByRole('button', { name: 'Jump from PDF' });
    await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-artifact', 'pdf-1'));
    fireEvent.click(jump);

    const editor = await screen.findByTestId('source-editor');
    expect(editor).toHaveAttribute('data-path', 'chapters/part.tex');
    expect(editor).toHaveAttribute('data-line', '4');
    expect(editor).toHaveAttribute('data-column', '2');
    if (sourcePane) expect(editor).toHaveAttribute('data-group', 'empty-source');
    expect(editor.closest('.workspace-group')).toHaveClass('focused-group');
    expect(container.querySelectorAll('.workspace-group')).toHaveLength(2);
    expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-artifact', 'pdf-1');
    expect(bridge.api.saveDocument).not.toHaveBeenCalled();
    expect(bridge.api.startBuild).not.toHaveBeenCalled();
  });

  it('jumps source and reveals the matching PDF in the other group without saving or building', async () => {
    await openOutline();
    await loadPdfAndReturnToHtml();
    fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
    expect(screen.getByRole('tab', { name: /main\.tex.*Modified/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('treeitem', { name: 'Second' }));
    await waitFor(() => expect(screen.getByTestId('source-editor')).toHaveAttribute('data-line', '4'));
    expect(screen.getByTestId('source-editor')).toHaveAttribute('data-column', '1');
    expect(screen.getByTestId('source-editor')).toHaveAttribute('data-group', 'source');
    await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-page', '3'));
    expect(bridge.api.synctexForwardCandidates).toHaveBeenCalledWith('fixture-ws', 'main.tex', 4, 1, 'pdf-1');
    expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-title', 'Second');
    expect(screen.getByTestId('source-editor').closest('.workspace-group')).toHaveClass('focused-group');
    expect(bridge.api.saveDocument).not.toHaveBeenCalled();
    expect(bridge.api.startBuild).not.toHaveBeenCalled();
  });

  it('navigates the source without invoking SyncTeX when no PDF is loaded', async () => {
    vi.mocked(bridge.api.getArtifact).mockResolvedValue(null);
    await openOutline();
    fireEvent.click(screen.getByRole('treeitem', { name: 'Second' }));
    await waitFor(() => expect(screen.getByTestId('source-editor')).toHaveAttribute('data-line', '4'));
    expect(bridge.api.synctexForward).not.toHaveBeenCalled();
    expect(bridge.api.synctexForwardCandidates).not.toHaveBeenCalled();
    expect(bridge.api.saveDocument).not.toHaveBeenCalled();
    expect(bridge.api.startBuild).not.toHaveBeenCalled();
  });

  it('keeps source navigation if SyncTeX has no mapping', async () => {
    vi.mocked(bridge.api.synctexForwardCandidates).mockResolvedValue(null);
    await openOutline();
    await loadPdfAndReturnToHtml();
    fireEvent.click(screen.getByRole('treeitem', { name: 'Second' }));
    await waitFor(() => expect(screen.getByTestId('source-editor')).toHaveAttribute('data-line', '4'));
    expect(await screen.findByText('SyncTeX unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('pdf-preview')).toBeNull();
  });

  it('does not reveal a PDF from an older artifact after it is replaced', async () => {
    let finish!: (points: { candidates: { page: number; x: number; y: number }[] } | null) => void;
    vi.mocked(bridge.api.synctexForwardCandidates).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await openOutline();
    await loadPdfAndReturnToHtml();
    fireEvent.click(screen.getByRole('treeitem', { name: 'Second' }));
    await waitFor(() => expect(finish).toBeDefined());
    artifact = pdf('pdf-2');
    const previousRequests = vi.mocked(bridge.api.getArtifact).mock.calls.length;
    await act(async () => { listeners.get('artifactReady')?.({ workspaceId: 'fixture-ws', target: 'pdf' }); });
    await waitFor(() => expect(vi.mocked(bridge.api.getArtifact).mock.calls.length).toBeGreaterThan(previousRequests));
    await act(async () => finish({ candidates: [{ page: 2, x: 10, y: 10 }] }));
    expect(screen.queryByTestId('pdf-preview')).toBeNull();
    expect(screen.getByTestId('source-editor')).toHaveAttribute('data-line', '4');
  });

  it('does not let an earlier manual forward search override a later outline click', async () => {
    let finishManual!: (point: { page: number; x: number; y: number } | null) => void;
    let finishOutline!: (points: { candidates: { page: number; x: number; y: number }[] } | null) => void;
    vi.mocked(bridge.api.synctexForward).mockImplementation(() => new Promise((resolve) => { finishManual = resolve; }));
    vi.mocked(bridge.api.synctexForwardCandidates).mockImplementation(() => new Promise((resolve) => { finishOutline = resolve; }));
    await openOutline();
    await loadPdfAndReturnToHtml();
    fireEvent.click(screen.getByRole('button', { name: 'Forward source' }));
    await waitFor(() => expect(finishManual).toBeDefined());
    fireEvent.click(screen.getByRole('treeitem', { name: 'Second' }));
    await waitFor(() => expect(finishOutline).toBeDefined());
    await act(async () => finishOutline({ candidates: [{ page: 3, x: 20, y: 40 }] }));
    await waitFor(() => expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-page', '3'));
    await act(async () => finishManual({ page: 1, x: 5, y: 5 }));
    expect(screen.getByTestId('pdf-preview')).toHaveAttribute('data-page', '3');
  });
});
