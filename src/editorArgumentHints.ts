import { Facet, MapMode, Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type TooltipView } from "@codemirror/view";
import { t, type Language } from "./i18n";
import { latexArguments, type LatexArgument } from "./latexCompletionCatalog";

const lookBehind = 16_384;
const lookAhead = 4_096;
const maxDepth = 64;
const verbatimEnvironments = new Set(["verbatim", "verbatim*", "Verbatim", "Verbatim*", "lstlisting", "minted", "comment"]);

type CommandSignature = {
  name: string;
  commandStart: number;
  requiredArguments: number | null;
  signature: string;
};

export const rememberLatexCommandSignature = StateEffect.define<CommandSignature>();

function projectArguments({ name, signature, requiredArguments }: CommandSignature): LatexArgument[] {
  if (requiredArguments === null || !signature.startsWith("\\" + name)) return [];
  const suffix = signature.slice(name.length + 1);
  const slots = suffix.match(/\[optional\]|\{arg[1-9]\}/g) ?? [];
  if (slots.length > 9 || slots.join("") !== suffix ||
    slots.filter((slot) => slot.startsWith("{")).length !== requiredArguments) return [];
  return slots.map((slot) => ({
    kind: slot.startsWith("{") ? "required" : "optional",
    label: "completionArgument",
  }));
}

const projectSignatures = StateField.define<readonly { name: string; commandStart: number; arguments: readonly LatexArgument[] }[]>({
  create: () => [],
  update(signatures, transaction) {
    let updated = signatures;
    if (transaction.docChanged && updated.length) {
      updated = updated.flatMap((entry) => {
        const commandStart = transaction.changes.mapPos(entry.commandStart, 1, MapMode.TrackAfter);
        const text = "\\" + entry.name;
        if (commandStart === null ||
          transaction.newDoc.sliceString(commandStart, Math.min(transaction.newDoc.length, commandStart + text.length)) !== text) return [];
        return [{ ...entry, commandStart }];
      });
    }
    for (const effect of transaction.effects) {
      if (!effect.is(rememberLatexCommandSignature)) continue;
      const { name, commandStart } = effect.value;
      updated = [
        { name, commandStart, arguments: projectArguments(effect.value) },
        ...updated.filter((entry) => entry.commandStart !== commandStart).slice(0, 31),
      ];
    }
    return updated;
  },
});

export type LatexArgumentContext = {
  name: string;
  commandStart: number;
  from: number;
  to: number;
  kind: LatexArgument["kind"];
  index: number;
  argument: LatexArgument;
  signature: readonly LatexArgument[];
  slot: number;
  previousArguments: readonly string[];
};

type Invocation = {
  name: string;
  start: number;
  signature: readonly LatexArgument[];
  nextSlot: number;
  previousArguments: string[];
};

type ArgumentFrame = {
  invocation: Invocation;
  slot: number;
};

type Group = { open: "{" | "["; contentFrom: number; argument?: ArgumentFrame };

function takeArgument(invocation: Invocation, kind: LatexArgument["kind"]): ArgumentFrame | undefined {
  let slot = invocation.nextSlot;
  if (kind === "required") {
    while (invocation.signature[slot]?.kind === "optional") slot++;
  }
  if (invocation.signature[slot]?.kind !== kind) return undefined;
  invocation.nextSlot = slot + 1;
  return { invocation, slot };
}

function endOfLine(text: string, start: number) {
  const lineEnd = text.indexOf("\n", start);
  return lineEnd === -1 ? text.length : lineEnd;
}

function inlineVerbatimEnd(text: string, start: number, name: string) {
  const delimiter = text[start];
  const lineEnd = endOfLine(text, start);
  const canFindDelimiter = delimiter && !/\s/.test(delimiter) &&
    (name === "verb" || (name === "lstinline" && delimiter !== "["));
  const close = canFindDelimiter ? text.indexOf(delimiter, start + 1) : -1;
  return close >= 0 && close < lineEnd
    ? { end: close + 1, closed: true }
    : { end: lineEnd, closed: false };
}

