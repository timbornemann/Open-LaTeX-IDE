import { useEffect, useRef, useState } from 'react';
import { api, asAppError, onNative, requestLsp, type Diagnostic, type ReviewedChange } from './bridge';
import { displayAppError } from './errorMessages';
import { t, type Language } from './i18n';
import { Button, Notice } from './ui';
import { outlineSymbols, reviewCodeAction, type LspCodeAction, type LspLocation, type LspSymbol, type OutlineSymbol } from './lspActions';
import { OutlineTree } from './OutlineTree';
import { listOutline } from './listOutline';

export type LspToolsProps = {
  workspaceId: string;
  path: string;
  language: Language;
  position?: { line: number; column: number };
  diagnostics?: Diagnostic[];
  lspVersion?: number;
  content?: string;
  documentDirty?: boolean;
  onNavigate: (path: string, line: number, column: number) => void;
  onOutlineNavigate?: (path: string, line: number, column: number, title: string) => void;
  onReview: (changes: ReviewedChange[], title: string) => void;
  onError: (message: string) => void;
};

type Service = 'texlab' | 'ltex';
type ServiceState = 'starting' | 'ready' | 'unavailable';
type ServiceStatus = { state: ServiceState; generation: number };
type OutlineState = { documentScope: string; scope: string; state: 'loading' | 'ready' | 'error'; nodes: OutlineSymbol[]; truncated: boolean };

