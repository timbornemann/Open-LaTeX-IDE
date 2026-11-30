import { asAppError } from "./bridge";
import { t, type Key, type Language } from "./i18n";

const codeMessages: Record<string, Key> = {
  MAIN_DOCUMENT_REQUIRED: "mainRequired",
  MAIN_DOCUMENT_INVALID: "mainDocumentInvalid",
  ZOTERO_UNAVAILABLE: "zoteroUnavailableDetail",
  ZOTERO_API_DISABLED: "zoteroApiDisabled",
  ZOTERO_INVALID_RESPONSE: "zoteroUnavailableDetail",
  ZOTERO_INVALID_QUERY: "zoteroQueryTooLong",
  ZOTERO_SOURCE_CHANGED: "zoteroSourceChanged",
  ZOTERO_SOURCE_UNSAVED: "saveBeforeCitation",
  ZOTERO_BIB_UNSAVED: "zoteroSaveBibliography",
  ZOTERO_BIB_EXISTS: "zoteroBibliographyExists",
  ZOTERO_BIB_MISSING: "zoteroBibliographyMissing",
  ZOTERO_BIBLIOGRAPHY_INVALID: "zoteroBibliographyInvalid",
  ZOTERO_CITATION_INVALID: "zoteroSourceChanged",
  ZOTERO_KEY_INVALID: "zoteroInvalidCitationKey",
  ZOTERO_PREVIEW_STALE: "staleReview",
  NO_TEX_DISTRIBUTION: "setupTexDetail",
  MIKTEX_PERL_MISSING: "miktexPerlMissing",
  PROJECT_UNTRUSTED: "trustDetail",
  LSP_UNAVAILABLE: "serviceUnavailable",
  UPDATE_NOT_CONFIGURED: "updateUnconfigured",
  UPDATE_FAILED: "updateOffline",
  UPDATE_INSTALL_FAILED: "updateInstallFailed",
  UPDATE_RESOURCES_BUSY: "updateResourcesBusy",
  UPDATE_SIGNATURE_INVALID: "updateSignatureInvalid",
  UPDATE_WINDOWS_OPEN: "updateWindowsOpen",
  SYNCTEX_FAILED: "syncUnavailable",
  SYNCTEX_TIMEOUT: "syncTimedOut",
  SYNCTEX_OUTPUT_LIMIT: "syncOutputLimit",
  FORMAT_FAILED: "formatFailed",
  FORMAT_PERL_MISSING: "formatPerlMissing",
  FORMAT_PERL_MODULE_MISSING: "formatPerlModuleMissing",
  FORMAT_TIMEOUT: "formatTimedOut",
  FORMAT_OUTPUT_LIMIT: "formatOutputLimit",
  FORMAT_INPUT_LIMIT: "formatInputLimit",
  STALE_BUILD: "statusStale",
  EXTERNAL_CHANGE: "externalConflict",
  CONFIG_INVALID: "operationFailed",
  PRINT_UNAVAILABLE: "operationFailed",
  PACKAGE_POLICY_UNSAFE: "packagePolicyUnsafe",
  PACKAGE_INSTALL_CANCELED: "packageInstallCanceled",
  PACKAGE_INSTALL_FAILED: "packageInstallFailed",
  PACKAGE_INSTALL_DENIED: "packageInstallDenied",
  PACKAGE_INSTALL_IN_PROGRESS: "packageInstallInProgress",
  PACKAGE_SCAN_LIMIT: "packageScanLimit",
  PACKAGE_SCAN_FAILED: "packageScanFailed",
  PACKAGE_PROBE_FAILED: "packageProbeFailed",
  PACKAGE_INVALID: "packageInvalid",
  PACKAGE_INSTALL_LIMIT: "packageInstallLimit",
  PACKAGE_ACTION_STALE: "packageActionStale",
  RESUME_SAVE_FAILED: "resumeSaveFailed",
  RESUME_INVALID: "restoredProjectUnavailable",
  RESUME_UNAVAILABLE: "restoredProjectUnavailable",
};

/** Stable host codes are the primary user message; raw host details belong in logs. */
export function displayAppError(
  error: unknown,
  language: Language,
  fallback: Key = "operationFailed",
): string {
  const appError = asAppError(error);
  const key = codeMessages[appError.code] ?? fallback;
  if (appError.code === "FORMAT_PERL_MODULE_MISSING" && appError.detail &&
    /^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(appError.detail)) {
    const message = t(language, "formatPerlModuleNamed").replace("{module}", appError.detail);
    return `${message} (${appError.code})`;
  }
  return appError.code === "UNKNOWN"
    ? t(language, key)
    : `${t(language, key)} (${appError.code})`;
}

export function displayErrorCode(code: string, language: Language): string {
  return displayAppError(
    { code, localizationKey: "operationFailed", retryable: false },
    language,
  );
}
