import { describe, expect, it } from "vitest";
import { diagnosticSeverityLabel } from "../i18n";
import {
  normalizeBuildDiagnostics,
  normalizeLspDiagnostics,
} from "../diagnostics";

describe("native diagnostic boundary", () => {
  it("localizes severity labels without changing diagnostic messages", () => {
    expect(diagnosticSeverityLabel("en", "error")).toBe("Error");
    expect(diagnosticSeverityLabel("de", "error")).toBe("Fehler");
    expect(diagnosticSeverityLabel("en", "warning")).toBe("Warning");
    expect(diagnosticSeverityLabel("de", "warning")).toBe("Warnung");
    expect(diagnosticSeverityLabel("en", "information")).toBe("Information");
    expect(diagnosticSeverityLabel("de", "information")).toBe("Information");
  });
  it("rejects the old service shape without crashing or mislabeling its location", () => {
    const result = normalizeBuildDiagnostics([
      {
        source: "latexmk",
        file: "main.tex",
        line: 3,
        severity: "error",
        message: "Undefined control sequence",
      },
    ]);
    expect(result).toEqual({ diagnostics: [], rejected: 1 });
  });

  it("accepts workspace-relative build diagnostics with zero-based ranges", () => {
    const result = normalizeBuildDiagnostics([
      {
        source: "latexmk",
        uri: "chapters/intro.tex",
        range: { startLine: 2, startColumn: 0, endLine: 2, endColumn: 1 },
        severity: "error",
        message: "Undefined control sequence",
      },
    ]);
    expect(result.rejected).toBe(0);
    expect(result.diagnostics[0].range?.startLine).toBe(2);
  });

  it("converts raw LSP diagnostics and rejects unsafe paths", () => {
    const raw = [
      {
        range: {
          start: { line: 1, character: 4 },
          end: { line: 1, character: 8 },
        },
        severity: 2,
        message: "Spelling",
        code: "MORFOLOGIK_RULE_EN_US",
      },
    ];
    expect(
      normalizeLspDiagnostics("ltex", "main.tex", raw).diagnostics[0],
    ).toMatchObject({
      source: "ltex",
      uri: "main.tex",
      severity: "warning",
      range: { startLine: 1, startColumn: 4 },
      lspCode: "MORFOLOGIK_RULE_EN_US",
    });
    expect(
      normalizeLspDiagnostics("ltex", "file:///outside/main.tex", raw).rejected,
    ).toBe(1);
  });
});
