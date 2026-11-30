import { Text } from '@codemirror/state';
import { expect, it } from 'vitest';
import { completionDocumentation, completionRange, completionText } from '../lspCompletion';

it('uses the LSP replacement range instead of a guessed word prefix', () => {
  const doc = Text.of(['Grüße \\cite{old}']);
  const item = { label: 'new', textEdit: { newText: 'new', insert: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, replace: { start: { line: 0, character: 12 }, end: { line: 0, character: 15 } } } };
  expect(completionRange(doc, item, 0, 1)).toEqual({ from: 12, to: 15 });
});

it('removes snippet markers and positions the first editable placeholder', () => {
  expect(completionText({ label: 'fraction', insertTextFormat: 2, insertText: '\\frac{${1:num}}{${2:den}}$0' })).toEqual({ text: '\\frac{num}{den}', selection: { from: 6, to: 9 } });
  expect(completionText({ label: 'escaped', insertTextFormat: 2, insertText: '\\$${1|a,b|}' })).toEqual({ text: '$a', selection: { from: 1, to: 2 } });
});

it('accepts both LSP documentation forms, preserving text and limiting its size', () => {
  expect(completionDocumentation({
    label: 'frac', documentation: '  Fractions  ',
  })).toBe('Fractions');
  expect(completionDocumentation({
    label: 'book', documentation: { kind: 'plaintext', value: 'First line\nSecond line' },
  })).toBe('First line\nSecond line');
  expect(completionDocumentation({
    label: 'book', documentation: 'x'.repeat(5_000),
  })).toBe('x'.repeat(800) + '…');
});

it('omits TexLab embedded image previews from textual completion help', () => {
  expect(completionDocumentation({
    label: 'alpha',
    documentation: {
      kind: 'markdown',
      value: '![alpha](data:image/png;base64,' + 'A'.repeat(1_000) + '|width=48,height=48)',
    },
  })).toBe('');
});
