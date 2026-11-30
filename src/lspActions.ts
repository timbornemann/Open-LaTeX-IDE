import type { Text } from '@codemirror/state';
import { api, requestLsp, type Diagnostic, type ReviewedChange } from './bridge';

export type LspPosition = { line: number; character: number };
export type LspRange = { start: LspPosition; end: LspPosition };
export type LspLocation = { path: string; range: LspRange };
export type LspSymbol = { name: string; kind: number; range?: LspRange; selectionRange?: LspRange; children?: LspSymbol[]; location?: { path?: string; range: LspRange } };
export type LspCodeAction = { title: string; kind?: string; isPreferred?: boolean; edits: { path: string; range: LspRange; newText: string; expectedVersion?: number | null }[] };

export function languageCodeActionContexts(path: string, position: LspPosition, diagnostics: Diagnostic[], atDiagnosticOnly = false) {
  return (['ltex', 'texlab'] as const).flatMap((server) => {
    const relevant = diagnostics.flatMap((item) => {
      const range = item.range;
      if (item.source !== server || item.uri !== path || !range ||
          range.startLine > position.line || range.endLine < position.line ||
          (range.startLine === position.line && range.startColumn > position.character) ||
          (range.endLine === position.line && range.endColumn < position.character)) return [];
      return [{
        range: {
          start: { line: range.startLine, character: range.startColumn },
          end: { line: range.endLine, character: range.endColumn },
        },
        message: item.message,
        source: server === 'ltex' ? 'LTeX' : 'texlab',
        code: item.lspCode,
        severity: item.severity === 'error' ? 1 : item.severity === 'warning' ? 2 : 3,
      }];
    }).slice(0, 20);
    if (atDiagnosticOnly && !relevant.length) return [];
    return [{
      server,
      params: {
        range: relevant[0]?.range ?? { start: position, end: position },
        context: { diagnostics: relevant },
      },
    }];
  });
}

export async function requestLanguageCodeActions(
  workspaceId: string, path: string, contexts: ReturnType<typeof languageCodeActionContexts>,
  version?: number, signal?: AbortSignal,
) {
  if (!contexts.length) return [];
  const responses = await Promise.allSettled(contexts.map(({ server, params }) => version === undefined
    ? requestLsp<LspCodeAction[]>(workspaceId, server, 'textDocument/codeAction', path, params)
    : requestLsp<LspCodeAction[]>(workspaceId, server, 'textDocument/codeAction', path, params, version, signal)));
  const distinct = new Map<string, LspCodeAction>();
  for (const response of responses) {
    if (response.status !== 'fulfilled' || !Array.isArray(response.value)) continue;
    for (const action of response.value) {
      if (typeof action?.title !== 'string' || !action.title.trim() || !Array.isArray(action.edits) ||
          !action.edits.length || action.edits.length > 100) continue;
      const key = JSON.stringify([action.title, action.edits]);
      if (!distinct.has(key)) distinct.set(key, action);
      if (distinct.size >= 100) return [...distinct.values()];
    }
  }
  if (!distinct.size && responses.every((response) => response.status === 'rejected')) throw responses[0].reason;
  return [...distinct.values()];
}

function offsetAt(content: string, position: LspPosition): number {
  if (!Number.isSafeInteger(position.line) || !Number.isSafeInteger(position.character) || position.line < 0 || position.character < 0) throw new Error('Invalid language service edit range');
  let start = 0;
  for (let line = 0; line < position.line; line++) {
    const newline = content.indexOf('\n', start);
    if (newline < 0) throw new Error('Language service edit line is outside document');
    start = newline + 1;
  }
  const end = content.indexOf('\n', start);
  const lineEnd = end < 0 ? content.length : end;
  const offset = start + position.character;
  if (offset > lineEnd || offset > content.length) throw new Error('Language service edit column is outside document');
  return offset;
}

function orderedEdits(edits: LspCodeAction['edits'], offset: (position: LspPosition) => number) {
  const ranges = edits.map((edit) => {
    if (typeof edit.newText !== 'string' || edit.newText.length > 1024 * 1024)
      throw new Error('Language service edit text is invalid');
    return { from: offset(edit.range.start), to: offset(edit.range.end), insert: edit.newText };
  }).sort((a, b) => a.from - b.from || a.to - b.to);
  let previousEnd = 0;
  for (const range of ranges) {
    if (range.from < previousEnd || range.to < range.from)
      throw new Error('Language service edits overlap or are reversed');
    previousEnd = range.to;
  }
  return ranges;
}

