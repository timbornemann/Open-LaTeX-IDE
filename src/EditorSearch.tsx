import {
  ArrowDown, ArrowUp, CaseSensitive, ChevronDown, ChevronRight, ListChecks, Regex, Replace, ReplaceAll, WholeWord, X,
} from "lucide-react";
import {
  closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel,
  replaceAll, replaceNext, search, searchKeymap, SearchQuery, selectMatches, setSearchQuery,
} from "@codemirror/search";
import { StateEffect, StateField, type Text } from "@codemirror/state";
import { keymap, runScopeHandlers, type EditorView, type Panel } from "@codemirror/view";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { t, type Language } from "./i18n";
import { Button, IconButton } from "./ui";
import "./editorSearch.css";

const setReplaceMode = StateEffect.define<boolean>();
const replaceMode = StateField.define({
  create: () => false,
  update(mode, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setReplaceMode)) mode = effect.value;
    }
    return mode;
  },
});

function openEditorSearch(view: EditorView, replace: boolean) {
  if (view.state.field(replaceMode) !== replace)
    view.dispatch({ effects: setReplaceMode.of(replace) });
  const replacement = getSearchQuery(view.state).replace;
  const opened = openSearchPanel(view);
  const query = getSearchQuery(view.state);
  if (query.search.includes("\n")) {
    const escaped = query.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\n", "\\n");
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...query, search: escaped, replace: replacement, regexp: true })) });
  } else if (query.replace !== replacement) {
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...query, replace: replacement })) });
  }
  return opened;
}

export function openEditorFind(view: EditorView) {
  return openEditorSearch(view, false);
}

export function openEditorReplace(view: EditorView) {
  return openEditorSearch(view, true);
}

type SearchPanel = Panel & {
  view: EditorView;
  subscribe: (listener: () => void) => () => void;
};

export function useEditorSearch(language: Language) {
  const [panel, setPanel] = useState<SearchPanel | null>(null);
  const extension = useMemo(() => [
    replaceMode,
    search({
      top: true,
      literal: true,
      createPanel(view) {
        const dom = view.dom.ownerDocument.createElement("div");
        dom.className = "editor-search-panel";
        const listeners = new Set<() => void>();
        const next: SearchPanel = {
          dom,
          top: true,
          view,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          mount() { setPanel(next); },
          update() { listeners.forEach((listener) => listener()); },
          destroy() { setPanel((old) => old === next ? null : old); },
        };
        return next;
      },
    }),
    keymap.of([
      { key: "Mod-f", run: openEditorFind, scope: "editor search-panel" },
      { key: "Mod-h", run: openEditorReplace, scope: "editor search-panel" },
      ...searchKeymap.filter((binding) => binding.key !== "Mod-f"),
    ]),
  ], []);
  return {
    extension,
    panel: panel && createPortal(<EditorSearchBar panel={panel} language={language} />, panel.dom),
  };
}

type SearchResults = {
  document: Text;
  query: SearchQuery;
  matches: { from: number; to: number }[];
  limited: boolean;
};

const matchLimit = 1000;

