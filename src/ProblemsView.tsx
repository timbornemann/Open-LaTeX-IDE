import { useMemo, useRef, useState } from "react";
import { CircleAlert, Copy, Info, TriangleAlert } from "lucide-react";
import type { Diagnostic } from "./bridge";
import { diagnosticSeverityLabel, t, type Language } from "./i18n";
import { Button, IconButton, Notice, Select, TextField } from "./ui";

const sourceLabels: Record<Diagnostic["source"], string> = {
  latexmk: "latexmk",
  make4ht: "make4ht",
  texlab: "TexLab",
  ltex: "LTeX+",
};
const severities = ["error", "warning", "information"] as const;
const severityIcons = {
  error: CircleAlert,
  warning: TriangleAlert,
  information: Info,
};

type Sort = "severity" | "file" | "source";
type Problem = {
  diagnostic: Diagnostic;
  key: string;
  severity: string;
  source: string;
  target?: string;
  path?: string;
  line?: number;
  column?: number;
  location?: string;
  code?: string;
};

function problemRows(diagnostics: Diagnostic[], language: Language): Problem[] {
  const occurrences = new Map<string, number>();
  return diagnostics.map((diagnostic) => {
    const { uri, range, externalLocation, source, severity, lspCode, buildTarget } =
      diagnostic;
    const path = uri ?? externalLocation?.path;
    const line = range ? range.startLine + 1 : externalLocation?.line;
    const column = range && !buildTarget && (source === "texlab" || source === "ltex")
      ? range.startColumn + 1
      : undefined;
    const location = path && line !== undefined
      ? `${path}:${line}${column === undefined ? "" : `:${column}`}`
      : path;
    const identity = JSON.stringify([
      source, buildTarget, uri, range, externalLocation, severity, lspCode, diagnostic.message,
    ]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return {
      diagnostic,
      key: `${identity}:${occurrence}`,
      severity: diagnosticSeverityLabel(language, severity),
      source: sourceLabels[source],
      target: buildTarget?.toUpperCase(),
      path,
      line,
      column,
      location,
      code: lspCode === undefined
        ? undefined
        : t(language, "problemCode").replace("{code}", String(lspCode)),
    };
  });
}

function compareProblems(left: Problem, right: Problem, sort: Sort, collator: Intl.Collator) {
  const severity = severities.indexOf(left.diagnostic.severity)
    - severities.indexOf(right.diagnostic.severity);
  const source = collator.compare(left.source, right.source);
  const missing = Number.MAX_SAFE_INTEGER;
  const file = Number(!left.path) - Number(!right.path)
    || collator.compare(left.path ?? "", right.path ?? "")
    || (left.line ?? missing) - (right.line ?? missing)
    || (left.column ?? missing) - (right.column ?? missing);
  if (sort === "file") return file || severity || source;
  if (sort === "source") return source || severity || file;
  return severity || file || source;
}

function problemText(problem: Problem) {
  const details = [
    problem.severity,
    problem.source,
    problem.target,
    problem.location,
    problem.code,
  ].filter(Boolean);
  return `${details.join(" · ")}\n${problem.diagnostic.message}`;
}

function copyUsingSelection(text: string) {
  const previousFocus = document.activeElement;
  const field = document.createElement("textarea");
  field.className = "clipboard-selection";
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.setAttribute("aria-hidden", "true");
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand?.("copy")) throw new Error("Clipboard write failed");
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }
}