function endOfVerbatimEnvironment(text: string, start: number, name: string) {
  start = endOfLine(text, start) + 1;
  const marker = `\\end{${name}}`;
  while (start < text.length) {
    const end = endOfLine(text, start);
    while (start < end && /[ \t]/.test(text[start])) start++;
    if (text.startsWith(marker, start)) return start + marker.length;
    start = end + 1;
  }
  return text.length + 1;
}

export function latexArgumentContext(state: EditorState, pos: number): LatexArgumentContext | null {
  const min = Math.max(0, pos - lookBehind);
  const firstLine = state.doc.lineAt(min);
  // Start at a full line so a partial comment or escaped token cannot look like TeX.
  const base = firstLine.from === min ? min : firstLine.to + 1;
  if (base >= pos) return null;
  const max = Math.min(state.doc.length, pos + lookAhead);
  const text = state.doc.sliceString(base, max);
  const caret = pos - base;
  const known = state.field(projectSignatures, false);
  const groups: Group[] = [];
  let pending: Invocation | undefined;
  let selected: Group | undefined;
  let result: LatexArgumentContext | undefined;
  let index = 0;
  while (index <= text.length) {
    if (index >= caret && !result) {
      for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex--) {
        if (!groups[groupIndex].argument) continue;
        selected = groups[groupIndex];
        break;
      }
      if (!selected?.argument) return null;
      const { invocation, slot } = selected.argument;
      const argument = invocation.signature[slot];
      result = {
        name: invocation.name,
        commandStart: invocation.start + base,
        from: selected.contentFrom + base,
        to: Math.min(max, state.doc.lineAt(pos).to),
        kind: argument.kind,
        index: invocation.signature.slice(0, slot).filter(({ kind }) => kind === argument.kind).length,
        argument,
        signature: invocation.signature,
        slot,
        previousArguments: [...invocation.previousArguments],
      };
    }
    if (index === text.length) break;
    const char = text[index];
    if (char === "%") {
      const end = endOfLine(text, index);
      if (!result && caret <= end) return null;
      index = end + 1;
      continue;
    }
    if (char === "\\") {
      const commandStart = index;
      index++;
      const nameStart = index;
      while (/[A-Za-z@]/.test(text[index] ?? "")) index++;
      if (nameStart === index) {
        pending = undefined;
        index = Math.min(text.length, index + 1);
        continue;
      }
      const name = text.slice(nameStart, index);
      if (text[index] === "*") index++;
      if (name === "verb" || name === "lstinline" || name === "mintinline") {
        const { end, closed } = inlineVerbatimEnd(text, index, name);
        if (!result && (caret < end || (caret === end && !closed))) return null;
        pending = undefined;
        index = Math.max(index, end);
        continue;
      }
      const signature = known?.find((entry) => entry.name === name && entry.commandStart === base + commandStart)?.arguments ??
        latexArguments(text.slice(nameStart, index)) ?? latexArguments(name);
      pending = signature?.length ? { name: text.slice(nameStart, index), start: commandStart, signature, nextSlot: 0, previousArguments: [] } : undefined;
      continue;
    }
    if (char === "{" || char === "[") {
      const argument = pending ? takeArgument(pending, char === "{" ? "required" : "optional") : undefined;
      if (char === "{" || argument || groups.at(-1)?.open === "[") {
        if (groups.length >= maxDepth) break;
        groups.push({ open: char, contentFrom: index + 1, argument });
      }
      pending = undefined;
    } else if ((char === "}" && groups.at(-1)?.open === "{") ||
      (char === "]" && groups.at(-1)?.open === "[")) {
      const group = groups.pop()!;
      if (group === selected && result) return { ...result, to: base + index };
      pending = group.argument?.invocation;
      if (group.argument && pending && group.open === "{") {
        const value = text.slice(group.contentFrom, index);
        pending.previousArguments.push(value);
        if (pending.name === "begin" && pending.previousArguments.length === 1 && verbatimEnvironments.has(value.trim())) {
          const end = endOfVerbatimEnvironment(text, index + 1, value.trim());
          if (!result && caret < end) return null;
          index = end;
          continue;
        }
      }
    } else if (!/\s/.test(char)) pending = undefined;
    index++;
  }
  return result ?? null;
}

