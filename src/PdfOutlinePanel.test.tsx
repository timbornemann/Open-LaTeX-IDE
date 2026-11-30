import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import type { PdfBookmark } from './pdfBookmarks';

it('allows keyboard navigation and keeps a collapsed branch when the panel reopens', () => {
  const section: PdfBookmark = { id: 'section', title: 'Section', destination: 'section.1', children: [] };
  const chapter: PdfBookmark = { id: 'chapter', title: 'Chapter', destination: null, children: [section] };
  const onSelect = vi.fn();
  const props = { id: 'pdf-outline-test', language: 'en', nodes: [chapter], partial: false, state: 'ready', onSelect } as const;
  const view = render(<PdfOutlinePanel {...props}/>);
  const row = view.getByRole('treeitem', { name: 'Chapter' });
  row.focus();
  fireEvent.keyDown(row, { key: 'Enter' });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  expect(onSelect).not.toHaveBeenCalled();
  view.rerender(<PdfOutlinePanel {...props} hidden/>);
  expect(view.queryByRole('tree')).toBeNull();
  view.rerender(<PdfOutlinePanel {...props}/>);
  expect(view.queryByRole('treeitem', { name: 'Section' })).toBeNull();

  row.focus();
  fireEvent.keyDown(row, { key: 'ArrowRight' });
  fireEvent.keyDown(row, { key: 'ArrowRight' });
  const target = view.getByRole('treeitem', { name: 'Section' });
  expect(target).toHaveFocus();
  fireEvent.keyDown(target, { key: ' ' });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(section);
  view.rerender(<PdfOutlinePanel {...props} selectedId={section.id}/>);
  expect(target).toHaveAttribute('aria-selected', 'true');
});
