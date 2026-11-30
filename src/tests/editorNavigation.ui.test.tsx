import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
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
  it('ends a composition in its original document when the source tab changes', () => {
    const start = vi.fn();
    const next = vi.fn();
    const editor = (path: string, onCompositionChange: (composing: boolean) => void) => (
      <Editor workspaceId="w" path={path} value="Text" onChange={vi.fn()}
        onCompositionChange={onCompositionChange} onSave={vi.fn()} onCursor={vi.fn()}
        diagnostics={[]} onForward={vi.fn()} onDefinition={vi.fn()} />
    );
    const view = render(editor('main.tex', start));
    fireEvent.compositionStart(view.getByRole('textbox'));
    expect(start.mock.calls).toEqual([[true]]);

    view.rerender(editor('chapter.tex', next));
    expect(start.mock.calls).toEqual([[true], [false]]);
    expect(next).not.toHaveBeenCalled();
    fireEvent.compositionStart(view.getByRole('textbox'));
    fireEvent.compositionEnd(view.getByRole('textbox'));
    expect(next.mock.calls).toEqual([[true], [false]]);
  });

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
