import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type ProjectOutlineNode, type ProjectOutlineResult, type ProjectOutlineSnapshot } from './bridge';
import { ProjectOutline } from './ProjectOutline';

const chapter = (name: string, children: ProjectOutlineNode[] = []): ProjectOutlineResult => ({
  nodes: [{ name, kind: 'heading', path: 'chapter/start.tex', line: 4, column: 2, children }],
  partial: false,
});
const source: ProjectOutlineNode = { name: 'notes.tex', kind: 'file', path: 'chapter/notes.tex', line: 1, column: 1, children: [] };
const snapshot = (scope: string, mainPath = 'main.tex'): ProjectOutlineSnapshot => ({
  scope, workspaceId: 'ws', mainPath, buffers: [], excludedPaths: [], partial: false,
});
const advance = async (ms = 250) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

describe('project outline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('offers the main document chooser when automatic detection is unresolved', async () => {
    const scan = vi.spyOn(api, 'projectOutline');
    const choose = vi.fn();
    render(<ProjectOutline workspaceId="ws" language="de" mainPath={null} snapshot={() => null}
      refreshKey="" onNavigate={vi.fn()} onSelectMainDocument={choose} />);
    expect(screen.getByText('Wähle das Hauptdokument aus, um die Projektgliederung zu sehen.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hauptdokument auswählen' }));
    expect(choose).toHaveBeenCalledOnce();
    await advance();
    expect(scan).not.toHaveBeenCalled();
  });

  it('shows the main file and navigates to source positions across included files', async () => {
    vi.spyOn(api, 'projectOutline').mockResolvedValue({ ...chapter('Introduction', [source]), partial: true });
    const navigate = vi.fn();
    render(<ProjectOutline workspaceId="ws" language="en" mainPath="main.tex" snapshot={() => snapshot('a')}
      refreshKey="a" onNavigate={navigate} onSelectMainDocument={vi.fn()} />);
    expect(screen.getByText('Loading outline…')).toBeInTheDocument();
    await advance();
    const tree = screen.getByRole('tree', { name: 'Outline' });
    const heading = within(tree).getByRole('treeitem', { name: 'Introduction' });
    expect(heading).toHaveAttribute('aria-description', 'chapter/start.tex:4');
    heading.focus();
    fireEvent.keyDown(heading, { key: 'Enter' });
    expect(navigate).toHaveBeenLastCalledWith('chapter/start.tex', 4, 2, 'Introduction');
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    const notes = within(tree).getByRole('treeitem', { name: 'notes.tex' });
    expect(notes).toHaveFocus();
    fireEvent.keyDown(notes, { key: 'Enter' });
    expect(navigate).toHaveBeenLastCalledWith('chapter/notes.tex', 1, 1, 'notes.tex');
    fireEvent.click(screen.getByRole('button', { name: 'Main document: main.tex' }));
    expect(navigate).toHaveBeenLastCalledWith('main.tex', 1, 1, 'main.tex');
    expect(screen.getByText('Some parts of the project could not be included in the outline.')).toBeInTheDocument();
  });

  it('keeps focus and expansion while editing and only scans the latest queued snapshot', async () => {
    let resolveOlder!: (result: ProjectOutlineResult) => void;
    const older = new Promise<ProjectOutlineResult>((resolve) => { resolveOlder = resolve; });
    const scan = vi.spyOn(api, 'projectOutline')
      .mockResolvedValueOnce(chapter('Original', [source]))
      .mockReturnValueOnce(older)
      .mockResolvedValueOnce(chapter('Latest', [source]));
    const view = (scope: string) => <ProjectOutline workspaceId="ws" language="en" mainPath="main.tex"
      snapshot={() => snapshot(scope)} refreshKey={scope} onNavigate={vi.fn()} onSelectMainDocument={vi.fn()} />;
    const rendered = render(view('a'));
    await advance();
    const original = screen.getByRole('treeitem', { name: 'Original' });
    original.focus();
    fireEvent.keyDown(original, { key: 'ArrowLeft' });
    expect(original).toHaveAttribute('aria-expanded', 'false');
    rendered.rerender(view('b'));
    await advance();
    rendered.rerender(view('c'));
    rendered.rerender(view('d'));
    await advance();
    expect(scan).toHaveBeenCalledTimes(2);
    expect(original).toHaveFocus();
    expect(screen.getByText('Updating outline…')).toBeInTheDocument();

    await act(async () => { resolveOlder(chapter('Outdated')); });
    expect(scan).toHaveBeenLastCalledWith(snapshot('d'));
    expect(screen.queryByRole('treeitem', { name: 'Outdated' })).not.toBeInTheDocument();
    const latest = screen.getByRole('treeitem', { name: 'Latest' });
    expect(latest).toHaveFocus();
    expect(latest).toHaveAttribute('aria-expanded', 'false');
  });

  it('clears the previous tree when the main document changes', async () => {
    const scan = vi.spyOn(api, 'projectOutline')
      .mockResolvedValueOnce(chapter('Original')).mockResolvedValueOnce(chapter('New book'));
    const view = (mainPath: string) => <ProjectOutline workspaceId="ws" language="en" mainPath={mainPath}
      snapshot={() => snapshot(mainPath, mainPath)} refreshKey={mainPath}
      onNavigate={vi.fn()} onSelectMainDocument={vi.fn()} />;
    const rendered = render(view('main.tex'));
    await advance();
    expect(screen.getByRole('treeitem', { name: 'Original' })).toBeInTheDocument();
    rendered.rerender(view('book.tex'));
    expect(screen.queryByRole('treeitem', { name: 'Original' })).not.toBeInTheDocument();
    await advance();
    expect(scan).toHaveBeenLastCalledWith(snapshot('book.tex', 'book.tex'));
    expect(screen.getByRole('treeitem', { name: 'New book' })).toBeInTheDocument();
  });

  it('retries stale revisions with a bound and offers a manual retry', async () => {
    const stale = {
      code: 'OUTLINE_STALE', localizationKey: 'operationFailed',
      detail: 'Changed during the scan', retryable: true,
    };
    const scan = vi.spyOn(api, 'projectOutline')
      .mockRejectedValueOnce(stale).mockRejectedValueOnce(stale).mockRejectedValueOnce(stale)
      .mockResolvedValueOnce({ nodes: [], partial: false });
    render(<ProjectOutline workspaceId="ws" language="en" mainPath="main.tex" snapshot={() => snapshot('a')}
      refreshKey="a" onNavigate={vi.fn()} onSelectMainDocument={vi.fn()} />);
    await advance(750);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('alert')).toHaveTextContent('The outline could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance();
    expect(screen.getByText('No headings or included source files found.')).toBeInTheDocument();
  });
});
