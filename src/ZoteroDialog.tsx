import { BookOpen, ChevronLeft, ChevronRight, Clipboard, FileText, Search, Unplug } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  api, type ZoteroCitationCommand, type ZoteroCollection, type ZoteroItem, type ZoteroPage, type ZoteroPreviewResult,
  type ZoteroSearchOptions, type ZoteroSort,
} from "./bridge";
import { writeClipboardText } from "./clipboard";
import { displayAppError } from "./errorMessages";
import { t, type Key, type Language } from "./i18n";
import { Button, Dialog, DiffReview, IconButton, Notice, Select, TextField, Toggle } from "./ui";
import "./zoteroDialog.css";

const pageSize = 30;
const newBibliography = ":new";
const itemTypes = [
  ["journalArticle", "zoteroTypeArticle"],
  ["book", "zoteroTypeBook"],
  ["bookSection", "zoteroTypeBookSection"],
  ["conferencePaper", "zoteroTypeConference"],
  ["thesis", "zoteroTypeThesis"],
  ["report", "zoteroTypeReport"],
  ["webpage", "zoteroTypeWebpage"],
  ["preprint", "zoteroTypePreprint"],
] as const satisfies ReadonlyArray<readonly [string, Key]>;
const sorts = [
  ["recent", "zoteroSortRecent"],
  ["title", "zoteroSortTitle"],
  ["creator", "zoteroSortCreator"],
  ["year", "zoteroSortYear"],
] as const satisfies ReadonlyArray<readonly [ZoteroSort, Key]>;
export type ZoteroDialogRequest = {
  itemKey: string;
  bibliographyPath: string;
  createBibliography: boolean;
  includeCitation: boolean;
  command: ZoteroCitationCommand;
  onCollision?: "reuse" | "newKey";
  newKey?: string;
};

type Props = {
  language: Language;
  workspaceId: string;
  citationSource?: { path: string; line: number; column: number; dirty: boolean } | null;
  onSaveCitationSource?: () => Promise<void>;
  onClose: () => void;
  onPreview: (request: ZoteroDialogRequest) => Promise<ZoteroPreviewResult>;
  onApply: (preview: ZoteroPreviewResult) => Promise<void>;
};

type SearchState = {
  query: string;
  collectionKey: string;
  itemType: string;
  sort: ZoteroSort;
  start: number;
};

const initialSearch: SearchState = { query: "", collectionKey: "", itemType: "", sort: "recent", start: 0 };

function collectionChoices(collections: ZoteroCollection[], language: Language) {
  const byParent = new Map<string | null, ZoteroCollection[]>();
  const keys = new Set(collections.map(({ key }) => key));
  for (const collection of collections) {
    const parent = collection.parentKey && keys.has(collection.parentKey) ? collection.parentKey : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(collection);
    byParent.set(parent, siblings);
  }
  const seen = new Set<string>();
  const options: { value: string; label: string }[] = [];
  function addChildren(parent: string | null, depth: number) {
    const children = byParent.get(parent) ?? [];
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name, language))) {
      if (seen.has(child.key)) continue;
      seen.add(child.key);
      options.push({ value: child.key, label: depth ? `${"  ".repeat(depth)}↳ ${child.name}` : child.name });
      if (depth < 12) addChildren(child.key, depth + 1);
    }
  }
  addChildren(null, 0);
  for (const child of collections)
    if (!seen.has(child.key)) options.push({ value: child.key, label: child.name });
  return options;
}

function kindLabel(item: ZoteroItem, language: Language) {
  return t(language, itemTypes.find(([kind]) => kind === item.itemType)?.[1] ?? "zoteroOtherType");
}

function sourceTitle(item: ZoteroItem, language: Language) {
  return item.title.trim() || t(language, "zoteroUntitled");
}

