import { displayAppError } from "./errorMessages";
import { useEffect, useState } from "react";
import {
  api,
  type DictionaryLanguage,
  type PdfEngine,
  type PdfEngineResolution,
  type ProjectConfig,
  type UserSettings,
} from "./bridge";
import { t } from "./i18n";
import type { Theme } from "./theme";
import { Button, Dialog, Notice, Select, TextField, Toggle } from "./ui";
import { ProfileSettings } from "./ProfileSettings";
import { pdfEngineLabels, usesAutomaticPdfEngine } from "./pdfEngine";
import {
  defaultKeybindings,
  shortcutFromEvent,
  type KeybindingAction,
} from "./keybindings";

export function SettingsView({
  settings,
  theme,
  projectConfig,
  pdfEngineResolution,
  workspaceId,
  updateInfo,
  updateStatus,
  updateProgress,
  onCheckUpdate,
  onInstallUpdate,
  onClose,
  onSettings,
  onProjectConfig,
  onTheme,
  report,
}: {
  settings: UserSettings;
  theme: Theme;
  projectConfig?: ProjectConfig;
  pdfEngineResolution?: PdfEngineResolution | null;
  workspaceId?: string;
  updateInfo: { available: boolean; version?: string; notes?: string } | null;
  updateStatus:
    | "checking"
    | "ready"
    | "offline"
    | "unconfigured"
    | "installing"
    | "installed";
  updateProgress: {
    downloadedBytes: number;
    totalBytes?: number;
    downloaded?: boolean;
  } | null;
  onCheckUpdate: () => Promise<void>;
  onInstallUpdate: (version: string) => Promise<void>;
  onClose: () => void;
  onSettings: (next: UserSettings) => Promise<void>;
  onProjectConfig: (next: ProjectConfig) => Promise<void>;
  onTheme: (theme: Theme) => void;
  report: (text: string) => void;
}) {
  const language = settings.language;
  const [idleMs, setIdleMs] = useState(String(settings.previewIdleMs));
  const [intervalSeconds, setIntervalSeconds] = useState(
    String(settings.previewIntervalSeconds),
  );
  const [texPath, setTexPath] = useState(settings.texBinPath ?? "");
  const [bibliography, setBibliography] = useState(
    projectConfig?.bibliographyFile ?? "",
  );
  const [dictionaryLanguage, setDictionaryLanguage] =
    useState<DictionaryLanguage>("en-US");
  const [dictionaryWord, setDictionaryWord] = useState("");
  const [texAvailable, setTexAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    void api
      .detectTex()
      .then((result) =>
        setTexAvailable(!!result.selected || result.installations.length > 0),
      )
      .catch(() => setTexAvailable(false));
  }, []);
  const saveNumber = (
    value: string,
    min: number,
    max: number,
    field: "previewIdleMs" | "previewIntervalSeconds",
  ) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      report(`${t(language, "error")}: ${min}–${max}`);
      field === "previewIdleMs"
        ? setIdleMs(String(settings.previewIdleMs))
        : setIntervalSeconds(String(settings.previewIntervalSeconds));
      return;
    }
    void onSettings({ ...settings, [field]: parsed });
  };
  const importTheme = async () => {
    try {
      const imported = await api.importTheme();
      if (imported) onTheme(imported.theme);
    } catch (error) {
      report(displayAppError(error, language, "themeInvalid"));
    }
  };
  const bind = (action: KeybindingAction, value: string) => {
    const duplicate = !!value && (
      Object.keys(defaultKeybindings) as KeybindingAction[]
    ).some(
      (other) =>
        other !== action &&
        (
          settings.keybindings[other] ?? defaultKeybindings[other]
        ).toLowerCase() === value.toLowerCase(),
    );
    if (duplicate) {
      report(t(language, "shortcutConflict"));
      return;
    }
    void onSettings({
      ...settings,
      keybindings: { ...settings.keybindings, [action]: value },
    });
  };
  const dictionary = settings.personalDictionary[dictionaryLanguage] ?? [];
  const addWord = () => {
    const word = dictionaryWord.trim();
    if (!word || word.length > 100 || dictionary.includes(word)) return;
    void onSettings({
      ...settings,
      personalDictionary: {
        ...settings.personalDictionary,
        [dictionaryLanguage]: [...dictionary, word],
      },
    });
    setDictionaryWord("");
  };
  return (
    <Dialog title={t(language, "settings")} onClose={onClose}>
      <div className="settings-grid">
        <Select
          label={t(language, "language")}
          value={settings.language}
          options={[
            { value: "en", label: "English" },
            { value: "de", label: "Deutsch" },
          ]}
          onChange={(value) =>
            void onSettings({ ...settings, language: value })
          }
        />
        <Select
          label={t(language, "appearance")}
          value={settings.appearance}
          options={(["system", "light", "dark"] as const).map((value) => ({
            value,
            label: t(language, value),
          }))}
          onChange={(value) =>
            void onSettings({ ...settings, appearance: value })
          }
        />
        <Select
          label={t(language, "editorFontSize")}
          value={String(settings.editorFontSize)}
          options={Array.from({ length: 14 }, (_, index) => ({
            value: String(index + 11),
            label: `${index + 11} px`,
          }))}
          onChange={(value) =>
            void onSettings({ ...settings, editorFontSize: Number(value) })
          }
        />
        <Select
          label={t(language, "density")}
          value={settings.density}
          options={[
            { value: "comfortable", label: t(language, "comfortable") },
            { value: "compact", label: t(language, "compact") },
          ]}
          onChange={(value) => void onSettings({ ...settings, density: value })}
        />
        <Toggle
          label={t(language, "autoSave")}
          checked={settings.autoSave}
          onChange={(value) =>
            void onSettings({ ...settings, autoSave: value })
          }
        />
        <Toggle
          label={t(language, "restoreLastWorkspace")}
          checked={settings.restoreLastWorkspace}
          onChange={(value) =>
            void onSettings({ ...settings, restoreLastWorkspace: value })
          }
        />
        <Select
          label={t(language, "previewMode")}
          value={settings.previewMode}
          options={(["idle", "save", "interval", "manual"] as const).map(
            (value) => ({
              value,
              label: t(language, value === "save" ? "onSave" : value),
            }),
          )}
          onChange={(value) =>
            void onSettings({ ...settings, previewMode: value })
          }
        />
        <TextField
          label={t(language, "previewPauseMs")}
          type="number"
          min={300}
          max={10000}
          value={idleMs}
          onChange={(event) => setIdleMs(event.target.value)}
          onBlur={() => saveNumber(idleMs, 300, 10000, "previewIdleMs")}
        />
        <TextField
          label={t(language, "previewIntervalSeconds")}
          type="number"
          min={5}
          max={3600}
          value={intervalSeconds}
          onChange={(event) => setIntervalSeconds(event.target.value)}
          onBlur={() =>
            saveNumber(intervalSeconds, 5, 3600, "previewIntervalSeconds")
          }
        />
        <Select
          label={t(language, "packagePolicy")}
          value={settings.packageInstallMode}
          options={[
            { value: "confirm", label: t(language, "confirmPackages") },
            { value: "automatic", label: t(language, "automatic") },
            { value: "never", label: t(language, "never") },
          ]}
          onChange={(value) =>
            void onSettings({ ...settings, packageInstallMode: value })
          }
        />
        <Toggle
          label={t(language, "formatOnSave")}
          checked={settings.formatOnSave}
          onChange={(value) =>
            void onSettings({ ...settings, formatOnSave: value })
          }
        />
        <TextField
          label={t(language, "texPath")}
          value={texPath}
          onChange={(event) => setTexPath(event.target.value)}
          onBlur={() =>
            void onSettings({ ...settings, texBinPath: texPath || null })
          }
        />
        {projectConfig && (
          <>
            <Select<"auto" | "custom" | PdfEngine>
              label={t(language, "engine")}
              value={
                projectConfig.pdfProfile.kind === "custom"
                  ? "custom"
                  : usesAutomaticPdfEngine(projectConfig)
                    ? "auto"
                    : projectConfig.pdfProfile.engine
              }
              options={[
                {
                  value: "auto",
                  label: pdfEngineResolution && usesAutomaticPdfEngine(projectConfig)
                    ? `${t(language, "pdfEngineAutomatic")} (${pdfEngineLabels[pdfEngineResolution.engine]})`
                    : t(language, "pdfEngineAutomatic"),
                },
                { value: "pdflatex", label: pdfEngineLabels.pdflatex },
                { value: "xelatex", label: pdfEngineLabels.xelatex },
                { value: "lualatex", label: pdfEngineLabels.lualatex },
                ...(projectConfig.pdfProfile.kind === "custom"
                  ? [{ value: "custom" as const, label: projectConfig.pdfProfile.id }]
                  : []),
              ]}
              onChange={(value) => {
                if (value !== "custom")
                  void onProjectConfig({
                    ...projectConfig,
                    pdfEngineMode: value === "auto" ? "auto" : "manual",
                    pdfProfile: { kind: "latexmk", engine: value === "auto" ? "pdflatex" : value },
                  });
              }}
            />
            <TextField
              label={t(language, "bibliography")}
              value={bibliography}
              onChange={(event) => setBibliography(event.target.value)}
              onBlur={() =>
                void onProjectConfig({
                  ...projectConfig,
                  bibliographyFile: bibliography || null,
                })
              }
            />
            <Select
              label={t(language, "documentLanguage")}
              value={projectConfig.documentLanguage}
              options={[
                { value: "auto", label: t(language, "autoDetectLanguage") },
                { value: "en-US", label: "English (US)" },
                { value: "en-GB", label: "English (UK)" },
                { value: "de-DE", label: "Deutsch (Deutschland)" },
                { value: "de-AT", label: "Deutsch (Österreich)" },
                { value: "de-CH", label: "Deutsch (Schweiz)" },
              ]}
              onChange={(value) =>
                void onProjectConfig({
                  ...projectConfig,
                  documentLanguage: value,
                })
              }
            />
          </>
        )}
        <fieldset className="settings-shortcuts">
          <legend>{t(language, "shortcut")}</legend>
          {(Object.keys(defaultKeybindings) as KeybindingAction[]).map(
            (action) => (
              <TextField
                key={action}
                label={t(
                  language,
                  action === "palette" ? "commandPalette" : action,
                )}
                value={
                  settings.keybindings[action] ?? defaultKeybindings[action]
                }
                readOnly
                onKeyDown={(event) => {
                  if (event.key === "Tab") return;
                  if (event.key === "Escape") {
                    event.currentTarget.blur();
                    return;
                  }
                  if (event.key === "Backspace" || event.key === "Delete") {
                    event.preventDefault();
                    const next = { ...settings.keybindings };
                    if (event.key === "Backspace") next[action] = "";
                    else delete next[action];
                    void onSettings({ ...settings, keybindings: next });
                    return;
                  }
                  const value = shortcutFromEvent(event);
                  if (
                    value &&
                    (event.ctrlKey ||
                      event.metaKey ||
                      event.altKey ||
                      /^F(?:[1-9]|1[0-2])$/.test(event.key))
                  ) {
                    event.preventDefault();
                    bind(action, value);
                  }
                }}
              />
            ),
          )}
        </fieldset>
        <fieldset className="settings-shortcuts">
          <legend>{t(language, "personalDictionary")}</legend>
          <Select
            label={t(language, "documentLanguage")}
            value={dictionaryLanguage}
            options={(
              ["en-US", "en-GB", "de-DE", "de-AT", "de-CH"] as const
            ).map((value) => ({ value, label: value }))}
            onChange={setDictionaryLanguage}
          />
          <TextField
            label={t(language, "dictionaryWord")}
            value={dictionaryWord}
            onChange={(event) => setDictionaryWord(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addWord();
              }
            }}
          />
          <Button onClick={addWord}>{t(language, "addDictionary")}</Button>
          <div className="dictionary-words">
            {dictionary.map((word) => (
              <Button
                key={word}
                kind="quiet"
                aria-label={`${t(language, "removeWord")} ${word}`}
                onClick={() =>
                  void onSettings({
                    ...settings,
                    personalDictionary: {
                      ...settings.personalDictionary,
                      [dictionaryLanguage]: dictionary.filter(
                        (item) => item !== word,
                      ),
                    },
                  })
                }
              >
                {word} ×
              </Button>
            ))}
          </div>
        </fieldset>
        <div className="settings-actions">
          <Button onClick={() => void importTheme()}>
            {t(language, "importTheme")}
          </Button>
          <Button
            onClick={() =>
              void api
                .exportTheme(theme)
                .catch((error) =>
                  report(displayAppError(error, language, "operationFailed")),
                )
            }
          >
            {t(language, "exportTheme")}
          </Button>
          <Button
            disabled={updateStatus === "checking" || updateStatus === "installing"}
            onClick={() => void onCheckUpdate()}
          >
            {t(language, "update")}
          </Button>
          {workspaceId && (
            <Button
              onClick={() =>
                void api
                  .revokeTrust(workspaceId)
                  .then(() => report(t(language, "revokeTrust")))
                  .catch((error) =>
                    report(displayAppError(error, language, "operationFailed")),
                  )
              }
            >
              {t(language, "revokeTrust")}
            </Button>
          )}
        </div>
        <Notice
          kind={
            updateStatus === "offline" || updateStatus === "unconfigured"
              ? "warning"
              : "info"
          }
        >
          {updateStatus === "unconfigured"
            ? t(language, "updateUnconfigured")
            : updateStatus === "offline"
              ? t(language, "updateOffline")
              : updateStatus === "checking"
                ? t(language, "loading")
                : updateStatus === "installing"
                  ? `${t(language, "updateInstalling")} ${updateProgress?.totalBytes ? `${Math.round((updateProgress.downloadedBytes / updateProgress.totalBytes) * 100)}%` : ""}`
                  : updateStatus === "installed"
                    ? t(language, "updateInstalled")
                    : updateInfo?.available
                      ? `${t(language, "updateAvailable")}: ${updateInfo.version} ${updateInfo.notes ?? ""}`
                      : t(language, "noUpdate")}
        </Notice>
        {updateStatus === "ready" &&
          updateInfo?.available &&
          updateInfo.version && (
            <Button
              kind="primary"
              onClick={() => void onInstallUpdate(updateInfo.version!)}
            >
              {t(language, "installUpdate")} {updateInfo.version}
            </Button>
          )}
        {texAvailable === false && (
          <Notice kind="warning">{t(language, "setupTexDetail")}</Notice>
        )}
        {projectConfig && (
          <ProfileSettings
            config={projectConfig}
            language={language}
            onSave={onProjectConfig}
            report={report}
          />
        )}
      </div>
    </Dialog>
  );
}
