import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, asAppError, type ProjectOutlineResult, type ProjectOutlineSnapshot } from './bridge';
import { t, type Language } from './i18n';
import { OutlineTree } from './OutlineTree';
import { Button, Notice } from './ui';

type Props = {
  language: Language;
  workspaceId: string;
  mainPath: string | null;
  refreshKey: string;
  snapshot: (includeBuffers?: boolean) => ProjectOutlineSnapshot | null;
  onNavigate: (path: string, line: number, column: number, title: string) => void;
  onSelectMainDocument: () => void;
};

type Scan = {
  root: string;
  key: string;
  result: ProjectOutlineResult | null;
  failed: boolean;
};

const refreshDelay = 250;
const staleRetries = 2;

export function ProjectOutline({
  language, workspaceId, mainPath, refreshKey, snapshot, onNavigate, onSelectMainDocument,
}: Props) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [retry, setRetry] = useState(0);
  const snapshotRef = useRef(snapshot);
  const inFlight = useRef<Promise<void> | null>(null);

  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  const root = JSON.stringify([workspaceId, mainPath]);
  const key = JSON.stringify([root, refreshKey, retry]);
  const current = scan?.root === root ? scan : null;
  const loading = !!mainPath && current?.key !== key;
  const nodes = current?.result?.nodes ?? [];
  const hasNodes = nodes.length > 0;

  useEffect(() => {
    if (!mainPath) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      await inFlight.current;
      if (!active) return;

      const request = snapshotRef.current();
      const reportError = () => setScan((previous) => ({
        root, key, result: previous?.root === root ? previous.result : null, failed: true,
      }));
      if (!request || request.workspaceId !== workspaceId || request.mainPath !== mainPath) {
        reportError();
        return;
      }

      const isCurrent = () => active && snapshotRef.current(false)?.scope === request.scope;
      const load = async () => {
        for (let attempt = 0; isCurrent(); attempt++) {
          try {
            const result = await api.projectOutline(request);
            if (isCurrent()) setScan({ root, key, result, failed: false });
            return;
          } catch (error) {
            if (!isCurrent()) return;
            if (asAppError(error).code !== 'OUTLINE_STALE' || attempt >= staleRetries) {
              reportError();
              return;
            }
            await new Promise<void>((resolve) => window.setTimeout(resolve, refreshDelay));
          }
        }
      };

      const pending = load();
      inFlight.current = pending;
      await pending;
      if (inFlight.current === pending) inFlight.current = null;
    }, refreshDelay);
    return () => { active = false; window.clearTimeout(timer); };
  }, [workspaceId, mainPath, root, key]);

  return <section className="project-outline" aria-label={t(language, 'projectOutline')} aria-busy={loading}>
    {mainPath ? <>
      <Button type="button" kind="quiet" className="project-outline-root" title={mainPath}
        aria-label={`${t(language, 'mainDocument')}: ${mainPath}`}
        onClick={() => onNavigate(mainPath, 1, 1, mainPath)}>
        <span>{t(language, 'mainDocument')}</span>
        <strong>{mainPath}</strong>
      </Button>
      <div className="project-outline-scroll">
        {hasNodes && <OutlineTree key={root} nodes={nodes} language={language} showSource
          onNavigate={onNavigate} />}
        {loading ? <Notice>{t(language, hasNodes ? 'outlineUpdating' : 'outlineLoading')}</Notice>
          : current?.failed ? <div className="project-outline-action">
            <Notice kind="error">{t(language, 'outlineFailed')}</Notice>
            <Button type="button" onClick={() => setRetry((value) => value + 1)}>{t(language, 'retry')}</Button>
          </div>
          : !hasNodes && <Notice>{t(language, 'projectOutlineEmpty')}</Notice>}
        {current?.result?.partial && <Notice kind="warning">{t(language, 'projectOutlinePartial')}</Notice>}
      </div>
    </> : <div className="project-outline-action">
      <Notice>{t(language, 'projectOutlineNeedsMain')}</Notice>
      <Button type="button" onClick={onSelectMainDocument}>{t(language, 'mainDocumentChoose')}</Button>
    </div>}
  </section>;
}
