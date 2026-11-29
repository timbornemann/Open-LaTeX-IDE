import type { PdfEngine, ProjectConfig } from "./bridge";

export const pdfEngineLabels: Record<PdfEngine, string> = {
  pdflatex: "pdfLaTeX",
  xelatex: "XeLaTeX",
  lualatex: "LuaLaTeX",
};

export function usesAutomaticPdfEngine(config: ProjectConfig): boolean {
  return (
    config.pdfProfile.kind === "latexmk" &&
    (config.pdfEngineMode === "auto" ||
      (config.pdfEngineMode === undefined && config.pdfProfile.engine === "pdflatex"))
  );
}