function EditorSearchBar({ panel, language }: { panel: SearchPanel; language: Language }) {
  const { view } = panel;
  const state = useSyncExternalStore(panel.subscribe, () => view.state);
  const replacing = state.field(replaceMode) && !state.readOnly;
  const query = getSearchQuery(state);
  const { search, regexp, caseSensitive, literal, wholeWord, test } = query;
  const countQuery = useMemo(() => new SearchQuery({
    search, regexp, caseSensitive, literal, wholeWord, test,
  }), [search, regexp, caseSensitive, literal, wholeWord, test]);
  const [result, setResult] = useState<SearchResults | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const currentResult = result?.document === state.doc && result.query === countQuery ? result : null;
  const canSearch = query.valid && currentResult?.matches.length !== 0;

  useLayoutEffect(() => {
    const input = searchInput.current;
    input?.focus({ preventScroll: true });
    input?.select();
  }, []);

  useEffect(() => {
    if (!countQuery.valid) return;
    const timer = setTimeout(() => {
      const matches: SearchResults["matches"] = [];
      const searched = view.state;
      const cursor = countQuery.getCursor(searched);
      let limited = false;
      for (let next = cursor.next(); !next.done; next = cursor.next()) {
        if (matches.length === matchLimit) {
          limited = true;
          break;
        }
        matches.push(next.value);
      }
      setResult({ document: searched.doc, query: countQuery, matches, limited });
    }, 75);
    return () => clearTimeout(timer);
  }, [countQuery, state.doc, view]);

  function changeQuery(patch: Partial<SearchQuery>) {
    const next = new SearchQuery({ ...getSearchQuery(view.state), ...patch });
    if (!next.eq(getSearchQuery(view.state)))
      view.dispatch({ effects: setSearchQuery.of(next) });
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const searchField = event.target === searchInput.current;
    const replaceField = event.target === replaceInput.current;
    if (runScopeHandlers(view, event.nativeEvent, "search-panel")) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Enter" && (searchField || replaceField)) {
      event.preventDefault();
      event.stopPropagation();
      if (!canSearch) return;
      const command = replaceField ? replaceNext : event.shiftKey ? findPrevious : findNext;
      command(view);
    }
  }

  const invalid = query.search.length > 0 && !query.valid;
  let status = invalid ? t(language, "editorInvalidRegex") : "";
  if (currentResult) {
    const { from, to } = state.selection.main;
    const { matches, limited } = currentResult;
    const selected = limited ? -1 : matches.findIndex((match) => match.from === from && match.to === to);
    const count = new Intl.NumberFormat(language).format(matches.length) + (limited ? "+" : "");
    status = matches.length === 0 ? t(language, "editorNoMatches")
      : selected >= 0 ? t(language, "editorMatchPosition")
        .replace("{current}", new Intl.NumberFormat(language).format(selected + 1)).replace("{count}", count)
      : matches.length === 1 && !limited ? t(language, "editorOneMatch")
      : t(language, "editorMatchCount").replace("{count}", count);
  }

  return (
    <div className="editor-search" role="search" aria-label={t(language, "editorFind")} onKeyDown={handleKey}>
      <div className="editor-search-row">
        <input
          ref={searchInput}
          main-field="true"
          aria-label={t(language, "editorFind")}
          aria-invalid={invalid || undefined}
          placeholder={t(language, "editorFind")}
          value={query.search}
          onChange={(event) => changeQuery({ search: event.target.value })}
          spellCheck={false}
          autoComplete="off"
        />
        <div className="editor-search-actions">
          <IconButton label={t(language, "editorFindPrevious")} icon={<ArrowUp size={16} />} disabled={!canSearch} onClick={() => findPrevious(view)} />
          <IconButton label={t(language, "editorFindNext")} icon={<ArrowDown size={16} />} disabled={!canSearch} onClick={() => findNext(view)} />
          <IconButton label={t(language, "close")} icon={<X size={17} />} onClick={() => closeSearchPanel(view)} />
        </div>
      </div>
      {replacing && (
        <div className="editor-search-row">
          <input
            ref={replaceInput}
            aria-label={t(language, "replace")}
            placeholder={t(language, "replace")}
            value={query.replace}
            onChange={(event) => changeQuery({ replace: event.target.value })}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="editor-search-actions">
            <Button
              type="button" kind="quiet" className="editor-search-replace-action" disabled={!canSearch}
              title={t(language, "replace")} aria-label={t(language, "replace")} onClick={() => replaceNext(view)}
            >
              <Replace size={16} aria-hidden="true" /><span>{t(language, "replace")}</span>
            </Button>
            <Button
              type="button" kind="quiet" className="editor-search-replace-action" disabled={!canSearch}
              title={t(language, "replaceAll")} aria-label={t(language, "replaceAll")} onClick={() => replaceAll(view)}
            >
              <ReplaceAll size={16} aria-hidden="true" /><span>{t(language, "replaceAll")}</span>
            </Button>
          </div>
        </div>
      )}
      <div className="editor-search-options">
        {!state.readOnly && (
          <IconButton
            label={t(language, "editorReplace")}
            icon={replacing ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            aria-expanded={replacing}
            onClick={() => view.dispatch({ effects: setReplaceMode.of(!replacing) })}
          />
        )}
        <IconButton label={t(language, "caseSensitive")} icon={<CaseSensitive size={16} />} aria-pressed={query.caseSensitive} onClick={() => changeQuery({ caseSensitive: !query.caseSensitive })} />
        <IconButton label={t(language, "editorWholeWord")} icon={<WholeWord size={16} />} aria-pressed={query.wholeWord} onClick={() => changeQuery({ wholeWord: !query.wholeWord })} />
        <IconButton label={t(language, "editorRegex")} icon={<Regex size={16} />} aria-pressed={query.regexp} onClick={() => changeQuery({ regexp: !query.regexp })} />
        <IconButton label={t(language, "editorSelectMatches")} icon={<ListChecks size={16} />} disabled={!canSearch || currentResult?.limited} onClick={() => selectMatches(view)} />
        <span className="editor-search-status" role="status">{status}</span>
      </div>
    </div>
  );
}
