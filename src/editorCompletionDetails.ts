import type { Completion } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import type { ProjectCompletionSymbol } from "./bridge";
import { t, type Key, type Language } from "./i18n";
import { latexArguments } from "./latexCompletionCatalog";
import {
  boundedCompletionText,
  completionDocumentation,
  type LspCompletion,
} from "./lspCompletion";

// These examples also apply when TexLab provides the corresponding command.
const commandExamples: Record<string, readonly [Key, string]> = {
  begin: ["latexBegin", "\\begin{itemize}\n  \\item Text\n\\end{itemize}"],
  end: ["latexEnd", "\\end{itemize}"],
  section: ["latexSection", "\\section{Method}"],
  subsection: ["latexSubsection", "\\subsection{Sensor}"],
  subsubsection: ["latexSubsubsection", "\\subsubsection{Scan}"],
  chapter: ["latexChapter", "\\chapter{Result}"],
  label: ["latexLabel", "\\label{sec:method}"],
  ref: ["latexRef", "\\ref{sec:method}"],
  pageref: ["latexPageref", "\\pageref{sec:method}"],
  eqref: ["latexEqref", "\\eqref{eq:model}"],
  cite: ["latexCite", "\\cite{miller2024}"],
  textbf: ["latexTextbf", "\\textbf{Text}"],
  textit: ["latexTextit", "\\textit{Text}"],
  emph: ["latexEmph", "\\emph{Text}"],
  includegraphics: ["latexIncludegraphics", "\\includegraphics[width=.8\\linewidth]{plot.pdf}"],
  frac: ["latexFrac", "$\\frac{1}{2}$"],
  sqrt: ["latexSqrt", "$\\sqrt[3]{8}$"],
  sum: ["latexSum", "$\\sum_{i=1}^{n} x_i$"],
  int: ["latexInt", "$\\int_0^1 x\\,dx$"],
  alpha: ["latexAlpha", "$\\alpha$"],
  beta: ["latexBeta", "$\\beta$"],
  gamma: ["latexGamma", "$\\gamma$"],
  documentclass: ["latexDocumentclass", "\\documentclass[11pt]{article}"],
  usepackage: ["latexUsepackage", "\\usepackage{graphicx}"],
  input: ["latexInput", "\\input{sections/method.tex}"],
  include: ["latexInclude", "\\include{chapters/method}"],
  caption: ["latexCaption", "\\caption{Diagramm}"],
  item: ["latexItem", "\\item Text"],
  footnote: ["latexFootnote", "\\footnote{Text}"],
  newcommand: ["latexNewcommand", "\\newcommand{\\strong}[1]{\\textbf{#1}}"],
  renewcommand: ["latexRenewcommand", "\\renewcommand{\\figurename}{Fig.}"],
  addbibresource: ["latexAddbibresource", "\\addbibresource{references.bib}"],
  printbibliography: ["latexPrintbibliography", "\\printbibliography"],
  bibliography: ["latexBibliography", "\\bibliography{references}"],
};

export function completionInformation({
  name,
  command,
  project,
  remote,
  partial,
  language,
}: {
  name: string;
  command: boolean;
  project?: ProjectCompletionSymbol;
  remote?: LspCompletion;
  partial: boolean;
  language: () => Language;
}): Completion["info"] {
  const knownCommand = command && !project && remote?.detail !== "user-defined";
  const example = knownCommand && Object.hasOwn(commandExamples, name) ? commandExamples[name] : undefined;
  const signature = knownCommand && !example ? latexArguments(name) : undefined;
  if (!example && !signature?.length && !project && !remote?.documentation) return undefined;
  return () => {
    const documentation = completionDocumentation(remote);
    if (!example && !signature?.length && !project && !documentation) return null;
    const locale = language();
    const panel = document.createElement("div");
    panel.className = "cm-completion-details";

    const paragraph = (text: string) => {
      const body = document.createElement("p");
      body.textContent = text;
      panel.append(body);
    };
    const codeBlock = (label: Key, value: string) => {
      const caption = document.createElement("small");
      caption.textContent = t(locale, label);
      const code = document.createElement("pre");
      code.textContent = value;
      const field = document.createElement("div");
      field.append(caption, code);
      panel.append(field);
    };
    if (project) {
      codeBlock("completionSyntax", boundedCompletionText(project.signature, 240));
      codeBlock("completionSource", boundedCompletionText(project.source, 320));
      if (partial) {
        const note = document.createElement("small");
        note.textContent = t(locale, "completionPartial");
        panel.append(note);
      }
    } else if (example) {
      paragraph(t(locale, example[0]));
      codeBlock("completionExample", example[1]);
    } else if (signature?.length) {
      const slots = signature.map(({ kind, label }) => {
        const argument = t(locale, label);
        return kind === "required" ? `{${argument}}` : `[${argument}]`;
      });
      codeBlock("completionSyntax", "\\" + name + slots.join(""));
    }
    if (documentation) paragraph(documentation);
    return panel;
  };
}

export const editorCompletionDetailsTheme = EditorView.theme({
  ".cm-tooltip.cm-completionInfo": {
    padding: "var(--space-2) var(--space-3)",
    borderRadius: "var(--radius)",
  },
  ".cm-completion-details": {
    display: "grid",
    gap: "var(--space-2)",
    maxWidth: "42ch",
    maxHeight: "min(16rem, 35vh)",
    overflow: "auto",
    overflowWrap: "anywhere",
    fontSize: "var(--type-ui)",
    lineHeight: "var(--line-ui)",
  },
  ".cm-completion-details p": { margin: "0", whiteSpace: "pre-wrap" },
  ".cm-completion-details small": {
    color: "var(--textMuted)",
    fontSize: "var(--type-metadata)",
  },
  ".cm-completion-details pre": {
    margin: "0",
    padding: "var(--space-1) var(--space-2)",
    borderRadius: "var(--radius)",
    backgroundColor: "var(--surface)",
    fontFamily: "var(--font-mono)",
    whiteSpace: "pre-wrap",
  },
});
