import { describe, expect, it } from 'vitest';
import { matchesShortcut, shortcutFromEvent } from '../keybindings';

describe('user shortcuts', () => {
  it('normalizes modifier order and allows function keys', () => {
    expect(shortcutFromEvent({ ctrlKey: true, metaKey: false, altKey: true, shiftKey: false, key: 'b' })).toBe('Ctrl+Alt+B');
    expect(shortcutFromEvent({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: 'F12' })).toBe('F12');
  });

  it('matches case-insensitively without accidentally firing on an extra modifier', () => {
    expect(matchesShortcut(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }), 'Ctrl+S')).toBe(true);
    expect(matchesShortcut(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey: true }), 'Ctrl+S')).toBe(false);
  });
});
