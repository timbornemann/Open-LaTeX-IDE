import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import type { PdfPoint } from "./outlineNavigation";

type Size = { width: number; height: number };
type PageLayout = Size & { scale: number; measured: boolean };
export type PdfZoomMode = "custom" | "fitWidth" | "fitPage";
export type PdfScrollRequest = {
  document: pdfjs.PDFDocumentProxy;
  page: number;
  point?: PdfPoint;
  position?: { x?: number; y: number };
  isCurrent?: () => boolean;
};

const PAGE_PADDING = 16;
const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_CANVAS_SIDE = 8192;

export function pdfPageSize(page: pdfjs.PDFPageProxy): Size {
  const { width, height } = page.getViewport({ scale: 1 });
  return { width, height };
}

function pageScale(size: Size, viewport: Size, mode: PdfZoomMode, zoom: number) {
  if (mode === "custom") return zoom;
  const width = viewport.width ? (viewport.width - PAGE_PADDING * 2) / size.width : 1;
  const height = viewport.height ? (viewport.height - PAGE_PADDING * 2) / size.height : 1;
  return Math.max(0.3, Math.min(3, width, mode === "fitPage" ? height : 3));
}

function pageNode(host: HTMLDivElement, page: number) {
  return host.children[page - 1] as HTMLDivElement | undefined;
}

function hasLayout(host: HTMLDivElement) {
  return host.clientHeight > 0 && (pageNode(host, 1)?.offsetHeight ?? 0) > 0;
}

function pageAtOffset(host: HTMLDivElement, offset: number) {
  let first = 1;
  let last = host.children.length;
  while (first < last) {
    const middle = Math.ceil((first + last) / 2);
    if (pageNode(host, middle)!.offsetTop <= offset) first = middle;
    else last = middle - 1;
  }
  return first;
}

function highlightPdfText(host: HTMLDivElement, query: string) {
  const needle = query.toLocaleLowerCase();
  for (const span of host.querySelectorAll("span")) {
    span.classList.toggle(
      "preview-search-hit",
      !!needle && span.textContent!.toLocaleLowerCase().includes(needle),
    );
  }
}

