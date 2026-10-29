import { cleanup, render, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '../Editor';

const clientRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
const boundingRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
beforeEach(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});
afterEach(() => {
  cleanup();
  if (clientRects) Object.defineProperty(Range.prototype, 'getClientRects', clientRects); else delete (Range.prototype as Partial<Range>).getClientRects;
  if (boundingRect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', boundingRect); else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  vi.restoreAllMocks();
});

describe('source navigation', () => {
  it('moves the cursor and requests that the destination be scrolled into view', async () => {
    const scroll = vi.spyOn(EditorView, 'scrollIntoView');
    const text = Array.from({ length: 160 }, (_, index) => `Line ${index + 1}`).join('\n');
    const view = render(<Editor workspaceId="w" path="main.tex" value={text} onChange={vi.fn()} onSave={vi.fn()} onCursor={vi.fn()} diagnostics={[]} onForward={vi.fn()} onDefinition={vi.fn()} navigation={{ path: 'main.tex', line: 125, column: 3, id: 1 }}/>);
    const editor = EditorView.findFromDOM(view.container.querySelector('.cm-content')!)!;
    const position = editor.state.doc.line(125).from + 2;
    await waitFor(() => expect(editor.state.selection.main.head).toBe(position));
    expect(scroll).toHaveBeenCalledWith(position, { y: 'center' });
  });
});
