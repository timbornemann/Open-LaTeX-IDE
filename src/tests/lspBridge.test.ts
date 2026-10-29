import { describe, expect, it, vi } from 'vitest';

const listener = vi.hoisted(() => ({ handler: null as null | ((event: { payload: unknown }) => void), stop: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (_name, handler) => { listener.handler = handler; return listener.stop; }) }));

import { api, requestLsp } from '../bridge';

describe('LSP request bridge', () => {
  it('delivers a response emitted before invoke returns its request ID and cleans up', async () => {
    let resolveRequest!: (value: { requestId: number }) => void;
    const request = vi.spyOn(api, 'lspRequest').mockImplementation(() => new Promise((resolve) => { resolveRequest = resolve; }));
    const pending = requestLsp<{ path: string }>('one', 'texlab', 'textDocument/definition', 'main.tex', {});
    await vi.waitFor(() => expect(listener.handler).not.toBeNull());
    listener.handler?.({ payload: { workspaceId: 'one', server: 'texlab', requestId: 12, result: { path: 'wrong.tex' }, error: null } });
    listener.handler?.({ payload: { workspaceId: 'one', server: 'texlab', requestId: 7, result: { path: 'right.tex' }, error: null } });
    resolveRequest({ requestId: 7 });
    await expect(pending).resolves.toEqual({ path: 'right.tex' });
    expect(listener.stop).toHaveBeenCalled();
    request.mockRestore();
  });
});
