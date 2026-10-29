import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MathAssistant } from './MathAssistant';

afterEach(cleanup);

describe('MathAssistant', () => {
  it('previews selected math and inserts searched symbols locally', async () => {
    const onInsert = vi.fn();
    const view = render(<MathAssistant language="en" selectedText="$x^2$" onInsert={onInsert} onClose={vi.fn()}/>);
    await waitFor(() => expect(document.querySelector('math')).not.toBeNull());
    fireEvent.change(view.getByLabelText('Search symbols'), { target: { value: 'alpha' } });
    fireEvent.click(view.getByRole('button', { name: 'alpha: \\alpha' }));
    fireEvent.click(view.getByRole('button', { name: 'Insert formula' }));
    expect(onInsert).toHaveBeenCalledWith('\\alpha x^2');
  });

  it('rejects untrusted resource commands in the preview', async () => {
    const onInsert = vi.fn();
    const view = render(<MathAssistant language="de" selectedText={'\\includegraphics{https://example.com/a.png}'} onInsert={onInsert} onClose={vi.fn()}/>);
    await waitFor(() => expect(view.getByText('Vorschau für diese Formel nicht verfügbar')).toBeTruthy());
    expect(document.querySelector('img')).toBeNull();
    expect(view.getByRole('button', { name: 'Formel einfügen' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(view.getByRole('button', { name: 'Formel einfügen' }));
    expect(onInsert).toHaveBeenCalledWith('\\includegraphics{https://example.com/a.png}');
  });
  it('allows project-defined macros when KaTeX cannot preview them', async () => {
    const onInsert = vi.fn();
    const view = render(<MathAssistant language="en" selectedText={'\\projectMacro{x}'} onInsert={onInsert} onClose={vi.fn()}/>);
    await waitFor(() => expect(view.getByText('Preview unavailable for this formula')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Insert formula' }));
    expect(onInsert).toHaveBeenCalledWith('\\projectMacro{x}');
  });
});
