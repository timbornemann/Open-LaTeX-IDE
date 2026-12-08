export function sourceLanguage(path: string): "latex" | "bibtex" | undefined {
  if (/\.bib$/i.test(path)) return "bibtex";
  if (/\.(?:tex|ltx|sty|cls|tikz)$/i.test(path)) return "latex";
}
