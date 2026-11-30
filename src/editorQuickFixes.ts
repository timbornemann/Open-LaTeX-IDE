import { useEffect, useRef, useState } from "react";
import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import type { Text } from "@codemirror/state";
import { asAppError, type Diagnostic, type ReviewedChange } from "./bridge";
import type { EditorMenuRequest } from "./EditorContextMenu";
import { t, type Language } from "./i18n";
import {
  editorCodeActionChanges,
  languageCodeActionContexts,
  requestLanguageCodeActions,
  reviewCodeAction,
  type LspCodeAction,
} from "./lspActions";
import type { MenuAction } from "./Menu";

type QuickFixOptions = {
  workspaceId: string;
  path: string;
  language: Language;
  diagnostics: Diagnostic[];
  getVersion?: () => number | undefined;
  documentDirty?: boolean;
  onReview?: (changes: ReviewedChange[], title: string) => void;
  onError: (message: string) => void;
};

type MenuSession = {
  request: EditorMenuRequest;
  workspaceId: string;
  path: string;
  document: Text;
  version: number | undefined;
  contexts: ReturnType<typeof languageCodeActionContexts>;
};

export function useEditorQuickFixes(options: QuickFixOptions) {
  const latest = useRef(options);
  latest.current = options;
  const [session, setSession] = useState<MenuSession | null>(null);
  const [result, setResult] = useState<{ session: MenuSession; actions: LspCodeAction[] | null } | null>(null);

  function open(request: EditorMenuRequest) {
    const { workspaceId, path, diagnostics, getVersion } = latest.current;
    const document = request.view.state.doc;
    const row = document.lineAt(request.position);
    const position = { line: row.number - 1, character: request.position - row.from };
    setSession({
      request,
      workspaceId,
      path,
      document,
      version: getVersion?.(),
      contexts: languageCodeActionContexts(path, position, diagnostics, true),
    });
  }

  function dismiss() {
    setSession(null);
    setResult(null);
  }

  useEffect(() => {
    if (!session || session.version === undefined || !session.contexts.length) return;
    const controller = new AbortController();
    const { workspaceId, path, contexts, version } = session;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const settle = (actions: LspCodeAction[] | null) => {
      if (!controller.signal.aborted) setResult({ session, actions });
    };
    function load(attempt: number) {
      if (controller.signal.aborted) return;
      void requestLanguageCodeActions(workspaceId, path, contexts, version, controller.signal).then(settle, (error) => {
        if (controller.signal.aborted) return;
        const { code } = asAppError(error);
        if (attempt < 4 && (code === "LSP_DOCUMENT_NOT_SYNCHRONIZED" || code === "LSP_BUSY")) {
          // Document changes are coalesced before they are sent to the server.
          retry = setTimeout(() => load(attempt + 1), 120);
        } else settle(null);
      });
    }
    load(0);
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [session]);

  function isCurrent(opened: MenuSession) {
    const current = latest.current;
    const { view } = opened.request;
    return current.workspaceId === opened.workspaceId && current.path === opened.path &&
      view.dom.isConnected && view.state.doc === opened.document &&
      current.getVersion?.() === opened.version;
  }

  async function apply(opened: MenuSession, action: LspCodeAction) {
    const current = latest.current;
    const language = current.language;
    if (!isCurrent(opened) || opened.version === undefined) {
      current.onError(t(language, "editorQuickFixStale"));
      return;
    }
    try {
      if (action.edits.every((edit) => edit.path === current.path)) {
        const view: EditorView = opened.request.view;
        const changes = editorCodeActionChanges(opened.document, opened.path, action, opened.version);
        view.dispatch({ changes, userEvent: "input.complete", annotations: isolateHistory.of("full") });
        return;
      }
      if (!current.onReview) return;
      if (current.documentDirty) {
        current.onError(t(language, "editorSaveBeforeFixReview"));
        return;
      }
      const changes = await reviewCodeAction(current.workspaceId, action, {
        path: current.path, lspVersion: opened.version, documentDirty: current.documentDirty,
      });
      if (!isCurrent(opened)) {
        latest.current.onError(t(latest.current.language, "editorQuickFixStale"));
        return;
      }
      latest.current.onReview?.(changes, action.title);
    } catch {
      current.onError(t(language, "editorQuickFixFailed"));
    }
  }

  const quickFixes: MenuAction[] = [];
  if (session?.contexts.length) {
    const found = result?.session === session ? result.actions : undefined;
    const language = options.language;
    if (found?.length) {
      const fixes = found
        .filter((action) => options.onReview || action.edits.every((edit) => edit.path === session.path))
        .sort((first, second) => Number(!!second.isPreferred) - Number(!!first.isPreferred));
      quickFixes.push(...fixes.slice(0, 10).map((action, index) => ({
        id: "quickFix-" + index,
        label: action.title,
        enabled: isCurrent(session),
        onSelect: () => apply(session, action),
      })));
    }
    if (!quickFixes.length) {
      const state = session.version === undefined || found === null ? "serviceUnavailable"
        : found === undefined ? "editorQuickFixLoading" : "noCodeActions";
      quickFixes.push({ id: "quickFixStatus", label: t(language, state), enabled: false, onSelect: () => {} });
    }
  }
  const request = session?.workspaceId === options.workspaceId && session.path === options.path
    ? session.request : null;
  return { request, open, dismiss, quickFixes };
}
