import type { Text } from "@codemirror/state";

export type LspRange = {
  start: { line: number; character: number };
  end: { line: number; character: number };
};
export type LspCompletion = {
  label: string;
  filterText?: string;
  detail?: string;
  documentation?: string | { kind: "markdown" | "plaintext"; value: string };
  insertText?: string;
  insertTextFormat?: 1 | 2;
  textEdit?: {
    newText: string;
    range?: LspRange;
    insert?: LspRange;
    replace?: LspRange;
  };
};

export function boundedCompletionText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const text = value.slice(0, limit).trim();
  return text && value.length > limit ? text + "…" : text;
}

export function completionDocumentation(item?: LspCompletion): string {
  const documentation = item?.documentation;
  if (typeof documentation === "string")
    return boundedCompletionText(documentation, 800);
  if (documentation?.kind !== "markdown" && documentation?.kind !== "plaintext")
    return "";
  const text = boundedCompletionText(documentation.value, 800);
  // TexLab sometimes sends a Markdown image with an embedded PNG instead of text.
  return documentation.kind === "markdown" && /^!\[[^\]\n]*\]\(data:image\//i.test(text)
    ? ""
    : text;
}

// Translate the common LSP tab-stop subset to CodeMirror's active snippets.
// Unknown or nested constructs fall back to the existing plain-text insertion.
export function completionSnippet(item: LspCompletion): string | null {
  if (item.insertTextFormat !== 2) return null;
  const source = item.textEdit?.newText ?? item.insertText ?? item.label;
  let result = "";
  const literal = (text: string) => {
    // CodeMirror unescapes braces, so preserve a literal TeX backslash before one.
    result += text.replace(/\\([{}])/g, "\\\\$1").replace(/([#$])\{/g, "$1\\{");
  };
  let pending = "";
  const flush = () => {
    literal(pending);
    pending = "";
  };
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    if (
      ch === "\\" &&
      i + 1 < source.length &&
      "$\\}".includes(source[i + 1])
    ) {
      pending += source[i + 1];
      i += 2;
      continue;
    }
    if (ch !== "$") {
      pending += ch;
      i++;
      continue;
    }
    const rest = source.slice(i);
    const match = /^\$(\d+)|^\$\{(\d+)(?::([^{}]*?)|\|([^{}]*?)\|)?\}/.exec(
      rest,
    );
    if (!match) return null;
    const number = match[1] ?? match[2];
    const value =
      match[3] ?? (match[4] === undefined ? "" : match[4].split(",")[0]);
    if (value.includes("\n") || /[{}]/.test(value)) return null;
    flush();
    result += `\${${number}${value ? `:${value}` : ""}}`;
    i += match[0].length;
  }
  flush();
  return result;
}

function offset(
  doc: Text,
  location: { line: number; character: number },
): number | null {
  if (
    !Number.isInteger(location.line) ||
    !Number.isInteger(location.character) ||
    location.line < 0 ||
    location.character < 0 ||
    location.line >= doc.lines
  )
    return null;
  const line = doc.line(location.line + 1);
  return location.character <= line.length
    ? line.from + location.character
    : null;
}

export function completionRange(
  doc: Text,
  item: LspCompletion,
  fallbackFrom: number,
  fallbackTo: number,
): { from: number; to: number } {
  const range =
    item.textEdit?.replace ?? item.textEdit?.range ?? item.textEdit?.insert;
  if (!range) return { from: fallbackFrom, to: fallbackTo };
  const from = offset(doc, range.start);
  const to = offset(doc, range.end);
  return from !== null && to !== null && from <= to
    ? { from, to }
    : { from: fallbackFrom, to: fallbackTo };
}

export function completionText(item: LspCompletion): {
  text: string;
  selection?: { from: number; to: number };
} {
  const source = item.textEdit?.newText ?? item.insertText ?? item.label;
  if (item.insertTextFormat !== 2) return { text: source };
  const pattern =
    /\\\$|\$\{(\d+):([^}]*)\}|\$\{(\d+)\|([^}]*)\|\}|\$\{(\d+)\}|\$(\d+)/g;
  let text = "";
  let cursor = 0;
  let selection: { from: number; to: number; index: number } | undefined;
  for (const match of source.matchAll(pattern)) {
    text += source.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    if (match[0] === "\\$") {
      text += "$";
      continue;
    }
    const index = Number(match[1] ?? match[3] ?? match[5] ?? match[6]);
    const value = match[2] ?? (match[4] ? match[4].split(",")[0] : "");
    const from = text.length;
    text += value;
    if (
      !selection ||
      (index > 0 && (selection.index === 0 || index < selection.index))
    )
      selection = { index, from, to: text.length };
  }
  text += source.slice(cursor);
  return {
    text,
    selection: selection
      ? { from: selection.from, to: selection.to }
      : undefined,
  };
}