function PdfPaint({
  document, number, layout, query, onMeasure, onPainted, onError,
}: {
  document: pdfjs.PDFDocumentProxy;
  number: number;
  layout: PageLayout;
  query: string;
  onMeasure: (number: number, page: pdfjs.PDFPageProxy) => void;
  onPainted: () => void;
  onError: (error: unknown) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const textHost = useRef<HTMLDivElement>(null);
  const queryRef = useRef(query);
  const [loaded, setLoaded] = useState<{ document: pdfjs.PDFDocumentProxy; page: pdfjs.PDFPageProxy }>();
  const page = loaded?.document === document ? loaded.page : null;
  const { width, height, scale } = layout;

  useEffect(() => {
    let active = true;
    void document.getPage(number).then((result) => {
      if (!active) return;
      onMeasure(number, result);
      setLoaded({ document, page: result });
    }).catch((error) => { if (active) onError(error); });
    return () => { active = false; };
  }, [document, number, onMeasure, onError]);

  useEffect(() => {
    const display = canvas.current;
    if (!page || !display) return;
    const context = display.getContext("2d");
    if (!context) return;
    const ratio = Math.min(
      window.devicePixelRatio || 1,
      2,
      Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
      MAX_CANVAS_SIDE / Math.max(width, height),
    );
    const viewport = page.getViewport({ scale: scale * ratio });
    display.width = Math.ceil(viewport.width);
    display.height = Math.ceil(viewport.height);
    let active = true;
    const task = page.render({ canvas: display, canvasContext: context, viewport });
    void task.promise
      .then(() => { if (active) onPainted(); })
      .catch((error) => {
        if (active && !(error instanceof pdfjs.RenderingCancelledException)) onError(error);
      });
    return () => {
      active = false;
      task.cancel();
    };
  }, [document, page, width, height, scale, onPainted, onError]);

  useEffect(() => {
    const host = textHost.current;
    if (!page || !host) return;
    const viewport = page.getViewport({ scale });
    let layer: pdfjs.TextLayer | undefined;
    let active = true;
    host.replaceChildren();
    host.style.setProperty("--total-scale-factor", String(scale * (viewport.userUnit ?? 1)));
    void page.getTextContent().then(async (textContentSource) => {
      if (!active) return;
      layer = new pdfjs.TextLayer({ textContentSource, container: host, viewport });
      await layer.render();
      if (active) highlightPdfText(host, queryRef.current);
    }).catch((error) => { if (active) onError(error); });
    return () => {
      active = false;
      layer?.cancel();
    };
  }, [page, scale, onError]);

  useEffect(() => {
    queryRef.current = query;
    if (textHost.current) highlightPdfText(textHost.current, query);
  }, [query]);

  useEffect(() => () => { page?.cleanup?.(); }, [page]);

  return (
    <>
      <canvas ref={canvas} style={{ width, height }} aria-hidden="true" />
      <div className="textLayer" ref={textHost} />
    </>
  );
}

const PdfSheet = memo(function PdfSheet({
  number, layout, document, artifactId, query, point, markerLabel, onMeasure, onError, onInverse,
}: {
  number: number;
  layout: PageLayout;
  document: pdfjs.PDFDocumentProxy | null;
  artifactId?: string;
  query: string;
  point?: PdfPoint;
  markerLabel: string;
  onMeasure: (number: number, page: pdfjs.PDFPageProxy) => void;
  onError: (error: unknown) => void;
  onInverse?: (page: number, x: number, y: number) => void;
}) {
  const [painted, setPainted] = useState<string>();
  const onPainted = useCallback(() => setPainted(artifactId), [artifactId]);
  const canNavigate = onInverse && layout.measured && document && artifactId && painted === artifactId;
  return (
    <div
      className="pdf-page"
      data-page-number={number}
      data-synctex={canNavigate ? "" : undefined}
      style={{ width: layout.width, height: layout.height }}
      onDoubleClick={canNavigate ? (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        onInverse(number, (event.clientX - rect.left) / layout.scale, (event.clientY - rect.top) / layout.scale);
      } : undefined}
    >
      {document && (
        <PdfPaint
          key={artifactId}
          onPainted={onPainted}
          {...{ document, number, layout, query, onMeasure, onError }}
        />
      )}
      {point && (
        <span
          className="synctex-marker"
          style={{ left: point.x * layout.scale, top: point.y * layout.scale }}
          aria-label={markerLabel}
        />
      )}
    </div>
  );
});

export function PdfPageStack({
  document, artifactId, firstSize, zoomMode, zoom, navigation, point, query, label, markerLabel,
  onVisiblePage, onError, onInverse,
}: {
  document: pdfjs.PDFDocumentProxy | null;
  artifactId?: string;
  firstSize?: Size;
  zoomMode: PdfZoomMode;
  zoom: number;
  navigation: PdfScrollRequest | null;
  point?: PdfPoint | null;
  query: string;
  label: string;
  markerLabel: string;
  onVisiblePage: (page: number, scale: number) => void;
  onError: (error: unknown) => void;
  onInverse?: (page: number, x: number, y: number) => void;
}) {
  const scrollHost = useRef<HTMLDivElement>(null);
  const anchor = useRef({ page: 1, fraction: 0, atTop: true });
  const positionedTop = useRef<number | null>(null);
  const appliedNavigation = useRef<PdfScrollRequest | null>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const [range, setRange] = useState({ first: 1, last: 1 });
  const [measurements, setMeasurements] = useState<{
    document: pdfjs.PDFDocumentProxy | null;
    sizes: Map<number, Size>;
  }>();
  const sizes = measurements?.document === document ? measurements.sizes : undefined;
  const layout = useMemo(() => {
    if (!document || !firstSize) return [];
    return Array.from({ length: document.numPages }, (_, index): PageLayout => {
      const measured = index === 0 ? firstSize : sizes?.get(index + 1);
      const size = measured ?? firstSize;
      const scale = pageScale(size, viewport, zoomMode, zoom);
      return { width: size.width * scale, height: size.height * scale, scale, measured: !!measured };
    });
  }, [document, firstSize, sizes, viewport, zoomMode, zoom]);

  const measure = useCallback((number: number, page: pdfjs.PDFPageProxy) => {
    if (number === 1) return;
    const size = pdfPageSize(page);
    setMeasurements((old) => {
      const sizes = old?.document === document ? old.sizes : new Map<number, Size>();
      if (sizes.has(number)) return old;
      return { document, sizes: new Map(sizes).set(number, size) };
    });
  }, [document]);

  const pointPage = navigation?.document === document && (navigation.point || navigation.position) ? navigation.page : undefined;
  const needsDestinationSize = pointPage !== undefined && layout[pointPage - 1]?.measured === false;
  useEffect(() => {
    if (!document || pointPage === undefined || !needsDestinationSize) return;
    let active = true;
    void document.getPage(pointPage).then((page) => {
      if (active) measure(pointPage, page);
    }).catch((error) => { if (active) onError(error); });
    return () => { active = false; };
  }, [document, pointPage, needsDestinationSize, measure, onError]);

  useLayoutEffect(() => {
    const host = scrollHost.current;
    if (!host) return;
    const resize = () => setViewport((old) => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      return old.width === width && old.height === height ? old : { width, height };
    });
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();
    return () => observer.disconnect();
  }, []);

  const showVisible = useCallback((host: HTMLDivElement, page: number) => {
    const current = layout[page - 1];
    if (!current) return;
    const margin = Math.min(360, host.clientHeight / 2);
    const first = hasLayout(host)
      ? pageAtOffset(host, Math.max(0, host.scrollTop - margin))
      : Math.max(1, page - 1);
    const last = hasLayout(host)
      ? pageAtOffset(host, host.scrollTop + host.clientHeight + margin)
      : Math.min(layout.length, page + 1);
    setRange((old) => old.first === first && old.last === last ? old : { first, last });
    onVisiblePage(page, current.scale);
  }, [layout, onVisiblePage]);

  const rememberPosition = (host: HTMLDivElement, number: number) => {
    const node = pageNode(host, number)!;
    anchor.current = {
      page: number,
      fraction: (host.scrollTop - node.offsetTop) / Math.max(node.offsetHeight, 1),
      atTop: host.scrollTop === 0 && number === 1,
    };
  };

  useLayoutEffect(() => {
    const host = scrollHost.current;
    if (!host || !layout.length) return;
    if (
      navigation && navigation !== appliedNavigation.current && navigation.document === document &&
      layout[navigation.page - 1] && !needsDestinationSize && (navigation.isCurrent?.() ?? true)
    ) {
      const { page, point } = navigation;
      const node = pageNode(host, page)!;
      const position = point ?? navigation.position;
      const scale = layout[page - 1].scale;
      const x = position?.x === undefined ? undefined : node.offsetLeft + position.x * scale;
      const y = node.offsetTop + (position?.y ?? 0) * scale;
      const left = x !== undefined && (x < host.scrollLeft || x > host.scrollLeft + host.clientWidth)
        ? Math.max(0, x - host.clientWidth / 2)
        : host.scrollLeft;
      const inset = point ? Math.min(80, host.clientHeight / 4) : pageNode(host, 1)!.offsetTop;
      host.scrollTo({ top: Math.max(0, y - inset), left, behavior: "instant" });
      positionedTop.current = host.scrollTop;
      appliedNavigation.current = navigation;
      rememberPosition(host, page);
      showVisible(host, page);
      return;
    }
    const previous = anchor.current;
    const page = Math.min(previous.page, layout.length);
    const node = pageNode(host, page)!;
    const top = previous.atTop ? 0 : Math.max(0, node.offsetTop + previous.fraction * node.offsetHeight);
    if (hasLayout(host) && Math.abs(top - host.scrollTop) >= 1) {
      host.scrollTop = top;
      positionedTop.current = host.scrollTop;
    }
    if (page !== previous.page) rememberPosition(host, page);
    showVisible(host, page);
  }, [document, layout, navigation, needsDestinationSize, showVisible]);

  const onScroll = (host: HTMLDivElement) => {
    if (!layout.length || !hasLayout(host) || host.scrollTop === positionedTop.current) return;
    positionedTop.current = null;
    const atEnd = host.scrollHeight > host.clientHeight &&
      host.scrollTop + host.clientHeight >= host.scrollHeight - 1;
    const page = atEnd ? layout.length
      : pageAtOffset(host, host.scrollTop + Math.min(80, host.clientHeight / 4));
    rememberPosition(host, page);
    showVisible(host, page);
  };

  return (
    <div
      className="pdf-scroll"
      role="region"
      aria-label={label}
      tabIndex={0}
      ref={scrollHost}
      onScroll={(event) => onScroll(event.currentTarget)}
    >
      {layout.map((size, index) => {
        const number = index + 1;
        const paint = number >= range.first && number <= range.last;
        return (
          <PdfSheet
            key={number}
            number={number}
            layout={size}
            document={paint ? document : null}
            artifactId={paint ? artifactId : undefined}
            query={paint ? query : ""}
            point={point?.page === number ? point : undefined}
            {...{ markerLabel, onMeasure: measure, onError, onInverse }}
          />
        );
      })}
    </div>
  );
}