function ResultList({
  items, selected, language, busy, onSelect,
}: {
  items: ZoteroItem[];
  selected: string | null;
  language: Language;
  busy: boolean;
  onSelect: (key: string) => void;
}) {
  const rows = useRef(new Map<string, HTMLButtonElement>());
  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = Math.min(index + 1, items.length - 1); break;
      case "ArrowUp": next = Math.max(index - 1, 0); break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    onSelect(items[next].key);
    rows.current.get(items[next].key)?.focus();
  }
  return (
    <ul className="zotero-result-list" aria-label={t(language, "zoteroResults")}>
      {items.map((item, index) => {
        const title = sourceTitle(item, language);
        const kind = kindLabel(item, language);
        const metadata = [item.creators, item.year, kind].filter(Boolean).join(" · ");
        return (
          <li key={item.key}>
            <Button
              ref={(element) => {
                if (element) rows.current.set(item.key, element);
                else rows.current.delete(item.key);
              }}
              type="button"
              kind="quiet"
              className="zotero-result"
              aria-label={[title, metadata].filter(Boolean).join(" · ")}
              aria-pressed={item.key === selected}
              disabled={busy}
              tabIndex={item.key === selected || (!selected && index === 0) ? 0 : -1}
              title={title}
              onClick={() => onSelect(item.key)}
              onKeyDown={(event) => move(event, index)}
            >
              {item.itemType === "book" || item.itemType === "bookSection"
                ? <BookOpen size={17} aria-hidden="true" />
                : <FileText size={17} aria-hidden="true" />}
              <span>
                <strong>{title}</strong>
                <small>{metadata}</small>
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function SourceDetails({ item, language }: { item: ZoteroItem; language: Language }) {
  const text = (key: Key) => t(language, key);
  return (
    <section className="zotero-source" aria-label={text("zoteroDetails")}>
      <span className="zotero-source-kind">{kindLabel(item, language)}</span>
      <h3>{sourceTitle(item, language)}</h3>
      {item.creators && <p className="zotero-creators">{item.creators}</p>}
      {(item.publication || item.date || item.year || item.doi) && (
        <dl className="zotero-metadata">
          {item.publication && <div><dt>{text("zoteroPublication")}</dt><dd>{item.publication}</dd></div>}
          {(item.date || item.year) && <div><dt>{text("zoteroDate")}</dt><dd>{item.date || item.year}</dd></div>}
          {item.doi && <div><dt>DOI</dt><dd>{item.doi}</dd></div>}
        </dl>
      )}
      {item.abstract && (
        <details className="zotero-abstract">
          <summary>{text("zoteroAbstract")}</summary>
          <p>{item.abstract}</p>
        </details>
      )}
    </section>
  );
}

export function ZoteroDialog({
  workspaceId, language, citationSource, onSaveCitationSource, onClose, onPreview, onApply,
}: Props) {
  const text = (key: Key) => t(language, key);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(initialSearch);
  const [searchResult, setSearchResult] = useState<
    { search: SearchState; page: ZoteroPage } | { search: SearchState; error: unknown } | null
  >(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [collections, setCollections] = useState<ZoteroCollection[]>([]);
  const [collectionsPartial, setCollectionsPartial] = useState(false);
  const [collectionsRefresh, setCollectionsRefresh] = useState(0);
  const [bibliographyPaths, setBibliographyPaths] = useState<string[] | null>(null);
  const [configuredBibliography, setConfiguredBibliography] = useState<string | null>(null);
  const [bibliographyPartial, setBibliographyPartial] = useState(false);
  const [bibliographyError, setBibliographyError] = useState<unknown>(null);
  const [bibliographyRefresh, setBibliographyRefresh] = useState(0);
  const [target, setTarget] = useState("");
  const [newPath, setNewPath] = useState("references.bib");
  const [includeCitation, setIncludeCitation] = useState(!!citationSource);
  const [command, setCommand] = useState<ZoteroCitationCommand>("cite");
  const [preview, setPreview] = useState<{ request: ZoteroDialogRequest; result: ZoteroPreviewResult } | null>(null);
  const [newKey, setNewKey] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const primaryAction = useRef<HTMLButtonElement>(null);
  const searchField = useRef<HTMLFormElement>(null);
  const hadPreview = useRef(false);
  const scopeOptions = useMemo(() => collectionChoices(collections, language), [collections, language]);

  useEffect(() => {
    let current = true;
    const options: ZoteroSearchOptions = {
      start: search.start, limit: pageSize, sort: search.sort,
      collectionKey: search.collectionKey || undefined, itemType: search.itemType || undefined,
    };
    void api.zoteroSearch(search.query, options).then((page) => {
      if (!current) return;
      setSelected(page.items[0]?.key ?? null);
      setSearchResult({ search, page });
    }, (error: unknown) => {
      if (!current) return;
      setSelected(null);
      setSearchResult({ search, error });
    });
    return () => { current = false; };
  }, [search]);

  useEffect(() => {
    let current = true;
    async function loadCollections() {
      const found = new Map<string, ZoteroCollection>();
      let start = 0;
      let partial = false;
      for (let page = 0; page < 10 && current; page++) {
        try {
          const result = await api.zoteroCollections(start);
          for (const item of result.collections) found.set(item.key, item);
          if (result.nextStart == null) break;
          if (result.nextStart <= start || page === 9) { partial = true; break; }
          start = result.nextStart;
        } catch {
          partial = true;
          break;
        }
      }
      if (current) {
        setCollections([...found.values()]);
        setCollectionsPartial(partial);
      }
    }
    void loadCollections();
    return () => { current = false; };
  }, [collectionsRefresh]);

  useEffect(() => {
    let current = true;
    void api.zoteroBibliographies(workspaceId).then((result) => {
      if (!current) return;
      setBibliographyError(null);
      setBibliographyPaths(result.paths);
      setConfiguredBibliography(result.configuredPath);
      setBibliographyPartial(result.partial);
      setTarget((prior) => {
        if (prior && (prior === newBibliography || result.paths.includes(prior))) return prior;
        return result.configuredPath && result.paths.includes(result.configuredPath)
          ? result.configuredPath : result.paths[0] ?? newBibliography;
      });
    }, (error: unknown) => { if (current) setBibliographyError(error); });
    return () => { current = false; };
  }, [workspaceId, bibliographyRefresh]);

  useEffect(() => {
    if (preview) {
      reviewHeading.current?.focus();
      hadPreview.current = true;
    } else if (hadPreview.current) {
      const target = primaryAction.current;
      if (target && !target.disabled) target.focus();
      else searchField.current?.querySelector("input")?.focus();
      hadPreview.current = false;
    }
  }, [preview]);

  const current = searchResult?.search === search ? searchResult : null;
  const page = current && "page" in current ? current.page : null;
  const offline = current && "error" in current;
  const item = page?.items.find((candidate) => candidate.key === selected);
  const insert = includeCitation && !!citationSource;
  const createBibliography = target === newBibliography;
  const bibliographyPath = createBibliography ? newPath.trim() : target;
  const ready = !!item && bibliographyPath.length > 0 && /\.bib$/i.test(bibliographyPath) &&
    !!bibliographyPaths && !bibliographyError && (!insert || !citationSource?.dirty);

  function startSearch(update: Partial<SearchState> = {}) {
    if (working.current) return;
    setFeedback(null);
    setSearch((old) => ({ ...old, query: query.trim(), start: 0, ...update }));
    if (offline) setCollectionsRefresh((value) => value + 1);
  }

  async function run(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await action();
    } catch (error) {
      setFeedback({ kind: "error", message: displayAppError(error, language) });
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  function requestPreview(request?: ZoteroDialogRequest) {
    if (!request && (!ready || !item)) return;
    const input = request ?? {
      itemKey: item!.key, bibliographyPath, createBibliography, includeCitation: insert, command,
    };
    void run(async () => {
      const result = await onPreview(input);
      setPreview({ request: input, result });
      setNewKey(result.collision?.suggestedKey ?? "");
    });
  }

  function apply() {
    if (!preview?.result.changes.length || preview.result.collision) return;
    void run(async () => {
      await onApply(preview.result);
      if (preview.request.createBibliography) {
        setTarget(preview.request.bibliographyPath);
        setBibliographyRefresh((value) => value + 1);
      }
      setPreview(null);
      setFeedback({ kind: "success", message: text(preview.request.includeCitation
        ? "zoteroCitationComplete" : "zoteroImportComplete") });
    });
  }

  function copy(value: string) {
    void writeClipboardText(value).then(
      () => setFeedback({ kind: "success", message: text("problemCopied") }),
      () => setFeedback({ kind: "error", message: text("problemCopyFailed") }),
    );
  }

  function back() {
    setPreview(null);
    setFeedback(null);
  }

  const collision = preview?.result.collision;
  const formatter = new Intl.NumberFormat(language);
  const resultRange = page?.items.length
    ? text("zoteroResultsCount")
      .replace("{first}", formatter.format(search.start + 1))
      .replace("{last}", formatter.format(search.start + page.items.length))
      .replace("{total}", formatter.format(page.total))
    : "";

  return (
    <Dialog
      title={text("zotero")}
      className="zotero-dialog"
      onClose={onClose}
      dismissible={!busy}
      actions={preview ? (
        <>
          <Button type="button" disabled={busy} onClick={back}>{text("zoteroBackToResults")}</Button>
          {collision ? (
            <>
              <Button
                type="button"
                disabled={busy}
                onClick={() => requestPreview({ ...preview.request, onCollision: "reuse", newKey: collision.existingKey })}
              >{text("reuseCitation")}</Button>
              <Button
                type="button"
                kind="primary"
                disabled={busy || !/^[A-Za-z0-9:_-]+$/.test(newKey.trim())}
                onClick={() => requestPreview({ ...preview.request, onCollision: "newKey", newKey: newKey.trim() })}
              >{text("createCitationKey")}</Button>
            </>
          ) : (
            <Button type="button" kind="primary" disabled={busy || !preview.result.changes.length} onClick={apply}>
              {text(preview.request.includeCitation ? "importCitation" : "zoteroImportOnly")}
            </Button>
          )}
        </>
      ) : (
        <>
          {feedback?.kind === "success" && <span className="zotero-footer-feedback" role="status">{feedback.message}</span>}
          <Button type="button" kind="quiet" disabled={busy} onClick={onClose}>{text("close")}</Button>
          <Button type="button" kind="primary" ref={primaryAction} disabled={!ready || busy} onClick={() => requestPreview()}>
            {text("zoteroPreviewImport")}
          </Button>
        </>
      )}
    >
      {feedback && (preview || feedback.kind === "error") && <Notice kind={feedback.kind}>{feedback.message}</Notice>}
      {busy && <div className="zotero-working" role="status">{text("loading")}</div>}
      {preview ? (
        <section className="zotero-review">
          <h3 ref={reviewHeading} tabIndex={-1}>{text(collision ? "citationCollision" : "citationPreview")}</h3>
          {item && <p>{sourceTitle(item, language)}</p>}
          <p className="zotero-path"><span>{text("bibliography")}</span> <code>{preview.request.bibliographyPath}</code></p>
          {collision ? (
            <>
              <Notice kind="warning">{text("citationCollisionDetail")} <code>{collision.existingKey}</code></Notice>
              <TextField label={text("newCitationKey")} value={newKey} onChange={(event) => setNewKey(event.target.value)} />
            </>
          ) : (
            <>
              {([
                { label: "zoteroCitationCode", copyLabel: "zoteroCopyCitation", value: preview.result.citationText },
                { label: "zoteroBibtex", copyLabel: "zoteroCopyBibtex", value: preview.result.bibtex },
              ] as const).map(({ label, copyLabel, value }) => value && (
                <section key={label} className="zotero-code" aria-label={text(label)}>
                  <div>
                    <h4>{text(label)}</h4>
                    <IconButton label={text(copyLabel)} icon={<Clipboard size={15} />} onClick={() => copy(value)} />
                  </div>
                  <pre>{value}</pre>
                </section>
              ))}
              {!!preview.result.changes.length && (
                <details className="zotero-diff">
                  <summary>{text("previewChanges")}</summary>
                  <DiffReview changes={preview.result.changes} />
                </details>
              )}
            </>
          )}
        </section>
      ) : (
        <>
          <div className="zotero-toolbar">
            <form ref={searchField} className="zotero-search" onSubmit={(event) => { event.preventDefault(); startSearch(); }}>
              <TextField
                label={text("zoteroSearch")}
                maxLength={200}
                placeholder={text("zoteroSearchPlaceholder")}
                value={query}
                disabled={busy}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button type="submit" disabled={busy}><Search size={15} aria-hidden="true" />{text("search")}</Button>
            </form>
            <div className="zotero-filters">
              <Select
                label={text("zoteroCollections")}
                value={search.collectionKey}
                options={[{ value: "", label: text("zoteroAllCollections") }, ...scopeOptions]}
                disabled={busy || !collections.length}
                onChange={(collectionKey) => startSearch({ collectionKey })}
              />
              <Select
                label={text("zoteroItemType")}
                value={search.itemType}
                options={[{ value: "", label: text("zoteroAllTypes") }, ...itemTypes.map(([value, label]) => ({ value, label: text(label) }))]}
                disabled={busy}
                onChange={(itemType) => startSearch({ itemType })}
              />
              <Select
                label={text("zoteroSort")}
                value={search.sort}
                options={sorts.map(([value, label]) => ({ value, label: text(label) }))}
                disabled={busy}
                onChange={(sort) => startSearch({ sort })}
              />
            </div>
            {collectionsPartial && !offline && <small className="zotero-muted">{text("zoteroCollectionsPartial")}</small>}
          </div>
          <div className="zotero-browser">
            <section className="zotero-results" aria-label={text("zoteroResults")} aria-busy={!current}>
              <div className="zotero-results-heading">
                <h3>{text("zoteroResults")}</h3>
                {page && <span role="status" className="zotero-count">{resultRange}</span>}
              </div>
              <div className="zotero-results-scroll">
                {!current && <div className="zotero-empty" role="status">{text("loading")}</div>}
                {offline && (
                  <div className="zotero-offline">
                    <Unplug size={21} aria-hidden="true" />
                    <Notice kind="warning">{displayAppError(current.error, language, "zoteroUnavailableDetail")}</Notice>
                    <Button type="button" onClick={() => startSearch()}>{text("retry")}</Button>
                  </div>
                )}
                {page && (page.items.length
                  ? <ResultList items={page.items} selected={selected} language={language} busy={busy} onSelect={setSelected} />
                  : <div className="zotero-empty">{text("zoteroNoResults")}</div>)}
              </div>
              <div className="zotero-pager">
                <span className="zotero-connection">
                  {page && <><span aria-hidden="true" />{text("zoteroConnected")}</>}
                </span>
                <IconButton
                  label={text("previousPage")} icon={<ChevronLeft size={17} />}
                  disabled={busy || !page || search.start === 0}
                  onClick={() => startSearch({ query: search.query, start: Math.max(0, search.start - pageSize) })}
                />
                <IconButton
                  label={text("nextPage")} icon={<ChevronRight size={17} />}
                  disabled={busy || page?.nextStart == null}
                  onClick={() => { if (page?.nextStart != null) startSearch({ query: search.query, start: page.nextStart }); }}
                />
              </div>
            </section>
            <div className="zotero-detail-pane">
              {item
                ? <SourceDetails item={item} language={language} />
                : <div className="zotero-empty zotero-empty-detail"><BookOpen size={23} aria-hidden="true" />{text("zoteroSelectSource")}</div>}
              <div className="zotero-target">
                {bibliographyError ? (
                  <>
                    <Notice kind="error">{displayAppError(bibliographyError, language)}</Notice>
                    <Button type="button" onClick={() => setBibliographyRefresh((value) => value + 1)}>{text("retry")}</Button>
                  </>
                ) : bibliographyPaths ? (
                  <Select
                    label={text("bibliography")}
                    value={target}
                    options={[
                      ...bibliographyPaths.map((path) => ({ value: path, label: path })),
                      { value: newBibliography, label: text("zoteroNewBibliography") },
                    ]}
                    disabled={busy}
                    onChange={setTarget}
                  />
                ) : <span role="status" className="zotero-muted">{text("loading")}</span>}
                {createBibliography && (
                  <TextField
                    label={text("zoteroBibliographyPath")}
                    value={newPath}
                    onChange={(event) => setNewPath(event.target.value)}
                    disabled={busy}
                  />
                )}
                {target && target !== configuredBibliography && (
                  <small className="zotero-muted">{text("zoteroBibliographyLinkHint")}</small>
                )}
                {bibliographyPartial && <small className="zotero-muted">{text("zoteroBibliographyPartial")}</small>}
                {citationSource ? (
                  <>
                    <Toggle label={text("zoteroInsertCitation")} checked={includeCitation} onChange={setIncludeCitation} />
                    {insert && (
                      <>
                        <p className="zotero-path">
                          <span>{text("zoteroCitationTarget")}</span>
                          <code>{citationSource.path}:{citationSource.line}:{citationSource.column}</code>
                        </p>
                        <Select
                          label={text("zoteroCitationCommand")}
                          value={command}
                          options={(["cite", "parencite", "textcite", "autocite"] as const).map((value) => ({ value, label: `\\${value}` }))}
                          disabled={busy}
                          onChange={setCommand}
                        />
                        {citationSource.dirty && (
                          <>
                            <Notice kind="warning">{text("saveBeforeCitation")}</Notice>
                            {onSaveCitationSource && (
                              <Button
                                type="button"
                                disabled={busy}
                                onClick={() => void run(onSaveCitationSource)}
                              >{text("zoteroSaveSource")}</Button>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </>
                ) : <small className="zotero-muted">{text("zoteroNoCitationTarget")}</small>}
              </div>
            </div>
          </div>
        </>
      )}
    </Dialog>
  );
}
