import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectConfig } from '../bridge';
import { ProfileSettings } from '../ProfileSettings';

const config: ProjectConfig = { schemaVersion: 1, mainDocument: 'main.tex', bibliographyFile: null, documentLanguage: 'auto', pdfProfile: { kind: 'custom', id: 'old' }, htmlProfile: { kind: 'make4ht' }, customProfiles: [{ id: 'old', target: 'pdf', executable: 'tool.exe', args: ['', ' a ', '--x'], workingDirectory: '.', environment: { X: ' a ' }, outputPath: 'out.pdf' }], outputDirectory: null };

describe('custom profile editor', () => {
  it('preserves argument bytes and updates the active profile reference on rename', async () => {
    const onSave = vi.fn(async (_next: ProjectConfig) => {});
    render(<ProfileSettings config={config} language="en" onSave={onSave} report={vi.fn()}/>);
    fireEvent.change(screen.getByRole('combobox', { name: 'Profile' }), { target: { value: 'old' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Profile ID' }), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0];
    expect(saved.customProfiles[0].args).toEqual(['', ' a ', '--x']);
    expect(saved.customProfiles[0].environment).toEqual({ X: ' a ' });
    expect(saved.pdfProfile).toEqual({ kind: 'custom', id: 'new' });
  });
});