const focusHint = StateEffect.define<boolean>();
const dismissHint = StateEffect.define<null>();
const hintVisibility = StateField.define({
  create: () => ({ focused: false, dismissed: false }),
  update(value, transaction) {
    const focus = transaction.effects.find((effect) => effect.is(focusHint));
    if (focus?.is(focusHint)) return { focused: focus.value, dismissed: false };
    if (transaction.effects.some((effect) => effect.is(dismissHint))) return { ...value, dismissed: true };
    return transaction.docChanged || transaction.selection ? { ...value, dismissed: false } : value;
  },
});

const hintLocale = Facet.define<Language, Language>({ combine: (values) => values[0] ?? "en" });
type RenderedHint = { position: number; name: string; active: number; slots: readonly string[] };
const argumentHint = Facet.define<RenderedHint | null, RenderedHint | null>({ combine: (values) => values[0] ?? null });

function createHint(view: EditorView): TooltipView {
  const dom = view.dom.ownerDocument.createElement("div");
  dom.className = "cm-argument-hint";
  dom.setAttribute("role", "status");
  dom.setAttribute("aria-atomic", "true");
  let previous: RenderedHint | null = null;
  function render(state: EditorState) {
    const hint = state.facet(argumentHint);
    if (!hint || hint === previous) return;
    if (hint.name === previous?.name && hint.active === previous.active &&
      hint.slots.length === previous.slots.length &&
      hint.slots.every((slot, index) => slot === previous?.slots[index])) return;
    previous = hint;
    dom.replaceChildren("\\" + hint.name);
    hint.slots.forEach((value, index) => {
      const slot = dom.ownerDocument.createElement(index === hint.active ? "strong" : "span");
      slot.textContent = value;
      if (index === hint.active) {
        slot.className = "cm-argument-hint-active";
        slot.setAttribute("aria-current", "true");
      }
      dom.append(slot);
    });
  }
  render(view.state);
  return { dom, update: (update) => render(update.state) };
}

const hintTheme = EditorView.theme({
  ".cm-tooltip.cm-argument-hint": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    maxWidth: "min(52ch, 70vw)",
    padding: "var(--space-1) var(--space-2)",
    borderRadius: "var(--radius)",
    backgroundColor: "var(--surfaceRaised)",
    border: "1px solid var(--border)",
    color: "var(--text)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--type-metadata)",
    lineHeight: "var(--line-ui)",
    pointerEvents: "none",
    overflowWrap: "anywhere",
  },
  ".cm-argument-hint-active": {
    backgroundColor: "var(--selection)",
    textDecoration: "underline",
    textDecorationColor: "var(--accent)",
    textUnderlineOffset: "0.15em",
  },
});

export function editorArgumentHints(language: Language): Extension {
  return [
    projectSignatures,
    hintVisibility,
    hintLocale.of(language),
    hintTheme,
    EditorView.focusChangeEffect.of((_, focused) => focusHint.of(focused)),
    argumentHint.compute(["doc", "selection", projectSignatures, hintVisibility, hintLocale], (state) => {
      const { focused, dismissed } = state.field(hintVisibility);
      if (!focused || dismissed) return null;
      const selection = state.selection.main;
      const argument = latexArgumentContext(state, selection.head);
      if (!argument || selection.from < argument.from || selection.to > argument.to) return null;
      const locale = state.facet(hintLocale);
      let required = 0;
      let optional = 0;
      const slots = argument.signature.map(({ label, kind }) => {
        const ordinal = kind === "required" ? ++required : ++optional;
        const description = t(locale, label) + (label === "completionArgument" ? ` ${ordinal}` : "");
        return kind === "required" ? `{${description}}` : `[${description}]`;
      });
      return { position: selection.head, name: argument.name, active: argument.slot, slots };
    }),
    showTooltip.compute([argumentHint], (state) => {
      const hint = state.facet(argumentHint);
      return hint ? { pos: hint.position, above: true, create: createHint } : null;
    }),
    Prec.lowest(keymap.of([{ key: "Escape", run: (view) => {
      if (!view.state.facet(argumentHint)) return false;
      view.dispatch({ effects: dismissHint.of(null) });
      return true;
    } }])),
  ];
}
