import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { mapEditorDiagnostics } from '../editorDiagnostics';
import type { Diagnostic } from '../bridge';

describe('editor diagnostic positions', () => {
  it('matches the exact project path and converts multiline zero-based ranges', () => {
    const document = Text.of(['abc', 'def', 'ghi']);
    const diagnostics: Diagnostic[] = [
      { source: 'texlab', uri: 'a/main.tex', range: { startLine: 0, startColumn: 1, endLine: 1, endColumn: 2 }, severity: 'warning', message: 'other file' },
      { source: 'texlab', uri: 'main.tex', range: { startLine: 0, startColumn: 1, endLine: 1, endColumn: 2 }, severity: 'error', message: 'multiline' },
    ];
    const mapped = mapEditorDiagnostics(document, 'main.tex', diagnostics);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({ from: 1, to: 6, message: 'multiline' });
  });

  it.each([
    ['texlab', 2, 'TexLab · 2'],
    ['texlab', 0, 'TexLab · 0'],
    ['ltex', 'SPELLING', 'LTeX+ · SPELLING'],
    ['latexmk', undefined, 'latexmk'],
    ['make4ht', undefined, 'make4ht'],
  ] as const)('shows the source of a %s diagnostic with code %s', (source, lspCode, label) => {
    const diagnostic: Diagnostic = {
      source,
      lspCode,
      uri: 'main.tex',
      range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 2 },
      severity: 'information',
      message: 'Message from the tool',
    };
    const [mapped] = mapEditorDiagnostics(Text.of(['abc']), 'main.tex', [diagnostic]);
    expect(mapped).toMatchObject({ source: label, message: diagnostic.message, severity: 'info' });
  });
});
