import type { Text } from '@codemirror/state';
import type { Diagnostic as CmDiagnostic } from '@codemirror/lint';
import type { Diagnostic } from './bridge';

export function mapEditorDiagnostics(doc: Text, path: string, diagnostics: Diagnostic[]): CmDiagnostic[] {
  const position = (lineNumber: number, column: number) => {
    const line = doc.line(Math.max(1, Math.min(doc.lines, lineNumber + 1)));
    return Math.min(line.to, line.from + Math.max(0, column));
  };
  return diagnostics.filter((item) => item.uri === path && item.range).map((item) => {
    const range = item.range!;
    const from = position(range.startLine, range.startColumn);
    const to = Math.max(from, position(range.endLine, range.endColumn));
    return {
      from,
      to: to === from ? Math.min(doc.length, from + 1) : to,
      severity: item.severity === 'information' ? 'info' : item.severity,
      message: item.message,
    };
  });
}
