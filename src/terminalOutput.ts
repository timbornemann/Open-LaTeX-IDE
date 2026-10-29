export type TerminalOutput = { start: number; bytes: Uint8Array };
export const emptyTerminalOutput: TerminalOutput = { start: 0, bytes: new Uint8Array() };

export function appendTerminalOutput(old: TerminalOutput, base64: string): TerminalOutput {
  const binary = atob(base64);
  const incoming = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const drop = Math.max(0, old.bytes.length + incoming.length - 1_000_000);
  const kept = old.bytes.subarray(Math.min(drop, old.bytes.length));
  const current = incoming.subarray(Math.max(0, drop - old.bytes.length));
  const bytes = new Uint8Array(kept.length + current.length);
  bytes.set(kept);
  bytes.set(current, kept.length);
  return { start: old.start + drop, bytes };
}

export function terminalDelta(output: TerminalOutput, written: number): { reset: boolean; data: Uint8Array; next: number } {
  const reset = written < output.start || written > output.start + output.bytes.length;
  return {
    reset,
    data: output.bytes.subarray(reset ? 0 : written - output.start),
    next: output.start + output.bytes.length,
  };
}
