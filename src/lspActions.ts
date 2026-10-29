import { api, type ReviewedChange } from './bridge';

export type LspPosition = { line: number; character: number };
export type LspRange = { start: LspPosition; end: LspPosition };
export type LspLocation = { path: string; range: LspRange };
export type LspSymbol = { name: string; kind: number; range?: LspRange; selectionRange?: LspRange; children?: LspSymbol[]; location?: { path?: string; range: LspRange } };
export type LspCodeAction = { title: string; kind?: string; edits: { path: string; range: LspRange; newText: string; expectedVersion?: number | null }[] };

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

export function flattenSymbols(symbols: LspSymbol[], path: string): { name: string; path: string; line: number; column: number; depth: number }[] {
  const result: { name: string; path: string; line: number; column: number; depth: number }[] = [];
  const visit = (items: LspSymbol[], depth: number) => {
    if (depth > 12 || result.length > 500) return;
    for (const item of items) {
      const range = item.selectionRange ?? item.range ?? item.location?.range;
      const target = item.location?.path ?? path;
      if (!range || !target || !item.name || !Number.isSafeInteger(range.start.line) || !Number.isSafeInteger(range.start.character)) continue;
      result.push({ name: item.name, path: target, line: range.start.line + 1, column: range.start.character + 1, depth });
      if (item.children) visit(item.children, depth + 1);
    }
  };
  visit(symbols, 0);
  return result;
}

export async function reviewCodeAction(workspaceId: string, action: LspCodeAction, current?: { path: string; lspVersion?: number; documentDirty?: boolean }): Promise<ReviewedChange[]> {
  if (!action.edits?.length || action.edits.length > 100) throw new Error('Language service action has no reviewable edits');
  if (current?.documentDirty) throw new Error('Save the document before reviewing a language service change');
  const grouped = new Map<string, LspCodeAction['edits']>();
  for (const edit of action.edits) {
    if (!edit.path || edit.path.startsWith('/') || /^[A-Za-z]:/.test(edit.path) || edit.path.split(/[\\/]/).includes('..') || edit.newText.length > 1024 * 1024) throw new Error('Language service edit path or text is invalid');
    if (edit.expectedVersion != null && (edit.path !== current?.path || edit.expectedVersion !== current?.lspVersion)) throw new Error('Language service suggestion is stale; request fixes again');
    const group = grouped.get(edit.path) ?? [];
    group.push(edit);
    grouped.set(edit.path, group);
  }
  const changes: ReviewedChange[] = [];
  for (const [path, edits] of grouped) {
    const document = await api.readDocument(workspaceId, path);
    const ranges = edits.map((edit) => ({ start: offsetAt(document.content, edit.range.start), end: offsetAt(document.content, edit.range.end), text: edit.newText }));
    ranges.sort((a, b) => b.start - a.start || b.end - a.end);
    let previousStart = document.content.length + 1;
    let after = document.content;
    for (const range of ranges) {
      if (range.end < range.start || range.end > previousStart || range.start < 0) throw new Error('Language service edits overlap or are reversed');
      after = after.slice(0, range.start) + range.text + after.slice(range.end);
      previousStart = range.start;
    }
    changes.push({ path, before: document.content, after, expectedRevision: document.revision });
  }
  return changes;
}