export function LspTools({ workspaceId, path, language, position, diagnostics = [], lspVersion, content = '', documentDirty, onNavigate, onOutlineNavigate, onReview, onError }: LspToolsProps) {
  const [states, setStates] = useState<Record<Service, ServiceStatus>>({ texlab: { state: 'starting', generation: 0 }, ltex: { state: 'starting', generation: 0 } });
  const serviceEvents = useRef<Record<Service, number>>({ texlab: 0, ltex: 0 });
  const [outline, setOutline] = useState<OutlineState>({ documentScope: '', scope: '', state: 'loading', nodes: [], truncated: false });
  const [outlineRetry, setOutlineRetry] = useState(0);
  const [references, setReferences] = useState<LspLocation[]>([]);
  const [actions, setActions] = useState<LspCodeAction[]>([]);
  const [actionsScope, setActionsScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    let polling = false;
    setStates({ texlab: { state: 'starting', generation: 0 }, ltex: { state: 'starting', generation: 0 } });
    const update = (server: Service, state: ServiceState, restarted = false) => {
      if (!active) return;
      setStates((before) => {
        const previous = before[server];
        if (previous.state === state && !restarted) return before;
        return { ...before, [server]: { state, generation: previous.generation + 1 } };
      });
    };
    const listener = onNative<{ workspaceId: string; server: string; state: string }>('languageServiceState', (event) => {
      if (event.workspaceId !== workspaceId || (event.server !== 'texlab' && event.server !== 'ltex')) return;
      serviceEvents.current[event.server]++;
      if (event.state === 'ready') update(event.server, 'ready', true);
      else if (event.state === 'restarted') update(event.server, 'starting', true);
      else if (event.state === 'unavailable') update(event.server, 'unavailable');
    });
    void listener.catch(() => {});
    const poll = async () => {
      if (polling || !active) return;
      polling = true;
      try {
        for (const server of ['texlab', 'ltex'] as const) {
          const sequence = serviceEvents.current[server];
          try {
            const response = await api.lspPoll(workspaceId, server);
            if (!active) return;
            if (sequence === serviceEvents.current[server]) update(server, response.ready ? 'ready' : 'starting');
          } catch {
            if (sequence === serviceEvents.current[server]) update(server, 'unavailable');
          }
        }
      } finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => { active = false; window.clearInterval(timer); void listener.then((stop) => stop()).catch(() => {}); };
  }, [workspaceId]);

  const documentScope = `${workspaceId}\0${path}`;
  const outlineScope = `${documentScope}\0${lspVersion ?? 'unknown'}\0${states.texlab.generation}`;
  useEffect(() => {
    if (!path || !Number.isSafeInteger(lspVersion) || states.texlab.state !== 'ready') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const started = Date.now();
    setOutline((before) => ({ documentScope, scope: outlineScope, state: 'loading', nodes: before.documentScope === documentScope ? before.nodes : [], truncated: before.documentScope === documentScope && before.truncated }));
    const load = async () => {
      try {
        const response = await requestLsp<LspSymbol[]>(workspaceId, 'texlab', 'textDocument/documentSymbol', path, {}, lspVersion, controller.signal);
        if (!active) return;
        const result = outlineSymbols(Array.isArray(response) ? response : [], path);
        if (!result.hasSections && /\.(tex|ltx|sty|cls)$/i.test(path)) {
          const fallback = listOutline(content, path);
          result.nodes = [...result.nodes, ...fallback.nodes].sort((a, b) => a.line - b.line || a.column - b.column);
          result.truncated ||= fallback.truncated;
        }
        setOutline({ documentScope, scope: outlineScope, state: 'ready', nodes: result.nodes, truncated: result.truncated });
      } catch (error) {
        if (!active) return;
        const code = asAppError(error).code;
        if (['LSP_DOCUMENT_NOT_SYNCHRONIZED', 'LSP_BUSY', 'LSP_UNAVAILABLE'].includes(code) && Date.now() - started < 10000) {
          timer = setTimeout(() => void load(), 200);
        } else setOutline((before) => ({ ...before, documentScope, scope: outlineScope, state: 'error' }));
      }
    };
    // The editor coalesces changes for 220 ms. The backend also checks the exact version,
    // so a slow change or document replay cannot produce an older outline.
    timer = setTimeout(() => void load(), 300);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [workspaceId, path, lspVersion, content, states.texlab.state, documentScope, outlineScope, outlineRetry]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setNotice('');
    try { await operation(); }
    catch (error) { const message = displayAppError(error, language, 'serviceUnavailable'); setNotice(message); onError(message); }
    finally { setBusy(false); }
  };
  const lspPosition = { line: Math.max(0, (position?.line ?? 1) - 1), character: Math.max(0, (position?.column ?? 1) - 1) };
  const range = { start: lspPosition, end: lspPosition };
  const scope = `${workspaceId}\0${path}\0${lspVersion ?? 'unknown'}`;
  const visibleActions = actionsScope === scope ? actions : [];
  const currentDocument = outline.documentScope === documentScope;
  const showTree = currentDocument && outline.nodes.length > 0;
  const outlineUnavailable = states.texlab.state === 'unavailable';
  const outlineWaiting = !outlineUnavailable && Number.isSafeInteger(lspVersion) && (states.texlab.state !== 'ready' || outline.scope !== outlineScope || outline.state === 'loading');
  const outlineFailed = !outlineUnavailable && !outlineWaiting && currentDocument && outline.state === 'error';
  const codeActionContext = (server: Service) => {
    const relevant = diagnostics.filter((item) => item.source === server && item.uri === path && item.range && item.range.startLine <= lspPosition.line && item.range.endLine >= lspPosition.line && (item.range.startLine < lspPosition.line || item.range.startColumn <= lspPosition.character) && (item.range.endLine > lspPosition.line || item.range.endColumn >= lspPosition.character)).slice(0, 20);
    const issue = relevant[0];
    const issueRange = issue?.range ? { start: { line: issue.range.startLine, character: issue.range.startColumn }, end: { line: issue.range.endLine, character: issue.range.endColumn } } : range;
    return { range: issueRange, context: { diagnostics: relevant.map((item) => ({ range: { start: { line: item.range!.startLine, character: item.range!.startColumn }, end: { line: item.range!.endLine, character: item.range!.endColumn } }, message: item.message, source: server === 'ltex' ? 'LTeX' : 'texlab', code: item.lspCode, severity: item.severity === 'error' ? 1 : item.severity === 'warning' ? 2 : 3 })) } };
  };

  return <section className="lsp-tools" aria-label={t(language, 'languageServices')}>
    <div className="lsp-tools-status" role="status">
      {(['texlab', 'ltex'] as const).map((server) => <span key={server}>{server === 'texlab' ? 'TexLab' : 'LTeX+'}: {states[server].state === 'ready' ? t(language, 'statusReady') : states[server].state === 'unavailable' ? t(language, 'serviceUnavailable') : t(language, 'serviceStarting')}</span>)}
    </div>
    <div className="lsp-tools-actions">
      <Button type="button" disabled={busy || !path} onClick={() => void run(async () => { const response = await requestLsp<LspLocation[]>(workspaceId, 'texlab', 'textDocument/references', path, { position: lspPosition, context: { includeDeclaration: true } }); setReferences(Array.isArray(response) ? response.filter((item) => !!item.path && !!item.range) : []); })}>{t(language, 'references')}</Button>
      <Button type="button" disabled={busy || !path} onClick={() => void run(async () => { const responses = await Promise.allSettled((['texlab', 'ltex'] as const).map((server) => requestLsp<LspCodeAction[]>(workspaceId, server, 'textDocument/codeAction', path, codeActionContext(server)))); const found = responses.flatMap((result) => result.status === 'fulfilled' && Array.isArray(result.value) ? result.value.filter((item) => !!item.title && Array.isArray(item.edits)) : []); if (!found.length && responses.every((result) => result.status === 'rejected')) throw responses[0].reason; const distinct = new Map<string, LspCodeAction>(); for (const item of found) { const key = JSON.stringify([item.title, item.edits]); if (!distinct.has(key)) distinct.set(key, item); } setActions([...distinct.values()].slice(0, 100)); setActionsScope(scope); })}>{t(language, 'codeActions')}</Button>
      <Button type="button" disabled={busy} onClick={() => void run(async () => { serviceEvents.current.texlab++; setStates((before) => ({ ...before, texlab: { state: 'starting', generation: before.texlab.generation + 1 } })); await api.restartLanguageService(workspaceId, 'texlab'); })}>{t(language, 'restartTexlab')}</Button>
      <Button type="button" disabled={busy} onClick={() => void run(async () => { serviceEvents.current.ltex++; setStates((before) => ({ ...before, ltex: { state: 'starting', generation: before.ltex.generation + 1 } })); await api.restartLanguageService(workspaceId, 'ltex'); })}>{t(language, 'restartLtex')}</Button>
    </div>
    {notice && <Notice kind="error">{notice}</Notice>}
    <section aria-label={t(language, 'outline')} aria-busy={outlineWaiting}><h3>{t(language, 'outline')}</h3>
      {showTree && <OutlineTree key={`${workspaceId}:${path}`} nodes={outline.nodes} language={language} onNavigate={(path, line, column, title) => onOutlineNavigate ? onOutlineNavigate(path, line, column, title) : onNavigate(path, line, column)}/>}
      {outlineUnavailable ? <Notice kind="error">{t(language, 'serviceUnavailable')}</Notice>
        : !Number.isSafeInteger(lspVersion) ? <Notice>{t(language, 'outlineDocumentUnavailable')}</Notice>
        : outlineWaiting ? <Notice>{t(language, showTree ? 'outlineUpdating' : 'outlineLoading')}</Notice>
        : outlineFailed ? <><Notice kind="error">{t(language, 'outlineFailed')}</Notice><Button type="button" onClick={() => setOutlineRetry((value) => value + 1)}>{t(language, 'retry')}</Button></>
        : !showTree ? <><Notice>{t(language, /\.bib$/i.test(path) ? 'outlineEmptyBib' : 'outlineEmpty')}</Notice>{outline.truncated && <Notice>{t(language, 'outlineTruncated')}</Notice>}</>
        : outline.truncated ? <Notice>{t(language, 'outlineTruncated')}</Notice> : null}
    </section>
    <section aria-label={t(language, 'references')}><h3>{t(language, 'references')}</h3>{references.length ? <ul>{references.slice(0, 200).map((item, index) => <li key={`${item.path}:${item.range.start.line}:${index}`}><Button type="button" kind="quiet" onClick={() => onNavigate(item.path, item.range.start.line + 1, item.range.start.character + 1)}>{item.path}:{item.range.start.line + 1}</Button></li>)}</ul> : <Notice>{t(language, 'noReferences')}</Notice>}</section>
    <section aria-label={t(language, 'codeActions')}><h3>{t(language, 'codeActions')}</h3>{visibleActions.length ? <ul>{visibleActions.slice(0, 50).map((action, index) => <li key={`${action.title}:${index}`}><Button type="button" kind="quiet" disabled={busy} onClick={() => void run(async () => onReview(await reviewCodeAction(workspaceId, action, { path, lspVersion, documentDirty }), action.title))}>{action.title} · {t(language, 'reviewCodeAction')}</Button></li>)}</ul> : <Notice>{t(language, 'noCodeActions')}</Notice>}</section>
  </section>;
}
