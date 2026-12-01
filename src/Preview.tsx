import { displayAppError } from "./errorMessages";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ListTree } from "lucide-react";
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "./pdfTextLayer.css";
import { Button, IconButton, Select, Splitter, TextField } from "./ui";
import { api, asAppError, type Artifact, type BuildEvent, type BuildStage, type BuildTarget } from "./bridge";
import type { AutoPreviewState } from "./livePreview";
import type { PdfJump, PdfPoint } from "./outlineNavigation";
import { chooseOutlinePdfPoint } from "./outlinePdfMatch";
import type { Key, Language } from "./i18n";
import { t } from "./i18n";
import { sanitizeHtmlPage, searchHtmlPages } from "./htmlPreview";
import { PdfPageStack, pdfPageSize, type PdfScrollRequest, type PdfZoomMode } from "./PdfPageStack";
import { PdfOutlinePanel } from "./PdfOutlinePanel";
import { loadPdfBookmarks, resolvePdfBookmark, type PdfBookmark, type PdfBookmarkResult } from "./pdfBookmarks";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const previewStatus: Record<Exclude<AutoPreviewState, "stale">, Key> = {
  waiting: "previewWaiting",
  building: "previewBuilding",
  mainRequired: "previewMainRequired",
  trustRequired: "previewTrustRequired",
  packagesRequired: "previewPackagesRequired",
  failed: "previewBuildFailed",
};
const pdfBuildStage: Record<BuildStage["phase"], Key> = {
  typesetting: "previewPdfTypesetting",
  bibliography: "previewPdfBibliography",
  indexing: "previewPdfIndexing",
};

function releasePdfTask(task: pdfjs.PDFDocumentLoadingTask) {
  void Promise.resolve(task.destroy()).catch(() => {});
}

export function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function isolatedHtml(artifact: Artifact, pagePath?: string): string {
  const asset = pagePath ? artifact.assets?.[pagePath] : undefined;
  const html = new TextDecoder().decode(
    decodeBase64(asset?.dataBase64 ?? artifact.dataBase64),
  );
  return sanitizeHtmlPage(
    pagePath ?? "index.html",
    html,
    artifact.assets ?? {},
  );
}

function highlightHtml(html: string, query: string): string {
  if (!query.trim()) return html;
  const document = new DOMParser().parseFromString(html, "text/html");
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode())
    if (
      walker.currentNode.parentElement &&
      !["STYLE", "TITLE"].includes(walker.currentNode.parentElement.tagName)
    )
      nodes.push(walker.currentNode as Text);
  let remaining = 200;
  for (const node of nodes) {
    if (!remaining) break;
    const source = node.textContent ?? "";
    const lower = source.toLocaleLowerCase();
    const needle = query.toLocaleLowerCase();
    if (!needle) break;
    let cursor = 0;
    const fragment = document.createDocumentFragment();
    let found = false;
    while (remaining) {
      const index = lower.indexOf(needle, cursor);
      if (index < 0) break;
      fragment.append(document.createTextNode(source.slice(cursor, index)));
      const mark = document.createElement("mark");
      mark.textContent = source.slice(index, index + needle.length);
      fragment.append(mark);
      cursor = index + needle.length;
      found = true;
      remaining -= 1;
    }
    if (found) {
      fragment.append(document.createTextNode(source.slice(cursor)));
      node.replaceWith(fragment);
    }
  }
  return `<!doctype html>${document.documentElement.outerHTML}`;
}

