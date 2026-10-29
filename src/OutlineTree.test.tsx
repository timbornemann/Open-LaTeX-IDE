import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OutlineTree } from './OutlineTree';

describe('outline tree', () => {
  it('supports hierarchy navigation, collapse, and source navigation with a keyboard', () => {
    const navigate = vi.fn();
    const view = render(<OutlineTree language="en" onNavigate={navigate} nodes={[
      { name: 'Chapter', path: 'main.tex', line: 2, column: 1, children: [
        { name: 'Section', path: 'main.tex', line: 5, column: 1, children: [] },
      ] },
      { name: 'Next', path: 'main.tex', line: 10, column: 1, children: [] },
    ]}/>);
    const chapter = view.getByRole('treeitem', { name: 'Chapter' });
    const section = view.getByRole('treeitem', { name: 'Section' });
    expect(section).toHaveAttribute('aria-level', '2');
    chapter.focus();
    fireEvent.keyDown(chapter, { key: 'ArrowRight' });
    expect(section).toHaveFocus();
    fireEvent.keyDown(section, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('main.tex', 5, 1, 'Section');
    fireEvent.keyDown(section, { key: 'ArrowLeft' });
    expect(chapter).toHaveFocus();
    fireEvent.keyDown(chapter, { key: 'ArrowLeft' });
    expect(chapter).toHaveAttribute('aria-expanded', 'false');
    expect(view.queryByRole('treeitem', { name: 'Section' })).toBeNull();
    fireEvent.keyDown(chapter, { key: 'ArrowDown' });
    expect(view.getByRole('treeitem', { name: 'Next' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(chapter).toHaveFocus();
    fireEvent.click(chapter.parentElement!.querySelector('.tree-disclosure')!);
    expect(view.getByRole('treeitem', { name: 'Section' })).toBeTruthy();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('keeps keyboard focus when the focused title changes during a refresh', () => {
    const node = { name: 'Original', path: 'main.tex', line: 2, column: 1, children: [] };
    const view = render(<OutlineTree language="en" onNavigate={vi.fn()} nodes={[node]}/>);
    const row = view.getByRole('treeitem', { name: 'Original' });
    row.focus();
    view.rerender(<OutlineTree language="en" onNavigate={vi.fn()} nodes={[{ ...node, name: 'Edited' }]}/>);
    expect(view.getByRole('treeitem', { name: 'Edited' })).toBe(row);
    expect(row).toHaveFocus();
  });
});
