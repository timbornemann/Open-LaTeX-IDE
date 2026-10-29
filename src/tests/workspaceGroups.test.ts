import { describe, expect, it } from 'vitest';
import { addTab, initialGroups, moveTab, preferredPreviewTarget, pruneUnavailableSources, sourceGroupForPath, tabKey } from '../WorkspaceGroups';
import type { EditorGroup } from '../bridge';

describe('workspace editor groups', () => {
  it('selects the visible preview rather than another workspace\'s saved target', () => {
    expect(preferredPreviewTarget(initialGroups, 'source', 'html')).toBe('pdf');
    expect(preferredPreviewTarget(initialGroups, 'preview', 'html')).toBe('pdf');
    const htmlActive = initialGroups.map((group) =>
      group.id === 'preview' ? { ...group, active: 'html' } : group,
    );
    expect(preferredPreviewTarget(htmlActive, 'source', 'pdf')).toBe('html');
    expect(preferredPreviewTarget(htmlActive, 'preview', 'pdf')).toBe('html');
  });

  it('keeps independent source and preview tab selections', () => {
    const withSource = addTab(initialGroups, 'source', { kind: 'source', path: 'main.tex' });
    expect(withSource[0].active).toBe('source:main.tex');
    expect(withSource[1].active).toBe('pdf');
    const withHtml = addTab(withSource, 'source', { kind: 'html' });
    expect(withHtml[0].active).toBe('html');
    expect(withHtml[1].active).toBe('pdf');
  });

  it('moves tabs between groups without duplicating identities', () => {
    const withSource = addTab(initialGroups, 'source', { kind: 'source', path: 'main.tex' });
    const moved = moveTab(withSource, 'source', 'preview', tabKey({ kind: 'source', path: 'main.tex' }));
    expect(moved[0].tabs).toEqual([]);
    expect(moved[0].active).toBeNull();
    expect(moved[1].tabs.filter((item) => tabKey(item) === 'source:main.tex')).toHaveLength(1);
    expect(moved[1].active).toBe('source:main.tex');
  });

  it('routes inverse search to an existing source group and keeps PDF visible', () => {
    const groups = addTab(initialGroups, 'source', { kind: 'source', path: 'section.tex' });
    expect(sourceGroupForPath(groups, 'section.tex', 'preview')).toBe('source');
    const focused = addTab(groups, 'source', { kind: 'source', path: 'section.tex' });
    expect(focused[0].tabs).toHaveLength(1);
    expect(focused[1].active).toBe('pdf');
  });

  it('drops a missing restored source tab and activates its saved recovery in the same group', () => {
    const groups: EditorGroup[] = [
      {
        id: 'source',
        tabs: [
          { kind: 'source', path: 'chapter.tex' },
          { kind: 'source', path: 'main.tex' },
        ],
        active: 'source:chapter.tex',
      },
      { id: 'preview', tabs: [{ kind: 'pdf' }], active: 'pdf' },
    ];
    const restored = pruneUnavailableSources(groups, new Set(['main.tex']));
    expect(restored[0].tabs).toEqual([{ kind: 'source', path: 'main.tex' }]);
    expect(restored[0].active).toBe('source:main.tex');
    expect(restored[1].active).toBe('pdf');
    const saved = addTab(restored, 'source', {
      kind: 'source',
      path: 'chapter-recovered.tex',
    });
    expect(saved[0].active).toBe('source:chapter-recovered.tex');
    expect(saved[0].tabs.map(tabKey)).not.toContain('source:chapter.tex');
  });
});
