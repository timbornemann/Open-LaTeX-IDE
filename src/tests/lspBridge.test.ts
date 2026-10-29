import { beforeEach, describe, expect, it, vi } from 'vitest';

const listener = vi.hoisted(() => ({ handler: null as null | ((event: { payload: unknown }) => void), stop: vi.fn(), gate: null as Promise<void> | null }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (_name, handler) => { listener.handler = handler; if (listener.gate) await listener.gate; return listener.stop; }) }));

import { api, requestLsp } from '../bridge';

beforeEach(() => { listener.handler = null; listener.stop.mockClear(); listener.gate = null; });

describe('LSP request bridge', () => {
  it('forwards all captured document versions with a completion request', async () => {
    const request = vi.spyOn(api, 'lspRequest').mockResolvedValue({ requestId: 7 });
    const versions = [{ path: 'main.tex', version: 4 }, { path: 'refs.bib', version: 9 }];
    const pending = requestLsp('one', 'texlab', 'textDocument/completion', 'main.tex', {}, 4, undefined, versions);
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('one', 'texlab', 'textDocument/completion', 'main.tex', {}, 4, versions));
    listener.handler?.({ payload: { workspaceId: 'one', server: 'texlab', requestId: 7, result: [], error: null } });
    await expect(pending).resolves.toEqual([]);
    expect(listener.stop).toHaveBeenCalled();
    request.mockRestore();
  });
  it('delivers a response emitted before invoke returns its request ID and cleans up', async () => {
    let resolveRequest!: (value: { requestId: number }) => void;
    const request = vi.spyOn(api, 'lspRequest').mockImplementation(() => new Promise((resolve) => { resolveRequest = resolve; }));
    const pending = requestLsp<{ path: string }>('one', 'texlab', 'textDocument/definition', 'main.tex', {});
    await vi.waitFor(() => expect(listener.handler).not.toBeNull());
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    listener.handler?.({ payload: { workspaceId: 'one', server: 'texlab', requestId: 12, result: { path: 'wrong.tex' }, error: null } });
    listener.handler?.({ payload: { workspaceId: 'one', server: 'texlab', requestId: 7, result: { path: 'right.tex' }, error: null } });
    resolveRequest({ requestId: 7 });
    await expect(pending).resolves.toEqual({ path: 'right.tex' });
    expect(listener.stop).toHaveBeenCalled();
    request.mockRestore();
  });

  it('cleans up a canceled request even while the native invoke is pending', async () => {
    const request = vi.spyOn(api, 'lspRequest').mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = requestLsp('one', 'texlab', 'textDocument/documentSymbol', 'main.tex', {}, 2, controller.signal);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(listener.stop).toHaveBeenCalled();
    request.mockRestore();
  });

  it('releases a listener whose registration finishes after cancellation', async () => {
    let finish!: () => void;
    listener.gate = new Promise((resolve) => { finish = resolve; });
    const request = vi.spyOn(api, 'lspRequest');
    const controller = new AbortController();
    const pending = requestLsp('one', 'texlab', 'textDocument/documentSymbol', 'main.tex', {}, 2, controller.signal);
    await vi.waitFor(() => expect(listener.handler).not.toBeNull());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(listener.stop).toHaveBeenCalled());
    request.mockRestore();
  });
});