export function editorCodeActionChanges(doc: Text, path: string, action: LspCodeAction, version: number) {
  if (!action.edits.length || action.edits.length > 100 ||
      action.edits.some((edit) => edit.path !== path || (edit.expectedVersion != null && edit.expectedVersion !== version)))
    throw new Error('Language service suggestion does not match this document version');
  return orderedEdits(action.edits, ({ line, character }) => {
    if (!Number.isSafeInteger(line) || line < 0 || line >= doc.lines ||
        !Number.isSafeInteger(character) || character < 0)
      throw new Error('Invalid language service edit range');
    const row = doc.line(line + 1);
    if (character > row.length) throw new Error('Language service edit column is outside document');
    return row.from + character;
  });
}

export type OutlineSymbol = {
  name: string;
  path: string;
  line: number;
  column: number;
  children: OutlineSymbol[];
};

/** Keep TexLab's document structure without treating list items and definitions as headings. */
export function outlineSymbols(symbols: LspSymbol[], path: string): { nodes: OutlineSymbol[]; truncated: boolean; hasSections: boolean } {
  const bibliography = /\.bib$/i.test(path);
  let kept = 0;
  let scanned = 0;
  let truncated = false;
  let hasSections = false;
  const visit = (items: LspSymbol[], depth: number): OutlineSymbol[] => {
    if (depth > 32) { truncated = true; return []; }
    const nodes: OutlineSymbol[] = [];
    for (const item of items) {
      if (++scanned > 50000 || kept >= 2000) { truncated = true; break; }
      if (!item || typeof item !== 'object') continue;
      // TexLab uses Module for sectioning commands and Method for figures/tables.
      // BibTeX entries are already useful top-level symbols; their fields are not headings.
      const structural = bibliography ? depth === 0 : item.kind === 2 || item.kind === 6;
      if (!structural) {
        // List items and command definitions are not containers for outline sections.
        if (!bibliography && item.kind !== 22 && item.kind !== 20 && Array.isArray(item.children))
          nodes.push(...visit(item.children, depth + 1));
        continue;
      }
      // TexLab's section selectionRange may point at a later \label; its range starts
      // at the sectioning command, which is the intended navigation target here.
      const range = !bibliography && item.kind === 2
        ? item.range ?? item.selectionRange ?? item.location?.range
        : item.selectionRange ?? item.range ?? item.location?.range;
      const target = item.location?.path ?? path;
      const start = range?.start;
      if (typeof item.name !== 'string' || !item.name.trim() || typeof target !== 'string' || !target ||
          /^[\\/]/.test(target) || /^[A-Za-z]:/.test(target) || target.split(/[\\/]/).includes('..') ||
          !start || !Number.isSafeInteger(start.line) || start.line < 0 ||
          !Number.isSafeInteger(start.character) || start.character < 0) continue;
      kept++;
      if (!bibliography && item.kind === 2) hasSections = true;
      nodes.push({
        name: item.name,
        path: target,
        line: start.line + 1,
        column: start.character + 1,
        children: !bibliography && Array.isArray(item.children) ? visit(item.children, depth + 1) : [],
      });
    }
    return nodes;
  };
  const nodes = visit(Array.isArray(symbols) ? symbols : [], 0);
  return { nodes, truncated, hasSections };
}

export async function reviewCodeAction(workspaceId: string, action: LspCodeAction, current?: { path: string; lspVersion?: number; documentDirty?: boolean }): Promise<ReviewedChange[]> {
  if (!action.edits?.length || action.edits.length > 100) throw new Error('Language service action has no reviewable edits');
  if (current?.documentDirty) throw new Error('Save the document before reviewing a language service change');
  const grouped = new Map<string, LspCodeAction['edits']>();
  for (const edit of action.edits) {
    if (!edit.path || /^[\\/]/.test(edit.path) || /^[A-Za-z]:/.test(edit.path) || edit.path.split(/[\\/]/).includes('..')) throw new Error('Language service edit path is invalid');
    if (edit.expectedVersion != null && (edit.path !== current?.path || edit.expectedVersion !== current?.lspVersion)) throw new Error('Language service suggestion is stale; request fixes again');
    const group = grouped.get(edit.path) ?? [];
    group.push(edit);
    grouped.set(edit.path, group);
  }
  const changes: ReviewedChange[] = [];
  for (const [path, edits] of grouped) {
    const document = await api.readDocument(workspaceId, path);
    const ranges = orderedEdits(edits, (position) => offsetAt(document.content, position));
    let after = document.content;
    for (const { from, to, insert } of ranges.reverse())
      after = after.slice(0, from) + insert + after.slice(to);
    changes.push({ path, before: document.content, after, expectedRevision: document.revision });
  }
  return changes;
}
