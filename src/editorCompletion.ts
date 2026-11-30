import { Transaction } from "@codemirror/state";
import {
  type Completion,
  type CompletionContext,
  pickedCompletion,
  snippet,
} from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import {
  api,
  requestLsp,
  type ProjectCompletionSnapshot,
  type ProjectCompletionSymbol,
} from "./bridge";
import {
  boundedCompletionText,
  completionRange,
  completionSnippet,
  completionText,
  type LspCompletion,
} from "./lspCompletion";
import { completionInformation } from "./editorCompletionDetails";
import { t, type Language } from "./i18n";

type Snapshot = (
  path: string,
  includeBuffers?: boolean,
) => ProjectCompletionSnapshot | null;
const commands = [
  "begin",
  "end",
  "section",
  "subsection",
  "label",
  "ref",
  "cite",
  "textbf",
  "emph",
  "includegraphics",
  "frac",
  "sqrt",
  "sum",
  "int",
  "alpha",
  "beta",
  "gamma",
];
type SnippetLabels = {
  environment: string;
  numerator: string;
  denominator: string;
  title: string;
  key: string;
};
const templates = (labels: SnippetLabels): Record<string, string> => ({
  begin: `begin{\${1:${labels.environment}}}\n  \${0}\n\\end{\${1:${labels.environment}}}`,
  frac: `frac{\${1:${labels.numerator}}}{\${2:${labels.denominator}}}\${0}`,
  section: `section{\${1:${labels.title}}}\${0}`,
  cite: `cite{\${1:${labels.key}}}\${0}`,
});
type Candidate = {
  name: string;
  project?: ProjectCompletionSymbol;
  remote?: LspCompletion;
  builtin?: boolean;
};

