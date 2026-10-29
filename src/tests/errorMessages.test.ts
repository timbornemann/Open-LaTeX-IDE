import { describe, expect, it } from "vitest";
import { displayAppError, displayErrorCode } from "../errorMessages";

describe("native error presentation", () => {
  it("uses a stable localized message instead of raw English host detail", () => {
    expect(
      displayAppError(
        {
          code: "ZOTERO_UNAVAILABLE",
          localizationKey: "zoteroUnavailable",
          detail: "connection timed out",
          retryable: true,
        },
        "de",
      ),
    ).toContain("Zotero ist nicht erreichbar");
    expect(
      displayAppError(
        {
          code: "ZOTERO_UNAVAILABLE",
          localizationKey: "zoteroUnavailable",
          detail: "connection timed out",
          retryable: true,
        },
        "de",
      ),
    ).not.toContain("connection timed out");
  });

  it("keeps unknown implementation details out of the primary toast", () => {
    expect(displayAppError(new Error("No HTTP headers"), "de")).toBe(
      "Aktion fehlgeschlagen",
    );
  });

  it("localizes the MiKTeX Perl dependency and next action", () => {
    expect(displayErrorCode("MIKTEX_PERL_MISSING", "en")).toContain(
      "Install Perl",
    );
    expect(displayErrorCode("MIKTEX_PERL_MISSING", "de")).toContain(
      "perl.exe",
    );
    expect(displayErrorCode("MIKTEX_PERL_MISSING", "de")).toContain(
      "Versuche den PDF-Build erneut",
    );
  });

  it("localizes stale and unavailable package batch actions", () => {
    expect(displayErrorCode("PACKAGE_ACTION_STALE", "en")).toContain("source files");
    expect(displayErrorCode("PACKAGE_ACTION_STALE", "de")).toContain("Quelldateien");
    expect(displayErrorCode("PACKAGE_INSTALL_IN_PROGRESS", "en")).toContain("already running");
    expect(displayErrorCode("PACKAGE_SCAN_FAILED", "de")).toContain("Quelldateien");
    expect(displayErrorCode("PACKAGE_INSTALL_DENIED", "en")).toContain("Review the package proposal");
  });

  it("gives localized next steps for bounded SyncTeX and formatting failures", () => {
    const error = (code: string, detail?: string) => ({
      code,
      localizationKey: "operationFailed",
      retryable: true,
      detail,
    });
    expect(
      displayAppError(error("SYNCTEX_TIMEOUT", "raw timeout"), "de"),
    ).toContain("TeX-Werkzeuge");
    expect(
      displayAppError(error("SYNCTEX_OUTPUT_LIMIT"), "en"),
    ).toContain("too much output");
    expect(
      displayAppError(error("FORMAT_TIMEOUT"), "en"),
    ).toContain("latexindent");
    expect(
      displayAppError(error("FORMAT_OUTPUT_LIMIT"), "de"),
    ).toContain("latexindent");
    expect(
      displayAppError(error("FORMAT_INPUT_LIMIT"), "en"),
    ).toContain("smaller file or selection");
  });
});
