import { describe, expect, it } from 'vitest';
import { appendTerminalOutput, emptyTerminalOutput, terminalDelta } from '../terminalOutput';
const encode = (value: string) => btoa(value);

describe('terminal output buffer', () => {
  it('continues delivering new output after the memory cap rolls over', () => {
    const full = appendTerminalOutput(emptyTerminalOutput, encode('a'.repeat(1_000_000)));
    const next = appendTerminalOutput(full, encode('prompt> '));
    expect(next.bytes.length).toBe(1_000_000);
    expect(next.start).toBe(8);
    const delta = terminalDelta(next, 1_000_000);
    expect(delta.reset).toBe(false);
    expect(Array.from(delta.data)).toEqual(Array.from(new TextEncoder().encode('prompt> ')));
    expect(delta.next).toBe(1_000_008);
  });

  it('replays the bounded buffer after a terminal view remount', () => {
    const output = appendTerminalOutput(emptyTerminalOutput, encode('x'.repeat(1_000_001)));
    const delta = terminalDelta(output, 0);
    expect(delta.reset).toBe(true);
    expect(delta.data.length).toBe(1_000_000);
    expect(delta.next).toBe(1_000_001);
  });

  it('preserves split UTF-8 bytes for the VT parser', () => {
    const bytes = new TextEncoder().encode('ü');
    const first = appendTerminalOutput(emptyTerminalOutput, btoa(String.fromCharCode(bytes[0])));
    const second = appendTerminalOutput(first, btoa(String.fromCharCode(bytes[1])));
    expect(terminalDelta(second, 1).data).toEqual(new Uint8Array([bytes[1]]));
    expect(new TextDecoder().decode(second.bytes)).toBe('ü');
  });
});