function afterToken(
  view: EditorView,
  from: number,
  environment = false,
): number {
  const line = view.state.doc.lineAt(from);
  const suffix =
    (environment ? /^[A-Za-z@*_-]*/ : /^[A-Za-z@]*/).exec(
      view.state.doc.sliceString(from, line.to),
    )?.[0] ?? "";
  return from + suffix.length;
}
function hasArguments(view: EditorView, to: number): boolean {
  return /^\s*[\[{]/.test(
    view.state.doc.sliceString(to, Math.min(view.state.doc.length, to + 64)),
  );
}
function applyCandidate(
  candidate: Candidate,
  commandContext: boolean,
  environment: boolean,
  beginEnvironment: boolean,
  labels: SnippetLabels,
): Completion["apply"] {
  return (view, completion, from, to) => {
    const item = candidate.remote;
    const fallbackEnd =
      commandContext || environment ? afterToken(view, to, environment) : to;
    const range = item
      ? completionRange(view.state.doc, item, from, fallbackEnd)
      : { from, to: fallbackEnd };
    const precedingSlash =
      range.from > 0 &&
      view.state.doc.sliceString(range.from - 1, range.from) === "\\";
    const rangeStartsSlash =
      view.state.doc.sliceString(range.from, range.from + 1) === "\\";
    const addSlash = commandContext && rangeStartsSlash && !precedingSlash;
    const followingArgs = commandContext && hasArguments(view, range.to);
    let text: string;
    let active: string | null = null;
    if (candidate.project && commandContext) {
      text = candidate.name;
      if (!followingArgs && candidate.project.requiredArguments) {
        active =
          candidate.name +
          Array.from(
            { length: candidate.project.requiredArguments },
            (_, i) => `{\${${i + 1}:arg${i + 1}}}`,
          ).join("") +
          "${0}";
      }
    } else if (candidate.project && environment) {
      text = candidate.name;
      const suffix = view.state.doc.sliceString(
        range.to,
        Math.min(view.state.doc.length, range.to + 1),
      );
      if (
        suffix !== "}" ||
        (beginEnvironment &&
          candidate.project.requiredArguments &&
          !hasArguments(view, range.to + 1))
      ) {
        if (suffix === "}") range.to += 1;
        text += "}";
        if (
          beginEnvironment &&
          candidate.project.requiredArguments &&
          !hasArguments(view, range.to)
        )
          active =
            text +
            Array.from(
              { length: candidate.project.requiredArguments },
              (_, i) => `{\${${i + 1}:arg${i + 1}}}`,
            ).join("") +
            "${0}";
      }
    } else if (
      candidate.builtin &&
      commandContext &&
      templates(labels)[candidate.name] &&
      !followingArgs
    ) {
      text = candidate.name;
      active = templates(labels)[candidate.name];
    } else if (item) {
      text = followingArgs ? candidate.name : completionText(item).text;
      active = followingArgs ? null : completionSnippet(item);
    } else text = candidate.name;
    if (commandContext) {
      // TexLab's edit normally starts after the slash; other servers may include it.
      if (precedingSlash) {
        text = text.replace(/^\\/, "");
        if (active) active = active.replace(/^\\/, "");
      }
      if (addSlash && !text.startsWith("\\")) {
        text = `\\${text}`;
        if (active) active = `\\${active}`;
      }
    }
    if (active) snippet(active)(view, completion, range.from, range.to);
    else
      view.dispatch({
        changes: { ...range, insert: text },
        selection: { anchor: range.from + text.length },
        annotations: [
          pickedCompletion.of(completion),
          Transaction.userEvent.of("input.complete"),
        ],
      });
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted)
      return reject(new DOMException("Canceled", "AbortError"));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException("Canceled", "AbortError"));
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export function editorCompletions(
  workspaceId: string,
  path: string,
  snapshot: Snapshot | undefined,
  partialLabel: () => string,
  snippetLabels: () => SnippetLabels,
  language: () => Language,
) {
  return async (context: CompletionContext) => {
    const before = context.state.doc
      .lineAt(context.pos)
      .text.slice(0, context.pos - context.state.doc.lineAt(context.pos).from);
    const envMatch = /\\(begin|end)\{([A-Za-z@*_-]*)$/.exec(before);
    const commandMatch = /\\([A-Za-z@]*)$/.exec(before);
    const commandContext = !!commandMatch;
    const environment = !!envMatch;
    const word = context.matchBefore(/[\w@:-]*/);
    if (
      !commandContext &&
      !environment &&
      !context.explicit &&
      (!word || word.from === word.to)
    )
      return null;
    const from = commandContext
      ? context.pos - commandMatch![1].length
      : environment
        ? context.pos - envMatch![2].length
        : (word?.from ?? context.pos);
    const captured = snapshot?.(path, true) ?? null;
    const controller = new AbortController();
    context.addEventListener("abort", () => controller.abort(), {
      onDocChange: true,
    });
    const timer = setTimeout(() => controller.abort(), 1400);
    const line = context.state.doc.lineAt(context.pos);
    const remote = async (): Promise<LspCompletion[]> => {
      if (!captured || !captured.documentVersions) return [];
      for (
        let attempt = 0;
        attempt < 8 && !controller.signal.aborted;
        attempt++
      ) {
        try {
          const response = await requestLsp<
            LspCompletion[] | { items: LspCompletion[] }
          >(
            workspaceId,
            "texlab",
            "textDocument/completion",
            path,
            {
              textDocument: { uri: "" },
              position: {
                line: line.number - 1,
                character: context.pos - line.from,
              },
            },
            captured.activeVersion,
            controller.signal,
            captured.documentVersions,
          );
          return Array.isArray(response) ? response : (response?.items ?? []);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (
            !code ||
            ![
              "LSP_DOCUMENT_NOT_SYNCHRONIZED",
              "LSP_BUSY",
              "LSP_UNAVAILABLE",
            ].includes(code)
          )
            return [];
          try {
            await delay(150, controller.signal);
          } catch {
            return [];
          }
        }
      }
      return [];
    };
    const project = async () => {
      if (
        !captured ||
        !(commandContext || environment) ||
        !captured.buffers.some((buffer) => buffer.path === path)
      )
        return null;
      for (
        let attempt = 0;
        attempt < 8 && !controller.signal.aborted;
        attempt++
      ) {
        try {
          return await api.projectCompletionSymbols(captured);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (
            !code ||
            !["COMPLETION_BUSY", "COMPLETION_STALE"].includes(code) ||
            snapshot?.(path, false)?.scope !== captured.scope
          )
            return null;
          try {
            await delay(150, controller.signal);
          } catch {
            return null;
          }
        }
      }
      return null;
    };
    try {
      const [serverItems, projectItems] = await Promise.all([
        remote(),
        Promise.race([
          project(),
          delay(1400, controller.signal)
            .then(() => null)
            .catch(() => null),
        ]),
      ]);
      if (
        context.aborted ||
        (captured && snapshot?.(path, false)?.scope !== captured.scope)
      )
        return null;
      if (
        projectItems &&
        projectItems.activeVersion !== captured?.activeVersion
      )
        return null;
      const candidates = new Map<string, Candidate>();
      if (projectItems)
        for (const symbol of projectItems.symbols) {
          if (
            (environment && symbol.kind !== "environment") ||
            (commandContext && symbol.kind !== "command")
          )
            continue;
          const previous = candidates.get(symbol.name);
          if (!previous)
            candidates.set(symbol.name, { name: symbol.name, project: symbol });
          else if (
            previous.project &&
            previous.project.signature !== symbol.signature
          )
            previous.project = {
              ...previous.project,
              signature: environment
                ? `\\begin{${symbol.name}}`
                : `\\${symbol.name}`,
              requiredArguments: null,
            };
        }
      if (commandContext)
        for (const name of commands) {
          const candidate = candidates.get(name);
          if (candidate) candidate.builtin = true;
          else candidates.set(name, { name, builtin: true });
        }
      for (const item of serverItems.slice(0, 1000)) {
        const name = commandContext
          ? item.label.replace(/^\\/, "")
          : item.label;
        if (!name) continue;
        const candidate = candidates.get(name);
        if (candidate) candidate.remote ??= item;
        else candidates.set(name, { name, remote: item });
      }
      const labels = snippetLabels();
      const partial = projectItems?.partial ?? false;
      const partialDetail = partial ? " · " + partialLabel() : "";
      const builtinDetail = t(language(), "completionBuiltin");
      const userDefinedDetail = t(language(), "completionUserDefined");
      const options: Completion[] = [...candidates.values()].map(
        (candidate) => {
          const filter = commandContext
            ? candidate.remote?.filterText?.replace(/^\\/, "")
            : candidate.remote?.filterText;
          const detail = candidate.project
            ? boundedCompletionText(
                candidate.project.signature + " · " + candidate.project.source,
                120,
              ) + partialDetail
            : boundedCompletionText(candidate.remote?.detail, 120)
                .replace(/\s+/g, " ")
                .replace(
                  /(^|, )(built-in|user-defined)$/,
                  (_, prefix: string, origin: string) =>
                    prefix + (origin === "built-in" ? builtinDetail : userDefinedDetail),
                );
          return {
            label: filter || candidate.name,
            displayLabel: commandContext
              ? `\\${candidate.name}`
              : candidate.name,
            detail: detail || undefined,
            info: completionInformation({
              name: candidate.name,
              command: commandContext,
              project: candidate.project,
              remote: candidate.remote,
              partial,
              language,
            }),
            type: candidate.project
              ? "function"
              : candidate.builtin
                ? "keyword"
                : "variable",
            apply: applyCandidate(
              candidate,
              commandContext,
              environment,
              envMatch?.[1] === "begin",
              labels,
            ),
          };
        },
      );
      return { from, options };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
