import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api } from './bridge';
import { displayAppError } from './errorMessages';
import { t, type Language } from './i18n';
import { terminalDelta, type TerminalOutput } from './terminalOutput';

export function TerminalView({ workspaceId, terminalId, output, language, themeMode, onError }: {
  workspaceId: string;
  terminalId: string;
  output: TerminalOutput;
  language: Language;
  themeMode: 'light' | 'dark';
  onError: (message: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const written = useRef(0);
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const languageRef = useRef(language);
  languageRef.current = language;

  useEffect(() => {
    if (!host.current) return;
    const instance = new Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: true,
      fontFamily: getComputedStyle(host.current).fontFamily,
      fontSize: 12,
      scrollback: 5000,
      theme: {
        background: getComputedStyle(host.current).getPropertyValue('--surface').trim(),
        foreground: getComputedStyle(host.current).getPropertyValue('--text').trim(),
        cursor: getComputedStyle(host.current).getPropertyValue('--accent').trim(),
      },
    });
    const fit = new FitAddon();
    instance.loadAddon(fit);
    instance.open(host.current);
    terminal.current = instance;
    written.current = 0;
    const input = instance.onData((data) => {
      void api.writeTerminal(workspaceId, terminalId, data).catch((error) => errorRef.current(displayAppError(error, languageRef.current, 'terminalInputFailed')));
    });
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!host.current?.clientWidth || !host.current.clientHeight) return;
        fit.fit();
        void api.resizeTerminal(workspaceId, terminalId, instance.cols, instance.rows).catch((error) => errorRef.current(displayAppError(error, languageRef.current, 'terminalResizeFailed')));
      }, 80);
    });
    observer.observe(host.current);
    instance.focus();
    return () => {
      clearTimeout(resizeTimer);
      observer.disconnect();
      input.dispose();
      instance.dispose();
      terminal.current = null;
    };
  }, [workspaceId, terminalId]);

  useEffect(() => {
    const instance = terminal.current;
    if (!instance) return;
    const delta = terminalDelta(output, written.current);
    if (delta.reset) instance.reset();
    instance.write(delta.data);
    written.current = delta.next;
  }, [output]);

  useEffect(() => {
    const instance = terminal.current;
    if (!instance || !host.current) return;
    const style = getComputedStyle(host.current);
    instance.options.theme = {
      background: style.getPropertyValue('--surface').trim(),
      foreground: style.getPropertyValue('--text').trim(),
      cursor: style.getPropertyValue('--accent').trim(),
    };
  }, [themeMode]);

  return <div className="terminal-screen" ref={host} aria-label={t(language, 'terminal')} />;
}
