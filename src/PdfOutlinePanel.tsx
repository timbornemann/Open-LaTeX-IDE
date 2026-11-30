import { t, type Language } from './i18n';
import { OutlineTreeView } from './OutlineTree';
import type { PdfBookmark } from './pdfBookmarks';
import { Notice } from './ui';

export function PdfOutlinePanel({
  id, language, nodes, partial, state, selectedId, onSelect, hidden,
}: {
  id: string;
  language: Language;
  nodes: readonly PdfBookmark[];
  partial: boolean;
  state: 'loading' | 'ready' | 'error';
  selectedId?: string;
  onSelect: (bookmark: PdfBookmark) => void;
  hidden?: boolean;
}) {
  const label = t(language, 'pdfOutline');
  return <section id={id} className="pdf-outline-panel" aria-label={label} aria-busy={state === 'loading'} hidden={hidden}>
    <h3 className="pdf-outline-heading">{label}</h3>
    <div className="pdf-outline-scroll">
      <div hidden={!nodes.length}>
        <OutlineTreeView nodes={nodes} label={label} selectedId={selectedId ?? null}
          describe={({ id, title, destination }) => ({ id, title, navigable: destination !== null })}
          onActivate={onSelect}/>
      </div>
      {state === 'loading' && <Notice>{t(language, 'pdfOutlineLoading')}</Notice>}
      {state === 'error' && <Notice kind="error">{t(language, 'pdfOutlineError')}</Notice>}
      {state === 'ready' && !nodes.length && !partial && <Notice>{t(language, 'pdfOutlineEmpty')}</Notice>}
      {partial && <Notice kind="warning">{t(language, 'pdfOutlinePartial')}</Notice>}
    </div>
  </section>;
}
