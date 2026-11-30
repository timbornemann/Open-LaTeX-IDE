import { describe, expect, it, vi } from 'vitest';
import { OutlineNavigation, type OutlineScope, type PdfPoint, type SourceLocation } from './outlineNavigation';

function setup(artifactId: string | undefined = 'pdf-1') {
  let scope: OutlineScope | null = { workspaceId: 'one', session: 1, artifactId };
  let sourceActive = true;
  const deps = {
    scope: () => scope,
    openSource: vi.fn(async (_path: string, current: () => boolean): Promise<string | null> => current() ? 'source' : null),
    showSource: vi.fn((_location: SourceLocation, _group: string, _id: number) => {}),
    sourceIsActive: vi.fn(() => sourceActive),
    forward: vi.fn(async (_scope: OutlineScope): Promise<PdfPoint[]> => [{ page: 3, x: 10, y: 20 }]),
    showPdf: vi.fn((_points: PdfPoint[], _scope: OutlineScope, _group: string, _location: SourceLocation, _current: () => boolean) => {}),
    unavailable: vi.fn(),
    sourceError: vi.fn(),
  };
  return { deps, navigator: new OutlineNavigation(deps), setScope: (next: OutlineScope | null) => { scope = next; }, setSourceActive: (active: boolean) => { sourceActive = active; } };
}
const target = { path: 'main.tex', line: 12, column: 4 };

describe('outline navigation', () => {
  it('navigates source first and then maps the exact artifact without saving or building', async () => {
    const { navigator, deps } = setup();
    await navigator.navigate(target);
    expect(deps.showSource).toHaveBeenCalledWith(target, 'source', 1);
    expect(deps.forward).toHaveBeenCalledWith({ workspaceId: 'one', session: 1, artifactId: 'pdf-1' }, target);
    expect(deps.showSource.mock.invocationCallOrder[0]).toBeLessThan(deps.forward.mock.invocationCallOrder[0]);
    expect(deps.showPdf).toHaveBeenCalledWith([{ page: 3, x: 10, y: 20 }], { workspaceId: 'one', session: 1, artifactId: 'pdf-1' }, 'source', target, expect.any(Function));
  });

  it('still navigates source without a PDF or when the mapping is unavailable', async () => {
    const noPdf = setup(undefined);
    // Explicit undefined uses the helper default; remove the artifact from the snapshot.
    noPdf.setScope({ workspaceId: 'one', session: 1 });
    await noPdf.navigator.navigate(target);
    expect(noPdf.deps.showSource).toHaveBeenCalled();
    expect(noPdf.deps.forward).not.toHaveBeenCalled();
    const missing = setup();
    missing.deps.forward.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('missing SyncTeX'));
    await missing.navigator.navigate(target);
    await missing.navigator.navigate(target);
    expect(missing.deps.showSource).toHaveBeenCalledTimes(2);
    expect(missing.deps.showPdf).not.toHaveBeenCalled();
    expect(missing.deps.unavailable).toHaveBeenCalledTimes(2);
  });

  it('discards an older mapping after a newer outline click', async () => {
    const { navigator, deps } = setup();
    const pending: ((points: PdfPoint[]) => void)[] = [];
    deps.forward.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const first = navigator.navigate(target);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const secondLocation = { ...target, line: 44 };
    const second = navigator.navigate(secondLocation);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]([{ page: 7, x: 2, y: 3 }]);
    await second;
    pending[0]([{ page: 1, x: 4, y: 5 }]);
    await first;
    expect(deps.showSource.mock.calls.map((call) => call[0])).toEqual([target, secondLocation]);
    expect(deps.showPdf).toHaveBeenCalledTimes(1);
    expect(deps.showPdf.mock.calls[0][0]).toEqual([{ page: 7, x: 2, y: 3 }]);
  });

  it('discards a mapping after a workspace, session, main document, artifact, or active-source change', async () => {
    for (const change of ['workspace', 'session', 'main', 'artifact', 'source'] as const) {
      const { navigator, deps, setScope, setSourceActive } = setup();
      let finish!: (points: PdfPoint[]) => void;
      deps.forward.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      const pending = navigator.navigate(target);
      await vi.waitFor(() => expect(finish).toBeDefined());
      if (change === 'workspace') setScope({ workspaceId: 'other', session: 1, artifactId: 'pdf-1' });
      if (change === 'session') setScope({ workspaceId: 'one', session: 2, artifactId: 'pdf-1' });
      if (change === 'main') setScope({ workspaceId: 'one', session: 1, mainPath: 'another.tex', artifactId: 'pdf-1' });
      if (change === 'artifact') setScope({ workspaceId: 'one', session: 1, artifactId: 'pdf-2' });
      if (change === 'source') setSourceActive(false);
      finish([{ page: 2, x: 1, y: 1 }]);
      await pending;
      expect(deps.showPdf, change).not.toHaveBeenCalled();
      expect(deps.unavailable, change).not.toHaveBeenCalled();
    }
  });

  it('invalidates a pending PDF text match when the session changes', async () => {
    const { navigator, deps, setScope } = setup();
    await navigator.navigate(target);
    const current = deps.showPdf.mock.calls[0][4];
    expect(current()).toBe(true);
    setScope({ workspaceId: 'one', session: 2, artifactId: 'pdf-1' });
    expect(current()).toBe(false);
  });

  it('does not activate a late source open after a newer click', async () => {
    const { navigator, deps } = setup();
    let finish!: (group: string | null) => void;
    deps.openSource.mockImplementationOnce((_path, current) => new Promise((resolve) => { finish = () => resolve(current() ? 'source' : null); }));
    const first = navigator.navigate(target);
    const secondLocation = { ...target, path: 'other.tex' };
    await navigator.navigate(secondLocation);
    finish('source');
    await first;
    expect(deps.showSource).toHaveBeenCalledTimes(1);
    expect(deps.showSource).toHaveBeenCalledWith(secondLocation, 'source', 2);
  });
});
