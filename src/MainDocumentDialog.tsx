import { useRef, useState } from "react";
import { displayAppError } from "./errorMessages";
import { t, type Language } from "./i18n";
import { Button, Dialog, Notice, Select } from "./ui";

export type MainDocumentOptions = {
  paths: readonly string[];
  candidates?: readonly string[];
  detectedPath?: string | null;
  loading?: boolean;
  partial?: boolean;
};

function documentChoices(options: MainDocumentOptions, current: string | null) {
  return [...new Set([
    ...(options.candidates ?? []),
    ...options.paths,
    options.detectedPath,
    current,
  ].filter((path): path is string => !!path))];
}

export function MainDocumentField({
  language, value, options, onChange, disabled,
}: {
  language: Language;
  value: string | null;
  options: MainDocumentOptions;
  onChange: (path: string | null) => void;
  disabled?: boolean;
}) {
  const automatic = options.detectedPath
    ? t(language, "mainDocumentAutomaticDetected").replace("{path}", options.detectedPath)
    : t(language, options.loading ? "mainDocumentAutomatic" : "mainDocumentAutomaticMissing");
  return (
    <Select
      label={t(language, "mainDocument")}
      value={value ?? ""}
      options={[
        { value: "", label: automatic },
        ...documentChoices(options, value).map((path) => ({ value: path, label: path })),
      ]}
      disabled={disabled}
      onChange={(path) => onChange(path || null)}
    />
  );
}

export function MainDocumentDialog({
  language, value, options, build = false, onClose, onChoose,
}: {
  language: Language;
  value: string | null;
  options: MainDocumentOptions;
  build?: boolean;
  onClose: () => void;
  onChoose: (path: string | null) => Promise<void>;
}) {
  const [selection, setSelection] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
  const choices = documentChoices(options, null);
  const validChoice = selection === null || choices.includes(selection);
  const canChoose = validChoice && (build ? selection !== null || !!options.detectedPath : value !== selection);

  function cancel() {
    if (!submitting.current) onClose();
  }

  async function choose() {
    if (submitting.current || !canChoose) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onChoose(selection);
    } catch (failure) {
      setError(displayAppError(failure, language));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t(language, "mainDocumentChoose")}
      onClose={cancel}
      dismissible={!busy}
      actions={
        <>
          <Button type="button" disabled={busy} onClick={cancel}>{t(language, "cancel")}</Button>
          <Button type="button" kind="primary" disabled={busy || !canChoose} onClick={() => void choose()}>
            {t(language, build ? "mainDocumentChooseAndBuild" : "apply")}
          </Button>
        </>
      }
    >
      {build && <p>{t(language, "mainDocumentSelectBeforeBuild")}</p>}
      <MainDocumentField
        language={language}
        value={selection}
        options={options}
        disabled={busy}
        onChange={(path) => { setSelection(path); setError(undefined); }}
      />
      {options.loading && <div role="status">{t(language, "loading")}</div>}
      {!options.loading && choices.length === 0 && <Notice>{t(language, "mainDocumentNoFiles")}</Notice>}
      {options.partial && <Notice>{t(language, "mainDocumentChoicesPartial")}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
    </Dialog>
  );
}
