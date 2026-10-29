import { useEffect, useState } from 'react';
import { api, requestLsp, type Diagnostic, type ReviewedChange } from './bridge';
import { displayAppError } from './errorMessages';
import { t, type Language } from './i18n';
import { Button, Notice } from './ui';
import { flattenSymbols, reviewCodeAction, type LspCodeAction, type LspLocation, type LspSymbol } from './lspActions';

export type LspToolsProps = {
  workspaceId: string;
  path: string;
  language: Language;
  position?: { line: number; column: number };
  diagnostics?: Diagnostic[];
  lspVersion?: number;
  documentDirty?: boolean;
  onNavigate: (path: string, line: number, column: number) => void;
  onReview: (changes: ReviewedChange[], title: string) => void;
  onError: (message: string) => void;
};

type Service = 'texlab' | 'ltex';
type ServiceState = 'starting' | 'ready' | 'restarted' | 'unavailable';

export function LspTools({ workspaceId, path, language, position, diagnostics = [], lspVersion, documentDirty, onNavigate, onReview, onError }: LspToolsProps) {
  const [states, setStates] = useState<Record<Service, ServiceState>>({ texlab: 'starting', ltex: 'starting' });
  const [symbols, setSymbols] = useState<ReturnType<typeof flattenSymbols>>([]);
  const [references, setReferences] = useState<LspLocation[]>([]);
  const [actions, setActions] = useState<LspCodeAction[]>([]);
  const [actionsScope, setActionsScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    let polling = false;
    const poll = async () => {
      if (polling || !active) return;
      polling = true;
      try {
        for (const server of ['texlab', 'ltex'] as const) {
          try {
            const response = await api.lspPoll(workspaceId, server) as { events: { kind?: string }[]; ready?: boolean };
            if (!active) return;
            setStates((before) => ({ ...before, [server]: response.ready ? 'ready' : before[server] === 'unavailable' ? 'starting' : before[server] }));
            for (const event of response.events) {
              if (event.kind === 'ready' || event.kind === 'restarted') setStates((before) => ({ ...before, [server]: event.kind as ServiceState }));
            }
          } catch (error) {
            if (active) { setStates((before) => ({ ...before, [server]: 'unavailable' })); setNotice(displayAppError(error, language, 'serviceUnavailable')); }
          }
        }
      } finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, [workspaceId, language]);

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
  const codeActionContext = (server: Service) => {
    const relevant = diagnostics.filter((item) => item.source === server && item.uri === path && item.range && item.range.startLine <= lspPosition.line && item.range.endLine >= lspPosition.line && (item.range.startLine < lspPosition.line || item.range.startColumn <= lspPosition.character) && (item.range.endLine > lspPosition.line || item.range.endColumn >= lspPosition.character)).slice(0, 20);
    const issue = relevant[0];
    const issueRange = issue?.range ? { start: { line: issue.range.startLine, character: issue.range.startColumn }, end: { line: issue.range.endLine, character: issue.range.endColumn } } : range;
    return { range: issueRange, context: { diagnostics: relevant.map((item) => ({ range: { start: { line: item.range!.startLine, character: item.range!.startColumn }, end: { line: item.range!.endLine, character: item.range!.endColumn } }, message: item.message, source: server === 'ltex' ? 'LTeX' : 'texlab', code: item.lspCode, severity: item.severity === 'error' ? 1 : item.severity === 'warning' ? 2 : 3 })) } };
  };

  return <section className="lsp-tools" aria-label={t(language, 'languageServices')}>
    <div className="lsp-tools-status" role="status">
      {(['texlab', 'ltex'] as const).map((server) => <span key={server}>{server === 'texlab' ? 'TexLab' : 'LTeX+'}: {states[server] === 'ready' ? t(language, 'statusReady') : states[server] === 'unavailable' ? t(language, 'serviceUnavailable') : t(language, 'serviceStarting')}</span>)}
    </div>
    <div className="lsp-tools-actions">
      <Button type="button" disabled={busy || !path} onClick={() => void run(async () => { const response = await requestLsp<LspSymbol[]>(workspaceId, 'texlab', 'textDocument/documentSymbol', path, {}); setSymbols(flattenSymbols(Array.isArray(response) ? response : [], path)); })}>{t(language, 'outline')}</Button>
      <Button type="button" disabled={busy || !path} onClick={() => void run(async () => { const response = await requestLsp<LspLocation[]>(workspaceId, 'texlab', 'textDocument/references', path, { position: lspPosition, context: { includeDeclaration: true } }); setReferences(Array.isArray(response) ? response.filter((item) => !!item.path && !!item.range) : []); })}>{t(language, 'references')}</Button>
      <Button type="button" disabled={busy || !path} onClick={() => void run(async () => { const responses = await Promise.allSettled((['texlab', 'ltex'] as const).map((server) => requestLsp<LspCodeAction[]>(workspaceId, server, 'textDocument/codeAction', path, codeActionContext(server)))); const found = responses.flatMap((result) => result.status === 'fulfilled' && Array.isArray(result.value) ? result.value.filter((item) => !!item.title && Array.isArray(item.edits)) : []); if (!found.length && responses.every((result) => result.status === 'rejected')) throw responses[0].reason; const distinct = new Map<string, LspCodeAction>(); for (const item of found) { const key = JSON.stringify([item.title, item.edits]); if (!distinct.has(key)) distinct.set(key, item); } setActions([...distinct.values()].slice(0, 100)); setActionsScope(scope); })}>{t(language, 'codeActions')}</Button>
      <Button type="button" disabled={busy} onClick={() => void run(async () => { await api.restartLanguageService(workspaceId, 'texlab'); setStates((before) => ({ ...before, texlab: 'starting' })); })}>{t(language, 'restartTexlab')}</Button>
      <Button type="button" disabled={busy} onClick={() => void run(async () => { await api.restartLanguageService(workspaceId, 'ltex'); setStates((before) => ({ ...before, ltex: 'starting' })); })}>{t(language, 'restartLtex')}</Button>
    </div>
    {notice && <Notice kind="error">{notice}</Notice>}
    <section aria-label={t(language, 'outline')}><h3>{t(language, 'outline')}</h3>{symbols.length ? <ul>{symbols.map((item, index) => <li key={`${item.path}:${item.line}:${index}`} style={{ paddingInlineStart: `calc(${item.depth} * var(--space-4))` }}><Button type="button" kind="quiet" onClick={() => onNavigate(item.path, item.line, item.column)}>{item.name}</Button></li>)}</ul> : <Notice>{t(language, 'noOutline')}</Notice>}</section>
    <section aria-label={t(language, 'references')}><h3>{t(language, 'references')}</h3>{references.length ? <ul>{references.slice(0, 200).map((item, index) => <li key={`${item.path}:${item.range.start.line}:${index}`}><Button type="button" kind="quiet" onClick={() => onNavigate(item.path, item.range.start.line + 1, item.range.start.character + 1)}>{item.path}:{item.range.start.line + 1}</Button></li>)}</ul> : <Notice>{t(language, 'noReferences')}</Notice>}</section>
    <section aria-label={t(language, 'codeActions')}><h3>{t(language, 'codeActions')}</h3>{visibleActions.length ? <ul>{visibleActions.slice(0, 50).map((action, index) => <li key={`${action.title}:${index}`}><Button type="button" kind="quiet" disabled={busy} onClick={() => void run(async () => onReview(await reviewCodeAction(workspaceId, action, { path, lspVersion, documentDirty }), action.title))}>{action.title} · {t(language, 'reviewCodeAction')}</Button></li>)}</ul> : <Notice>{t(language, 'noCodeActions')}</Notice>}</section>
  </section>;
}