export function Preview({
  target,
  artifact,
  autoPreview,
  build,
  workspaceId,
  language,
  jump,
  projectAsset = false,
  outlineOpen: controlledOutlineOpen,
  onOutlineOpenChange,
  outlineDivider: controlledOutlineDivider,
  onOutlineDividerChange,
  onError,
  beginInverse,
  onInverse,
}: {
  target: BuildTarget;
  artifact?: Artifact;
  autoPreview?: AutoPreviewState;
  build?: BuildEvent;
  workspaceId: string;
  language: Language;
  jump?: PdfJump | null;
  projectAsset?: boolean;
  outlineOpen?: boolean;
  onOutlineOpenChange?: (open: boolean) => void;
  outlineDivider?: number;
  onOutlineDividerChange?: (divider: number) => void;
  onError: (text: string) => void;
  beginInverse?: () => () => boolean;
  onInverse: (path: string, line: number, column: number, isCurrent: () => boolean) => void;
}) {
  const callbacks = useRef({ language, onError, beginInverse, onInverse });
  useLayoutEffect(() => {
    callbacks.current = { language, onError, beginInverse, onInverse };
  });
  const reportPdfError = useCallback((error: unknown) => {
    const { onError, language } = callbacks.current;
    onError(displayAppError(error, language, "operationFailed"));
  }, []);
  const [loaded, setLoaded] = useState<{
    artifactId: string;
    workspaceId: string;
    projectAsset: boolean;
    document: pdfjs.PDFDocumentProxy;
    firstSize: ReturnType<typeof pdfPageSize>;
    task: pdfjs.PDFDocumentLoadingTask;
  } | null>(null);
  const [unreadablePdf, setUnreadablePdf] = useState<{ artifactId: string; workspaceId: string } | null>(null);
  const displayed = target === "pdf" && loaded?.workspaceId === workspaceId &&
    loaded.projectAsset === projectAsset ? loaded : null;
  const blockPdfReplacement = !!(artifact?.stale && displayed && displayed.artifactId !== artifact.artifactId);
  const currentPdf = useRef(0);
  useLayoutEffect(() => () => { currentPdf.current += 1; }, [artifact?.artifactId, target, workspaceId, projectAsset, blockPdfReplacement]);
  const pdf = displayed?.document ?? null;
  const pages = pdf?.numPages ?? 0;
  const outlineId = useId();
  const progressStatusId = useId();
  const [localOutlineOpen, setLocalOutlineOpen] = useState(false);
  const outlineOpen = controlledOutlineOpen ?? localOutlineOpen;
  const [localOutlineDivider, setLocalOutlineDivider] = useState(68);
  const outlineDivider = controlledOutlineDivider ?? localOutlineDivider;
  const [bookmarkResult, setBookmarkResult] = useState<{ document: pdfjs.PDFDocumentProxy; result: PdfBookmarkResult | null } | null>(null);
  const [selectedBookmark, setSelectedBookmark] = useState<{ document: pdfjs.PDFDocumentProxy; id: string } | null>(null);
  const displayedBookmarks = bookmarkResult?.document === pdf ? bookmarkResult : null;
  const navigationIntent = useRef(0);
  const [navigation, setNavigation] = useState<PdfScrollRequest | null>(null);
  const [resolvedJump, setResolvedJump] = useState<{ jump: PdfJump; point: PdfPoint } | null>(null);
  const [page, setPage] = useState(1);
  const [pageDraft, setPageDraft] = useState("1");
  const [zoom, setZoom] = useState(1);
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>("fitWidth");
  const [renderScale, setRenderScale] = useState(1);
  const visiblePage = useCallback((number: number, scale: number) => {
    setPage(number);
    setRenderScale(scale);
  }, []);
  const inverseRequest = useRef(0);
  const lastCompletedPdfSearch = useRef("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<number[]>([]);
  const [searchProgress, setSearchProgress] = useState<{
    scanned: number;
    total: number;
  } | null>(null);
  const [htmlPage, setHtmlPage] = useState<string | undefined>(undefined);
  const [htmlMatchIndex, setHtmlMatchIndex] = useState(0);
  const htmlPages = useMemo(
    () =>
      Object.keys(artifact?.assets ?? {}).filter(
        (path) => path.endsWith(".html") || path.endsWith(".htm"),
      ),
    [artifact?.artifactId],
  );
  const htmlMatches = useMemo(() => {
    if (target !== "html" || !artifact || !query.trim()) return [];
    const pages: Record<string, string> = {
      "index.html": new TextDecoder().decode(decodeBase64(artifact.dataBase64)),
    };
    for (const path of htmlPages)
      pages[path] = new TextDecoder().decode(
        decodeBase64(artifact.assets![path].dataBase64),
      );
    return searchHtmlPages(pages, query);
  }, [target, artifact?.artifactId, query, htmlPages]);
  const htmlSrcDoc = useMemo(
    () =>
      target === "html" && artifact
        ? highlightHtml(isolatedHtml(artifact, htmlPage), query)
        : "",
    [target, artifact?.artifactId, htmlPage, query],
  );
  const currentJump = displayed && !projectAsset && artifact?.artifactId === displayed.artifactId &&
    (!jump?.artifactId || jump.artifactId === artifact?.artifactId) &&
    (!jump?.workspaceId || jump.workspaceId === workspaceId) ? jump : null;
  const selectedJump = currentJump && resolvedJump?.jump === currentJump && (!currentJump.isCurrent || currentJump.isCurrent()) ? resolvedJump.point : null;

  useLayoutEffect(() => () => { inverseRequest.current += 1; }, [target, workspaceId, artifact?.artifactId, jump]);
  useLayoutEffect(() => () => { navigationIntent.current += 1; }, [pdf, target, workspaceId, projectAsset]);

  useEffect(() => () => { if (loaded) releasePdfTask(loaded.task); }, [loaded]);
  useEffect(() => {
    if (target !== "pdf" || !artifact || blockPdfReplacement) return;
    const request = currentPdf.current;
    const active = () => request === currentPdf.current;
    let accepted = false;
    let task: pdfjs.PDFDocumentLoadingTask | undefined;
    void (async () => {
      // Load only document content. The full PDF.js viewer and PDF actions are never loaded.
      task = pdfjs.getDocument({
        data: decodeBase64(artifact.dataBase64),
        enableXfa: false,
        stopAtErrors: true,
      });
      const document = await task.promise;
      if (!active()) return;
      const firstSize = pdfPageSize(await document.getPage(1));
      if (!active()) return;
      setLoaded({ artifactId: artifact.artifactId, workspaceId, projectAsset, document, firstSize, task });
      accepted = true;
    })().catch((error) => {
      if (active()) {
        setUnreadablePdf({ artifactId: artifact.artifactId, workspaceId });
        reportPdfError(error);
      }
    });
    return () => {
      if (task && !accepted) releasePdfTask(task);
    };
  }, [artifact?.artifactId, target, workspaceId, projectAsset, blockPdfReplacement, reportPdfError]);

  useEffect(() => {
    if (!outlineOpen || !pdf || displayedBookmarks) return;
    let active = true;
    void loadPdfBookmarks(pdf).then((result) => {
      if (active) setBookmarkResult({ document: pdf, result });
    }).catch(() => {
      if (active) setBookmarkResult({ document: pdf, result: null });
    });
    return () => { active = false; };
  }, [outlineOpen, pdf, displayedBookmarks]);

  useEffect(() => {
    if (!currentJump || !pdf) return;
    let active = true;
    const intent = ++navigationIntent.current;
    const current = () => active && intent === navigationIntent.current && (currentJump.isCurrent?.() ?? true);
    void chooseOutlinePdfPoint(pdf, currentJump.candidates ?? [currentJump], currentJump.title ?? "", current)
      .then((point) => {
        if (!point || !current() || point.page < 1 || point.page > pdf.numPages) return;
        setResolvedJump({ jump: currentJump, point });
        setNavigation({ document: pdf, page: point.page, point, isCurrent: current });
      });
    return () => { active = false; };
  }, [currentJump, pdf]);

  useEffect(() => {
    if (!query || !pdf) {
      if (!query || target !== "pdf") lastCompletedPdfSearch.current = "";
      setMatches([]);
      setSearchProgress(null);
      return;
    }
    let canceled = false;
    const intent = navigationIntent.current;
    setMatches([]);
    setSearchProgress({ scanned: 0, total: pdf.numPages });
    void (async () => {
      const found: number[] = [];
      for (let number = 1; number <= pdf.numPages; number++) {
        if (canceled) return;
        const text = await (await pdf.getPage(number)).getTextContent();
        if (
          text.items
            .map((item) => ("str" in item ? item.str : ""))
            .join(" ")
            .toLocaleLowerCase()
            .includes(query.toLocaleLowerCase())
        )
          found.push(number);
        if (canceled) return;
        if (number % 16 === 0 || number === pdf.numPages)
          setSearchProgress({ scanned: number, total: pdf.numPages });
      }
      setMatches(found);
      setSearchProgress(null);
      if (found.length && lastCompletedPdfSearch.current !== query && intent === navigationIntent.current)
        setNavigation({ document: pdf, page: found[0] });
      lastCompletedPdfSearch.current = query;
    })().catch((error) => {
      if (!canceled) {
        setSearchProgress(null);
        reportPdfError(error);
      }
    });
    return () => {
      canceled = true;
    };
  }, [query, pdf, target, reportPdfError]);

  useEffect(() => setPageDraft(String(page)), [page]);
  function scrollToPage(number: number) {
    if (!pdf) return;
    navigationIntent.current += 1;
    setNavigation({ document: pdf, page: number });
  }
  async function selectBookmark(bookmark: PdfBookmark) {
    if (!pdf || !bookmark.destination) return;
    const intent = ++navigationIntent.current;
    const isCurrent = () => intent === navigationIntent.current;
    const location = await resolvePdfBookmark(pdf, bookmark.destination);
    if (!isCurrent()) return;
    if (!location) {
      const { language, onError } = callbacks.current;
      onError(t(language, "pdfOutlineDestinationUnavailable"));
      return;
    }
    setSelectedBookmark({ document: pdf, id: bookmark.id });
    setNavigation({ document: pdf, ...location, isCurrent });
  }
  function goToPage() {
    const requested = Number(pageDraft);
    if (!Number.isInteger(requested) || requested < 1 || requested > pages) {
      setPageDraft(String(page));
      return;
    }
    scrollToPage(requested);
  }

  const inverseArtifactId = !projectAsset && artifact?.artifactId === displayed?.artifactId ? displayed?.artifactId : undefined;
  const inverse = useCallback(async (number: number, x: number, y: number) => {
    if (!inverseArtifactId) return;
    const request = ++inverseRequest.current;
    const isCurrent = () => request === inverseRequest.current;
    const currentGesture = callbacks.current.beginInverse?.();
    const isLatest = () => isCurrent() && (currentGesture?.() ?? true);
    try {
      const point = await api.synctexInverse(
        workspaceId,
        number,
        x,
        y,
        inverseArtifactId,
      );
      if (point && isLatest())
        callbacks.current.onInverse(point.path, point.line, point.column, isCurrent);
    } catch (error) {
      if (!isLatest() || asAppError(error).code === "ARTIFACT_STALE") return;
      const { onError, language } = callbacks.current;
      onError(displayAppError(error, language, "syncUnavailable"));
    }
  }, [workspaceId, inverseArtifactId]);
  function nextMatch() {
    const next = matches.find((number) => number > page) ?? matches[0];
    if (next) scrollToPage(next);
  }

  const loadingPdf = !blockPdfReplacement && target === "pdf" && !!artifact && artifact.artifactId !== displayed?.artifactId;
  const failedPdf = loadingPdf && unreadablePdf?.workspaceId === workspaceId && unreadablePdf.artifactId === artifact.artifactId;
  const stalePdf = loadingPdf && !!displayed;
  const generatedPdf = target === "pdf" && !projectAsset;
  const pdfBuild = generatedPdf && build?.target === "pdf" && build.workspaceId === workspaceId ? build : undefined;
  const running = pdfBuild?.state === "running";
  const queued = pdfBuild?.state === "queued";
  const stage = running ? pdfBuild.stage : undefined;
  const phase = stage && pdfBuildStage[stage.phase];
  const pass = phase && stage?.pass !== undefined
    ? ` · ${t(language, "previewPdfBuildPass").replace("{pass}", String(stage.pass))}` : "";
  const progressText = running ? t(language, phase || "previewBuilding") + pass
    : generatedPdf && !queued && loadingPdf && !failedPdf ? t(language, "previewLoadingPdf") : undefined;
  const activity: Key | undefined = queued ? "previewPdfQueued"
    : failedPdf ? "previewPdfLoadFailed"
    : autoPreview && autoPreview !== "stale" ? previewStatus[autoPreview]
    : pdfBuild?.state === "failed" ? "previewBuildFailed"
    : pdfBuild?.state === "canceled" ? "buildCanceled"
    : loadingPdf ? "previewLoadingPdf" : undefined;
  const stale = artifact && (artifact.stale || stalePdf || autoPreview === "stale");
  const status = [progressText ?? (activity && t(language, activity)), stale && t(language, "statusStale")]
    .filter(Boolean).join(" · ");
  const progress = progressText && <div className="preview-build-progress" role="progressbar"
    aria-label={t(language, "previewPdfProgress")} aria-describedby={progressStatusId} />;

  if (!artifact) return (
    <div className="empty-preview">
      <div className="empty-preview-activity">
        <div id={progressStatusId} role={status ? "status" : undefined}>{status || t(language, "previewEmpty")}</div>
        {progress}
      </div>
    </div>
  );
  const statusLine = status || (!projectAsset ? t(language, "previewCurrent") : undefined);
  const outlineState = displayedBookmarks?.result ? "ready"
    : displayedBookmarks || (!pdf && failedPdf) ? "error" : "loading";
  return (
    <div className="preview">
      <div className="preview-toolbar">
        {target === "pdf" && (
          <>
            <IconButton
              icon={<ListTree size={16} />}
              label={t(language, outlineOpen ? "hidePdfOutline" : "showPdfOutline")}
              aria-expanded={outlineOpen}
              aria-controls={outlineId}
              onClick={() => (onOutlineOpenChange ?? setLocalOutlineOpen)(!outlineOpen)}
            />
            <IconButton
              icon="−"
              label={t(language, "zoomOut")}
              onClick={() => {
                setZoomMode("custom");
                setZoom(Math.max(0.3, renderScale - 0.1));
              }}
            />
            <span>{Math.round(renderScale * 100)}%</span>
            <IconButton
              icon="+"
              label={t(language, "zoomIn")}
              onClick={() => {
                setZoomMode("custom");
                setZoom(Math.min(3, renderScale + 0.1));
              }}
            />
            <IconButton
              icon="↔"
              label={t(language, "fitWidth")}
              aria-pressed={zoomMode === "fitWidth"}
              onClick={() => setZoomMode("fitWidth")}
            />
            <IconButton
              icon="▣"
              label={t(language, "fitPage")}
              aria-pressed={zoomMode === "fitPage"}
              onClick={() => setZoomMode("fitPage")}
            />
            <IconButton
              icon="‹"
              label={t(language, "previousPage")}
              disabled={page <= 1}
              onClick={() => scrollToPage(page - 1)}
            />
            <span>
              {t(language, "page")} {page} / {pages}
            </span>
            <TextField
              label={t(language, "goToPage")}
              type="number"
              min={1}
              max={pages}
              value={pageDraft}
              onChange={(event) => setPageDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") goToPage();
              }}
            />
            <IconButton
              icon="↵"
              label={t(language, "goToPage")}
              onClick={goToPage}
            />
            <IconButton
              icon="›"
              label={t(language, "nextPage")}
              disabled={page >= pages}
              onClick={() => scrollToPage(page + 1)}
            />
            <TextField
              label={t(language, "find")}
              placeholder={t(language, "find")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") nextMatch();
              }}
            />
            {query && (
              <IconButton
                icon="⌕"
                label={t(language, "pdfNextMatch")}
                onClick={nextMatch}
              />
            )}
            {searchProgress && (
              <span role="status">
                {t(language, "searchingPages")} {searchProgress.scanned}/
                {searchProgress.total}
                <IconButton
                  icon="×"
                  label={t(language, "cancelSearch")}
                  onClick={() => setQuery("")}
                />
              </span>
            )}
          </>
        )}
        {target === "html" && (
          <>
            <Select
              label={t(language, "page")}
              value={htmlPage ?? ""}
              options={[
                { value: "", label: t(language, "html") },
                ...htmlPages.map((path) => ({ value: path, label: path })),
              ]}
              onChange={(value) => setHtmlPage(value || undefined)}
            />
            <TextField
              label={t(language, "find")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setHtmlMatchIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && htmlMatches.length) {
                  const next = (htmlMatchIndex + 1) % htmlMatches.length;
                  setHtmlMatchIndex(next);
                  setHtmlPage(
                    htmlMatches[next].path === "index.html"
                      ? undefined
                      : htmlMatches[next].path,
                  );
                }
              }}
            />
            <span>{htmlMatches.length}</span>
          </>
        )}
        <div className="spacer" />
        {!projectAsset && (
          <>
            <Button
              kind="quiet"
              title={
                target === "html"
                  ? t(language, "exportHtmlBundleHelp")
                  : t(language, "exportPdf")
              }
              onClick={() =>
                void api
                  .exportArtifact(workspaceId, target)
                  .catch((error) =>
                    onError(
                      displayAppError(error, language, "operationFailed"),
                    ),
                  )
              }
            >
              {t(language, target === "html" ? "exportHtmlBundle" : "exportPdf")}
            </Button>
            {target === "pdf" && (
              <Button
                kind="quiet"
                onClick={() =>
                  void api
                    .printArtifact(workspaceId)
                    .catch((error) =>
                      onError(
                        displayAppError(error, language, "operationFailed"),
                      ),
                    )
                }
              >
                {t(language, "printPdf")}
              </Button>
            )}
            <Button
              kind="quiet"
              onClick={() =>
                void api
                  .openArtifactExternal(workspaceId, target)
                  .catch((error) =>
                    onError(
                      displayAppError(error, language, "operationFailed"),
                    ),
                  )
              }
            >
              {t(language, "openExternal")}
            </Button>
          </>
        )}
      </div>
      {target === "html" && htmlMatches.length > 0 && (
        <div className="html-search-results" aria-label={t(language, "find")}>
          {htmlMatches.slice(0, 20).map((match, index) => (
            <Button
              key={`${match.path}:${match.index}`}
              kind={htmlMatchIndex === index ? "primary" : "quiet"}
              onClick={() => {
                setHtmlMatchIndex(index);
                setHtmlPage(
                  match.path === "index.html" ? undefined : match.path,
                );
              }}
            >
              {match.path}: {match.excerpt}
            </Button>
          ))}
        </div>
      )}
      {statusLine && <div id={progressStatusId} className="preview-status" role="status" title={statusLine}>{statusLine}</div>}
      {progress}
      {target === "pdf" ? (
        <div
          className="pdf-preview-body"
          key={workspaceId + (projectAsset ? ":asset" : ":generated")}
          style={outlineOpen ? { gridTemplateColumns: `minmax(0, ${outlineDivider}%) auto minmax(0, 1fr)` } : undefined}
        >
          <PdfPageStack
            document={pdf}
            artifactId={displayed?.artifactId}
            firstSize={displayed?.firstSize}
            zoomMode={zoomMode}
            zoom={zoom}
            navigation={navigation}
            point={selectedJump}
            query={query}
            label={t(language, "pdf")}
            markerLabel={t(language, "sourceJump")}
            onVisiblePage={visiblePage}
            onError={reportPdfError}
            onInverse={inverseArtifactId ? inverse : undefined}
          />
          {outlineOpen && (
            <Splitter
              orientation="vertical"
              label={t(language, "resizePdfOutline")}
              value={outlineDivider}
              min={55}
              max={80}
              onChange={onOutlineDividerChange ?? setLocalOutlineDivider}
            />
          )}
          <PdfOutlinePanel
            id={outlineId}
            language={language}
            hidden={!outlineOpen}
            nodes={displayedBookmarks?.result?.nodes ?? []}
            partial={displayedBookmarks?.result?.partial ?? false}
            state={outlineState}
            selectedId={selectedBookmark?.document === pdf ? selectedBookmark.id : undefined}
            onSelect={(bookmark) => void selectBookmark(bookmark)}
          />
        </div>
      ) : (
        <iframe
          title={t(language, "html")}
          className="html-frame"
          sandbox=""
          srcDoc={htmlSrcDoc}
        />
      )}
    </div>
  );
}
