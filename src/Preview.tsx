import { displayAppError } from "./errorMessages";
import { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "./pdfTextLayer.css";
import { Button, IconButton, Notice, Select, TextField } from "./ui";
import { api, type Artifact, type BuildTarget } from "./bridge";
import type { PdfJump, PdfPoint } from "./outlineNavigation";
import { chooseOutlinePdfPoint } from "./outlinePdfMatch";
import type { Language } from "./i18n";
import { t } from "./i18n";
import { sanitizeHtmlPage, searchHtmlPages } from "./htmlPreview";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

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
  workspaceId,
  language,
  jump,
  projectAsset = false,
  onError,
  onInverse,
}: {
  target: BuildTarget;
  artifact?: Artifact;
  workspaceId: string;
  language: Language;
  jump?: PdfJump | null;
  projectAsset?: boolean;
  onError: (text: string) => void;
  onInverse: (path: string, line: number, column: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayerHost = useRef<HTMLDivElement>(null);
  const scrollHost = useRef<HTMLDivElement>(null);
  const pdf = useRef<pdfjs.PDFDocumentProxy | null>(null);
  const activeTask = useRef<pdfjs.PDFDocumentLoadingTask | null>(null);
  const [documentVersion, setDocumentVersion] = useState(0);
  const [loadedArtifactId, setLoadedArtifactId] = useState<string | null>(null);
  const [resolvedJump, setResolvedJump] = useState<{ jump: PdfJump; point: PdfPoint } | null>(null);
  const [page, setPage] = useState(1);
  const [pageDraft, setPageDraft] = useState("1");
  const [pages, setPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [zoomMode, setZoomMode] = useState<"custom" | "fitWidth" | "fitPage">(
    "fitWidth",
  );
  const [renderScale, setRenderScale] = useState(1);
  const renderScaleRef = useRef(1);
  const [viewSize, setViewSize] = useState({ width: 0, height: 0 });
  const [marker, setMarker] = useState<{ x: number; y: number } | null>(null);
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
  const currentJump = target === "pdf" && artifact?.artifactId === loadedArtifactId &&
    (!jump?.artifactId || jump.artifactId === artifact?.artifactId) &&
    (!jump?.workspaceId || jump.workspaceId === workspaceId) ? jump : null;
  const selectedJump = currentJump && resolvedJump?.jump === currentJump && (!currentJump.isCurrent || currentJump.isCurrent()) ? resolvedJump.point : null;

  useEffect(() => {
    if (target !== "pdf" || !artifact || !scrollHost.current) return;
    const host = scrollHost.current;
    const observer = new ResizeObserver(() =>
      setViewSize({ width: host.clientWidth, height: host.clientHeight }),
    );
    observer.observe(host);
    setViewSize({ width: host.clientWidth, height: host.clientHeight });
    return () => observer.disconnect();
  }, [target, artifact?.artifactId]);

  useEffect(
    () => () => {
      void activeTask.current?.destroy();
    },
    [],
  );
  useEffect(() => {
    if (target !== "pdf" || !artifact) return;
    let canceled = false;
    // We render only content and text; the full PDF.js viewer script and PDF actions are never loaded.
    const task = pdfjs.getDocument({
      data: decodeBase64(artifact.dataBase64),
      enableXfa: false,
      stopAtErrors: true,
    });
    void task.promise
      .then((document) => {
        if (canceled) return;
        const previous = activeTask.current;
        pdf.current = document;
        activeTask.current = task;
        setLoadedArtifactId(artifact.artifactId);
        setPages(document.numPages);
        setPage(1);
        setPageDraft("1");
        setDocumentVersion((version) => version + 1);
        if (previous && previous !== task) void previous.destroy();
      })
      .catch((error) =>
        onError(displayAppError(error, language, "operationFailed")),
      );
    return () => {
      canceled = true;
      if (activeTask.current !== task) void task.destroy();
    };
  }, [artifact?.artifactId, target, onError]);

  useEffect(() => {
    const document = pdf.current;
    if (!currentJump || !document) return;
    let active = true;
    const current = () => active && (!currentJump.isCurrent || currentJump.isCurrent());
    void chooseOutlinePdfPoint(document, currentJump.candidates ?? [currentJump], currentJump.title ?? "", current)
      .then((point) => { if (point && current()) setResolvedJump({ jump: currentJump, point }); });
    return () => { active = false; };
  }, [currentJump, documentVersion]);

  useEffect(() => {
    const pdfDocument = pdf.current;
    if (
      target !== "pdf" ||
      !pdfDocument ||
      !canvas.current ||
      !textLayerHost.current
    )
      return;
    let canceled = false;
    let render: pdfjs.RenderTask | null = null;
    let textLayer: pdfjs.TextLayer | null = null;
    void pdfDocument
      .getPage(page)
      .then(async (pdfPage) => {
        if (canceled) return;
        const natural = pdfPage.getViewport({ scale: 1 });
        const scale =
          zoomMode === "fitWidth"
            ? Math.max(0.3, Math.min(3, (viewSize.width - 40) / natural.width))
            : zoomMode === "fitPage"
              ? Math.max(
                  0.3,
                  Math.min(
                    3,
                    (viewSize.height - 40) / natural.height,
                    (viewSize.width - 40) / natural.width,
                  ),
                )
              : zoom;
        const viewport = pdfPage.getViewport({ scale });
        const display = canvas.current;
        const textHost = textLayerHost.current;
        if (!display || !textHost) return;
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const backing = document.createElement("canvas");
        backing.width = Math.ceil(viewport.width * ratio);
        backing.height = Math.ceil(viewport.height * ratio);
        render = pdfPage.render({
          canvasContext: backing.getContext("2d")!,
          viewport: pdfPage.getViewport({ scale: scale * ratio }),
          canvas: backing,
        });
        await render.promise;
        if (canceled) return;
        display.width = backing.width;
        display.height = backing.height;
        display.style.width = `${viewport.width}px`;
        display.style.height = `${viewport.height}px`;
        display.getContext("2d")!.drawImage(backing, 0, 0);
        textHost.replaceChildren();
        // PDF.js uses this CSS scale for text geometry; it must match the
        // displayed canvas viewport, independently of the device pixel ratio.
        textHost.style.setProperty("--total-scale-factor", String(scale));
        textHost.style.width = `${viewport.width}px`;
        textHost.style.height = `${viewport.height}px`;
        textLayer = new pdfjs.TextLayer({
          textContentSource: await pdfPage.getTextContent(),
          container: textHost,
          viewport,
        });
        await textLayer.render();
        renderScaleRef.current = scale;
        setRenderScale(scale);
        if (selectedJump?.page === page && (!currentJump?.isCurrent || currentJump.isCurrent())) {
          const point = { x: selectedJump.x * scale, y: selectedJump.y * scale };
          setMarker(point);
          scrollHost.current?.scrollTo({
            top: Math.max(0, point.y - 80),
            left: Math.max(0, point.x - 80),
            behavior: "instant",
          });
        } else setMarker(null);
        if (query) highlightText(textHost, query);
      })
      .catch((error) => {
        if (!canceled && !(error instanceof pdfjs.RenderingCancelledException))
          onError(displayAppError(error, language, "operationFailed"));
      });
    return () => {
      canceled = true;
      render?.cancel();
      textLayer?.cancel();
    };
  }, [
    documentVersion,
    page,
    zoom,
    zoomMode,
    viewSize.width,
    viewSize.height,
    target,
    query,
    currentJump,
    selectedJump,
    onError,
  ]);

  useEffect(() => {
    const document = pdf.current;
    if (!query || target !== "pdf" || !document) {
      setMatches([]);
      setSearchProgress(null);
      return;
    }
    let canceled = false;
    setSearchProgress({ scanned: 0, total: document.numPages });
    void (async () => {
      const found: number[] = [];
      for (let number = 1; number <= document.numPages; number++) {
        if (canceled) return;
        const text = await (await document.getPage(number)).getTextContent();
        if (
          text.items
            .map((item) => ("str" in item ? item.str : ""))
            .join(" ")
            .toLocaleLowerCase()
            .includes(query.toLocaleLowerCase())
        )
          found.push(number);
        if (canceled) return;
        if (number % 16 === 0 || number === document.numPages)
          setSearchProgress({ scanned: number, total: document.numPages });
      }
      setMatches(found);
      setSearchProgress(null);
      if (found.length) setPage(found[0]);
    })().catch((error) => {
      if (!canceled) {
        setSearchProgress(null);
        onError(displayAppError(error, language, "operationFailed"));
      }
    });
    return () => {
      canceled = true;
    };
  }, [query, documentVersion, target, onError]);

  useEffect(() => setPageDraft(String(page)), [page]);
  function goToPage() {
    const requested = Number(pageDraft);
    if (!Number.isInteger(requested) || requested < 1 || requested > pages) {
      setPageDraft(String(page));
      return;
    }
    setPage(requested);
  }

  useEffect(() => {
    if (selectedJump && pdf.current && selectedJump.page >= 1 && selectedJump.page <= pdf.current.numPages)
      setPage(selectedJump.page);
  }, [selectedJump, documentVersion]);
  async function inverse(event: React.MouseEvent<HTMLDivElement>) {
    if (projectAsset) return;
    const rect = event.currentTarget.getBoundingClientRect();
    try {
      const point = await api.synctexInverse(
        workspaceId,
        page,
        (event.clientX - rect.left) / renderScaleRef.current,
        (event.clientY - rect.top) / renderScaleRef.current,
      );
      if (point) onInverse(point.path, point.line, point.column);
    } catch (error) {
      onError(displayAppError(error, language, "syncUnavailable"));
    }
  }
  function nextMatch() {
    const next = matches.find((number) => number > page) ?? matches[0];
    if (next) setPage(next);
  }

  if (!artifact)
    return <div className="empty-preview">{t(language, "previewEmpty")}</div>;
  return (
    <div className="preview">
      <div className="preview-toolbar">
        {target === "pdf" && (
          <>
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
              onClick={() => setPage(page - 1)}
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
              onClick={() => setPage(page + 1)}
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
                label={t(language, "nextPage")}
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
      {artifact.stale && (
        <Notice kind="warning">{t(language, "statusStale")}</Notice>
      )}
      {target === "pdf" ? (
        <div className="pdf-scroll" ref={scrollHost}>
          <div
            className="pdf-page"
            onDoubleClick={(event) => void inverse(event)}
          >
            <canvas ref={canvas} />
            <div className="textLayer" ref={textLayerHost} />
            {marker && (
              <span
                className="synctex-marker"
                style={{ left: marker.x, top: marker.y }}
                aria-label={t(language, "sourceJump")}
              />
            )}
          </div>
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

function highlightText(host: HTMLElement, query: string) {
  for (const span of host.querySelectorAll("span"))
    if (
      span.textContent?.toLocaleLowerCase().includes(query.toLocaleLowerCase())
    )
      span.classList.add("preview-search-hit");
}