export function ProblemsView({
  diagnostics,
  language,
  onNavigate,
}: {
  diagnostics: Diagnostic[];
  language: Language;
  onNavigate: (diagnostic: Diagnostic) => void;
}) {
  const [search, setSearch] = useState("");
  const [severity, setSeverity] = useState<Diagnostic["severity"] | "all">("all");
  const [source, setSource] = useState<Diagnostic["source"] | "all">("all");
  const [sort, setSort] = useState<Sort>("severity");
  const [copyState, setCopyState] = useState<"ready" | "copying" | "copied" | "failed">(
    "ready",
  );
  const copyPending = useRef(false);
  const sorted = useMemo(() => {
    const collator = new Intl.Collator(language, { numeric: true });
    return problemRows(diagnostics, language).sort((left, right) =>
      compareProblems(left, right, sort, collator),
    );
  }, [diagnostics, language, sort]);
  const terms = search.trim().toLocaleLowerCase(language).split(/\s+/).filter(Boolean);
  const filtered = severity !== "all" || source !== "all" || terms.length > 0;
  const visible = sorted.filter((problem) => {
    const diagnostic = problem.diagnostic;
    if (severity !== "all" && diagnostic.severity !== severity) return false;
    if (source !== "all" && diagnostic.source !== source) return false;
    if (!terms.length) return true;
    const searchable = problemText(problem).toLocaleLowerCase(language);
    return terms.every((term) => searchable.includes(term));
  });

  async function copy(problems: Problem[]) {
    if (copyPending.current) return;
    copyPending.current = true;
    setCopyState("copying");
    try {
      const text = problems.map(problemText).join("\n\n");
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          copyUsingSelection(text);
        }
      } else {
        copyUsingSelection(text);
      }
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    } finally {
      copyPending.current = false;
    }
  }

  if (!diagnostics.length)
    return <p className="problems-empty">{t(language, "diagnosticsEmpty")}</p>;

  return (
    <section aria-label={t(language, "problems")}>
      <div className="problems-toolbar">
        <TextField
          type="search"
          label={t(language, "problemSearch")}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Select
          label={t(language, "problemSeverity")}
          value={severity}
          options={[
            { value: "all", label: t(language, "problemAllSeverities") },
            ...severities.map((value) => ({
              value,
              label: diagnosticSeverityLabel(language, value),
            })),
          ]}
          onChange={setSeverity}
        />
        <Select
          label={t(language, "problemSource")}
          value={source}
          options={[
            { value: "all", label: t(language, "problemAllSources") },
            ...(Object.keys(sourceLabels) as Diagnostic["source"][]).map((value) => ({
              value,
              label: sourceLabels[value],
            })),
          ]}
          onChange={setSource}
        />
        <Select<Sort>
          label={t(language, "problemSort")}
          value={sort}
          options={[
            { value: "severity", label: t(language, "problemSeverity") },
            { value: "file", label: t(language, "problemFilePosition") },
            { value: "source", label: t(language, "problemSource") },
          ]}
          onChange={setSort}
        />
        <Button
          kind="quiet"
          type="button"
          disabled={!visible.length}
          aria-disabled={copyState === "copying" || undefined}
          onClick={() => void copy(visible)}
        >
          <Copy size={15} aria-hidden="true" /> {t(language, "problemCopyDisplayed")}
        </Button>
      </div>
      <div className="problems-feedback" role="status">
        {filtered && (
          <span>
            {t(language, "problemResultCount")
              .replace("{shown}", String(visible.length))
              .replace("{total}", String(diagnostics.length))}
          </span>
        )}
        {copyState === "copied" && <span>{t(language, "problemCopied")}</span>}
      </div>
      {copyState === "failed" && <Notice kind="error">{t(language, "problemCopyFailed")}</Notice>}
      {visible.length === 0 ? (
        <div className="problems-empty">
          {t(language, "problemNoMatches")}{" "}
          <Button
            kind="quiet"
            type="button"
            onClick={() => {
              setSearch("");
              setSeverity("all");
              setSource("all");
            }}
          >
            {t(language, "problemClearFilters")}
          </Button>
        </div>
      ) : (
        <ul className="problem-list" role="list">
          {visible.map((problem) => {
            const diagnostic = problem.diagnostic;
            const SeverityIcon = severityIcons[diagnostic.severity];
            const details = (
              <>
                <span className="problem-meta">
                  <span className={`problem-severity severity-${diagnostic.severity}`}>
                    <SeverityIcon size={15} aria-hidden="true" /> {problem.severity}
                  </span>
                  <span>{problem.source}</span>
                  {problem.target && <span>{problem.target}</span>}
                  <span className="problem-location">
                    {problem.location ?? t(language, "problemNoLocation")}
                  </span>
                  {problem.code && <span>{problem.code}</span>}
                </span>
                <span className="problem-message">{diagnostic.message}</span>
              </>
            );
            return (
              <li className="problem-row" key={problem.key}>
                {diagnostic.uri ? (
                  <Button
                    kind="quiet"
                    type="button"
                    className="problem-body"
                    onClick={(event) => {
                      const selection = window.getSelection();
                      if (
                        event.detail > 0 && selection && !selection.isCollapsed &&
                        event.currentTarget.contains(selection.anchorNode)
                      ) return;
                      onNavigate(diagnostic);
                    }}
                  >
                    {details}
                  </Button>
                ) : (
                  <div className="problem-body">{details}</div>
                )}
                <IconButton
                  icon={<Copy size={15} aria-hidden="true" />}
                  label={t(language, "problemCopy")}
                  aria-disabled={copyState === "copying" || undefined}
                  onClick={() => void copy([problem])}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
