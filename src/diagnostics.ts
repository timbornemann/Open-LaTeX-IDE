import type { Diagnostic } from './bridge';

type Result = { diagnostics: Diagnostic[]; rejected: number };
export const diagnosticSourceLabels: Record<Diagnostic['source'], string> = {
  latexmk: 'latexmk',
  make4ht: 'make4ht',
  texlab: 'TexLab',
  ltex: 'LTeX+',
};
const sourceNames = new Set(Object.keys(diagnosticSourceLabels));
const validPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..') && !value.includes(':');
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const nonNegative = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

function flatRange(value: unknown): Diagnostic['range'] | null {
  if (value == null) return undefined;
  const range = record(value);
  if (!range || !nonNegative(range.startLine) || !nonNegative(range.startColumn) || !nonNegative(range.endLine) || !nonNegative(range.endColumn)) return null;
  return { startLine: range.startLine, startColumn: range.startColumn, endLine: range.endLine, endColumn: range.endColumn };
}

function lspRange(value: unknown): Diagnostic['range'] | null {
  const range = record(value);
  const start = record(range?.start);
  const end = record(range?.end);
  if (!start || !end || !nonNegative(start.line) || !nonNegative(start.character) || !nonNegative(end.line) || !nonNegative(end.character)) return null;
  return { startLine: start.line, startColumn: start.character, endLine: end.line, endColumn: end.character };
}

function severity(value: unknown): Diagnostic['severity'] | null {
  if (value === 'error' || value === 1) return 'error';
  if (value === 'warning' || value === 2) return 'warning';
  if (value === 'information' || value === 3 || value === 4 || value == null) return 'information';
  return null;
}

function externalLocation(value: unknown): Diagnostic['externalLocation'] | null {
  if (value == null) return undefined;
  const location = record(value);
  if (
    !location ||
    typeof location.path !== 'string' ||
    !location.path.trim() ||
    location.path.length > 4096 ||
    /[\r\n\0]/.test(location.path) ||
    (location.line != null && (!nonNegative(location.line) || location.line === 0))
  ) return null;
  return location.line == null
    ? { path: location.path }
    : { path: location.path, line: location.line as number };
}

export function normalizeBuildDiagnostics(raw: unknown): Result {
  if (!Array.isArray(raw)) return { diagnostics: [], rejected: 1 };
  const diagnostics: Diagnostic[] = [];
  let rejected = 0;
  for (const item of raw) {
    const value = record(item);
    const range = flatRange(value?.range);
    const level = severity(value?.severity);
    const outside = externalLocation(value?.externalLocation);
    if (
      !value ||
      !sourceNames.has(String(value.source)) ||
      (value.uri !== null && !validPath(value.uri)) ||
      typeof value.message !== 'string' ||
      !value.message.trim() ||
      !level ||
      range === null ||
      outside === null ||
      (value.uri === null && range) ||
      (value.uri !== null && outside)
    ) { rejected++; continue; }
    diagnostics.push({
      source: value.source as Diagnostic['source'],
      uri: value.uri,
      range,
      severity: level,
      message: value.message,
      ...(outside && { externalLocation: outside }),
    });
  }
  return { diagnostics, rejected };
}

export function normalizeLspDiagnostics(server: unknown, uri: unknown, raw: unknown): Result {
  if (!Array.isArray(raw) || !validPath(uri) || (server !== 'texlab' && server !== 'ltex')) return { diagnostics: [], rejected: Array.isArray(raw) ? raw.length || 1 : 1 };
  const diagnostics: Diagnostic[] = [];
  let rejected = 0;
  for (const item of raw) {
    const value = record(item);
    const range = lspRange(value?.range);
    const level = severity(value?.severity);
    if (!value || typeof value.message !== 'string' || !level || !range) { rejected++; continue; }
    const lspCode = typeof value.code === 'string' && value.code.length <= 256
      ? value.code
      : typeof value.code === 'number' && Number.isSafeInteger(value.code)
        ? value.code
        : undefined;
    diagnostics.push({ source: server, uri, range, severity: level, message: value.message, lspCode });
  }
  return { diagnostics, rejected };
}
