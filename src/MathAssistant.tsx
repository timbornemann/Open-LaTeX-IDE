import { useEffect, useMemo, useRef, useState } from 'react';
import katex from 'katex';
import { t, type Language } from './i18n';
import { Button, Dialog, Notice, TextAreaField, TextField } from './ui';
import { searchMathSymbols } from './math-symbols';

export type MathAssistantProps = {
  language: Language;
  selectedText: string;
  onInsert: (latex: string) => void;
  onClose: () => void;
};

function selectedFormula(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$')) return trimmed.slice(2, -2).trim();
  if ((trimmed.startsWith('\\[') && trimmed.endsWith('\\]')) || (trimmed.startsWith('\\(') && trimmed.endsWith('\\)'))) return trimmed.slice(2, -2).trim();
  if (trimmed.startsWith('$') && trimmed.endsWith('$') && trimmed.length > 1) return trimmed.slice(1, -1).trim();
  return trimmed;
}

export function MathAssistant({ language, selectedText, onInsert, onClose }: MathAssistantProps) {
  const [formula, setFormula] = useState(() => selectedFormula(selectedText));
  const [query, setQuery] = useState('');
  const [parseError, setParseError] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const symbols = useMemo(() => searchMathSymbols(query), [query]);
  const invalid = formula.length > 4096;

  useEffect(() => {
    const target = preview.current;
    if (!target) return;
    target.replaceChildren();
    if (!formula.trim() || invalid) { setParseError(false); return; }
    if (/\\(?:includegraphics|href|url|htmlClass|htmlId|htmlStyle|htmlData)\b/.test(formula)) { setParseError(true); return; }
    try {
      katex.render(formula, target, {
        displayMode: true,
        output: 'htmlAndMathml',
        throwOnError: true,
        trust: false,
        strict: 'error',
        maxExpand: 100,
        maxSize: 20,
      });
      setParseError(false);
    } catch { target.replaceChildren(); setParseError(true); }
  }, [formula, invalid]);

  const insertSymbol = (latex: string) => {
    const input = editor.current?.querySelector('textarea');
    const start = input?.selectionStart ?? formula.length;
    const end = input?.selectionEnd ?? formula.length;
    const insertion = /\\[A-Za-z]+$/.test(latex) && /^[A-Za-z]/.test(formula.slice(end)) ? `${latex} ` : latex;
    const next = formula.slice(0, start) + insertion + formula.slice(end);
    if (next.length > 4096) return;
    setFormula(next);
    requestAnimationFrame(() => { input?.focus(); input?.setSelectionRange(start + insertion.length, start + insertion.length); });
  };

  return <Dialog title={t(language, 'formula')} onClose={onClose} actions={<>
    <Button type="button" onClick={onClose}>{t(language, 'cancel')}</Button>
    <Button type="button" kind="primary" disabled={!formula.trim() || invalid} onClick={() => onInsert(formula.trim())}>{t(language, 'mathInsert')}</Button>
  </>}>
    <div className="math-assistant">
      <div ref={editor}><TextAreaField label={t(language, 'mathFormulaInput')} value={formula} maxLength={4096} rows={3} spellCheck={false} onChange={(event) => setFormula(event.target.value)}/></div>
      <section aria-label={t(language, 'mathPreview')}>
        <h3>{t(language, 'mathPreview')}</h3>
        <div ref={preview} className="math-assistant-preview" aria-live="polite"/>
        {parseError && <Notice>{t(language, 'mathInvalid')}</Notice>}
        {invalid && <Notice kind="error">{t(language, 'mathInvalid')}</Notice>}
      </section>
      <TextField label={t(language, 'mathSearch')} value={query} onChange={(event) => setQuery(event.target.value)}/>
      <div className="math-assistant-symbols" role="group" aria-label={t(language, 'symbols')}>
        {symbols.length ? symbols.map((symbol) => <Button key={symbol.id} type="button" title={symbol.latex} aria-label={`${symbol.id}: ${symbol.latex}`} onClick={() => insertSymbol(symbol.latex)}>{symbol.glyph}</Button>) : <Notice>{t(language, 'mathEmpty')}</Notice>}
      </div>
    </div>
  </Dialog>;
}
