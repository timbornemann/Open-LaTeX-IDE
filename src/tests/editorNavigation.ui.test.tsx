import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '../Editor';
import type { SourceNavigation } from '../sourceNavigation';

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

  it('marks the mapped source line and clamps a stale location to the document', () => {
    const onChange = vi.fn();
    const { container } = render(
      <Editor workspaceId="w" path="chapter.tex" value={'Beginning\nFinal line'} onChange={onChange}
        onSave={vi.fn()} onCursor={vi.fn()} diagnostics={[]} onForward={vi.fn()} onDefinition={vi.fn()}
        navigation={{
          path: 'chapter.tex', line: 75, column: 80, id: 1,
          range: { start: { line: 74, character: 79 }, end: { line: 74, character: 83 } },
        }} />,
    );
    const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
    expect(container.querySelector('.cm-source-navigation-line')).toHaveTextContent('Final line');
    expect(container.querySelector('.cm-source-navigation-range')).toBeNull();
    expect(editor.state.selection.main.head).toBe(editor.state.doc.length);
    expect(editor.state.selection.main.empty).toBe(true);
    expect(editor.hasFocus).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('marks an exact UTF-16 range together with its destination line', () => {
    const { container } = render(
      <Editor workspaceId="w" path="commands.sty" value={'Start\né😀\\hello{World}'} onChange={vi.fn()}
        onSave={vi.fn()} onCursor={vi.fn()} diagnostics={[]} onForward={vi.fn()} onDefinition={vi.fn()}
        navigation={{
          path: 'commands.sty', line: 2, column: 4, id: 1,
          range: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } },
        }} />,
    );
    const editor = EditorView.findFromDOM(container.querySelector('.cm-content')!)!;
    expect(container.querySelector('.cm-source-navigation-line')).toHaveTextContent('é😀\\hello{World}');
    expect(container.querySelector('.cm-source-navigation-range')).toHaveTextContent('\\hello');
    expect(editor.state.selection.main.empty).toBe(true);
  });

  it('replaces a prior mark and clears it when the editor selection or text changes', () => {
    const editorFor = (navigation: SourceNavigation) => (
      <Editor workspaceId="w" path="main.tex" value={'First\nSecond'} onChange={vi.fn()}
        onSave={vi.fn()} onCursor={vi.fn()} diagnostics={[]} onForward={vi.fn()} onDefinition={vi.fn()}
        navigation={navigation} />
    );
    const view = render(editorFor({ path: 'main.tex', line: 1, column: 1, id: 1 }));
    const editor = EditorView.findFromDOM(view.container.querySelector('.cm-content')!)!;
    const marks = () => view.container.querySelectorAll('.cm-source-navigation-line');
    expect(marks()[0]).toHaveTextContent('First');
    view.rerender(editorFor({ path: 'main.tex', line: 2, column: 1, id: 2 }));
    expect(marks()).toHaveLength(1);
    expect(marks()[0]).toHaveTextContent('Second');
    act(() => editor.dispatch({ selection: { anchor: 0 } }));
    expect(marks()).toHaveLength(0);
    view.rerender(editorFor({ path: 'main.tex', line: 2, column: 1, id: 3 }));
    expect(marks()).toHaveLength(1);
    act(() => editor.dispatch({ changes: { from: 0, insert: 'Edit ' } }));
    expect(marks()).toHaveLength(0);
  });
});
