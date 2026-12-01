import type { Key } from "./i18n";

export type LatexArgument = {
  kind: "required" | "optional";
  label: Key;
  path?: "tex" | "include" | "graphic" | "bib" | "bibliography" | "directory" | "file";
};

const required = (label: Key, path?: LatexArgument["path"]): LatexArgument => ({
  kind: "required", label, path,
});
const optional = (label: Key): LatexArgument => ({ kind: "optional", label });

const heading = [optional("completionShortTitle"), required("completionTitle")];
const text = [required("completionText")];
const key = [required("completionKey")];
const definition = [
  required("completionCommandName"),
  optional("completionParameterCount"),
  optional("completionDefaultArgument"),
  required("completionDefinition"),
];
const listingFile = [optional("completionListingOptions"), required("completionFile", "file")];
const importedFile = [
  required("completionDirectory", "directory"),
  required("completionLatexFile", "tex"),
];
const releaseDate = optional("completionReleaseDate");

const signatures: Readonly<Record<string, readonly LatexArgument[]>> = {
  begin: [required("completionEnvironment")],
  end: [required("completionEnvironment")],
  part: heading,
  chapter: heading,
  section: heading,
  subsection: heading,
  subsubsection: heading,
  paragraph: heading,
  subparagraph: heading,
  label: key,
  ref: key,
  pageref: key,
  eqref: key,
  cite: [optional("completionCitationNote"), required("completionKey")],
  textbf: text,
  textit: text,
  texttt: text,
  textsf: text,
  textrm: text,
  textsc: text,
  emph: text,
  underline: text,
  includegraphics: [optional("completionGraphicOptions"), required("completionGraphicFile", "graphic")],
  frac: [required("completionNumerator"), required("completionDenominator")],
  dfrac: [required("completionNumerator"), required("completionDenominator")],
  tfrac: [required("completionNumerator"), required("completionDenominator")],
  sqrt: [optional("completionRootIndex"), required("completionMathExpression")],
  sum: [],
  int: [],
  alpha: [],
  beta: [],
  gamma: [],
  documentclass: [optional("completionClassOptions"), required("completionClassName"), releaseDate],
  usepackage: [optional("completionPackageOptions"), required("completionPackageNames"), releaseDate],
  input: [required("completionLatexFile", "tex")],
  include: [required("completionLatexFile", "include")],
  import: importedFile,
  subimport: importedFile,
  lstinputlisting: listingFile,
  inputminted: [
    optional("completionListingOptions"),
    required("completionListingLanguage"),
    required("completionFile", "file"),
  ],
  verbatiminput: [required("completionFile", "file")],
  VerbatimInput: listingFile,
  caption: [optional("completionShortCaption"), required("completionCaption")],
  item: [optional("completionListLabel")],
  footnote: [optional("completionFootnoteNumber"), required("completionText")],
  newcommand: definition,
  renewcommand: definition,
  addbibresource: [
    optional("completionBibliographyOptions"),
    required("completionBibliographyFile", "bib"),
  ],
  printbibliography: [optional("completionBibliographyOptions")],
  bibliography: [required("completionBibliographyNames", "bibliography")],
  bibliographystyle: [required("completionBibliographyStyle")],
  href: [required("completionUrl"), required("completionLinkText")],
  url: [required("completionUrl")],
  textcolor: [optional("completionColorModel"), required("completionColor"), required("completionText")],
  color: [optional("completionColorModel"), required("completionColor")],
  newline: [],
  newpage: [],
  clearpage: [],
  tableofcontents: [],
};

export const latexCompletionCommands: readonly string[] = Object.keys(signatures);

export function latexArguments(name: string): readonly LatexArgument[] | undefined {
  return Object.hasOwn(signatures, name) ? signatures[name] : undefined;
}
