import { BookOpen, Download, FolderCog, Keyboard, Monitor, PenLine, Settings2, Terminal } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { api, type DictionaryLanguage, type PdfEngine, type PdfEngineResolution, type ProjectConfig, type ProjectConfigUpdate, type UserSettings } from "./bridge";
import { displayAppError } from "./errorMessages";
import { t, type Key } from "./i18n";
import { defaultKeybindings, shortcutFromEvent, type KeybindingAction } from "./keybindings";
import { MainDocumentField, type MainDocumentOptions } from "./MainDocumentDialog";
import { pdfEngineLabels, usesAutomaticPdfEngine } from "./pdfEngine";
import { ProfileSettings } from "./ProfileSettings";
import type { Theme } from "./theme";
import { Button, Dialog, Notice, Select, Tabs, TextField, Toggle } from "./ui";

const sections = [
  { id: "general", label: "settingsGeneral", icon: Settings2 },
  { id: "appearance", label: "appearance", icon: Monitor },
  { id: "editor", label: "settingsEditor", icon: PenLine },
  { id: "build", label: "settingsBuild", icon: Terminal },
  { id: "project", label: "settingsProject", icon: FolderCog },
  { id: "shortcuts", label: "shortcut", icon: Keyboard },
  { id: "dictionary", label: "settingsDictionary", icon: BookOpen },
  { id: "updates", label: "settingsUpdates", icon: Download },
] as const satisfies readonly { id: string; label: Key; icon: typeof Settings2 }[];

export type SettingsPage = (typeof sections)[number]["id"];

const documentLanguages: { value: DictionaryLanguage; label: string }[] = [
  { value: "en-US", label: "English (US)" },
  { value: "en-GB", label: "English (UK)" },
  { value: "de-DE", label: "Deutsch (Deutschland)" },
  { value: "de-AT", label: "Deutsch (Österreich)" },
  { value: "de-CH", label: "Deutsch (Schweiz)" },
];
const shortcutActions = Object.keys(defaultKeybindings) as KeybindingAction[];

function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-group">
      <h4>{title}</h4>
      {children}
    </section>
  );
}

export function SettingsView({
  initialPage = "general",
  settings,
  theme,
  projectConfig,
  mainDocumentOptions,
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
  onMainDocumentChange,
  onPageChange,
  onTheme,
}: {
  initialPage?: SettingsPage;
  settings: UserSettings;
  theme: Theme;
  projectConfig?: ProjectConfig;
  mainDocumentOptions?: MainDocumentOptions;
  pdfEngineResolution?: PdfEngineResolution | null;
  workspaceId?: string;
  updateInfo: { available: boolean; version?: string; notes?: string } | null;
  updateStatus: "checking" | "ready" | "offline" | "unconfigured" | "installing" | "installed";
  updateProgress: { downloadedBytes: number; totalBytes?: number; downloaded?: boolean } | null;
  onCheckUpdate: () => Promise<void>;
  onInstallUpdate: (version: string) => Promise<void>;
  onClose: () => void;
  onSettings: (next: UserSettings) => Promise<void>;
  onProjectConfig: (update: ProjectConfigUpdate) => Promise<void>;
  onMainDocumentChange?: (path: string | null) => Promise<void>;
  onPageChange?: (page: SettingsPage) => void;
  onTheme: (theme: Theme) => void;
}) {
  const language = settings.language;
  const text = (key: Key) => t(language, key);
  const idPrefix = useId();
  const [page, setPage] = useState<SettingsPage>(initialPage);
  const [feedback, setFeedback] = useState<Partial<Record<SettingsPage, {
    kind: "error" | "success";
    message: string;
  }>>>({});
  const [idleMs, setIdleMs] = useState(String(settings.previewIdleMs));
  const [intervalSeconds, setIntervalSeconds] = useState(String(settings.previewIntervalSeconds));
  const [texPath, setTexPath] = useState(settings.texBinPath ?? "");
  const [bibliography, setBibliography] = useState(projectConfig?.bibliographyFile ?? "");
  const [dictionaryLanguage, setDictionaryLanguage] = useState<DictionaryLanguage>("en-US");
  const [dictionaryWord, setDictionaryWord] = useState("");
  const [texAvailable, setTexAvailable] = useState<boolean | null>(null);
  const [savingMainDocument, setSavingMainDocument] = useState(false);

  useEffect(() => setIdleMs(String(settings.previewIdleMs)), [settings.previewIdleMs]);
  useEffect(() => setIntervalSeconds(String(settings.previewIntervalSeconds)), [settings.previewIntervalSeconds]);
  useEffect(() => setTexPath(settings.texBinPath ?? ""), [settings.texBinPath]);
  useEffect(() => setBibliography(projectConfig?.bibliographyFile ?? ""), [workspaceId, projectConfig?.bibliographyFile]);
  useEffect(() => {
    if (page !== "build") return;
    let active = true;
    void api.detectTex()
      .then((result) => {
        if (active) setTexAvailable(!!result.selected || result.installations.length > 0);
      })
      .catch(() => { if (active) setTexAvailable(false); });
    return () => { active = false; };
  }, [page, settings.texBinPath]);

  function showFeedback(section: SettingsPage, message: string, kind: "error" | "success" = "error") {
    setFeedback((previous) => ({ ...previous, [section]: { message, kind } }));
  }
  function clearFeedback(section: SettingsPage) {
    setFeedback((previous) => previous[section] ? { ...previous, [section]: undefined } : previous);
  }
  function changeSetting<K extends keyof UserSettings>(field: K, value: UserSettings[K]) {
    if (value !== settings[field]) void onSettings({ ...settings, [field]: value });
  }
  function saveTiming(
    value: string,
    min: number,
    max: number,
    field: "previewIdleMs" | "previewIntervalSeconds",
    reset: (value: string) => void,
  ) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      showFeedback("build", text("settingsTimingRange").replace("{min}", String(min)).replace("{max}", String(max)));
      reset(String(settings[field]));
      return;
    }
    clearFeedback("build");
    reset(String(parsed));
    changeSetting(field, parsed);
  }
  async function importTheme() {
    clearFeedback("appearance");
    try {
      const imported = await api.importTheme();
      if (imported) onTheme(imported.theme);
    } catch (error) {
      showFeedback("appearance", displayAppError(error, language, "themeInvalid"));
    }
  }
  function bind(action: KeybindingAction, value: string) {
    const duplicate = shortcutActions.some((other) =>
      other !== action &&
      (settings.keybindings[other] ?? defaultKeybindings[other]).toLowerCase() === value.toLowerCase(),
    );
    if (duplicate) {
      showFeedback("shortcuts", text("shortcutConflict"));
      return;
    }
    clearFeedback("shortcuts");
    changeSetting("keybindings", { ...settings.keybindings, [action]: value });
  }
  async function revokeTrust(id: string) {
    clearFeedback("project");
    try {
      await api.revokeTrust(id);
      showFeedback("project", text("settingsTrustRevoked"), "success");
    } catch (error) {
      showFeedback("project", displayAppError(error, language, "operationFailed"));
    }
  }

  async function changeMainDocument(mainDocument: string | null) {
    if (!projectConfig || mainDocument === projectConfig.mainDocument || savingMainDocument) return;
    clearFeedback("project");
    setSavingMainDocument(true);
    try {
      if (onMainDocumentChange) await onMainDocumentChange(mainDocument);
      else await onProjectConfig((config) => ({ ...config, mainDocument }));
    } catch (error) {
      showFeedback("project", displayAppError(error, language));
    } finally {
      setSavingMainDocument(false);
    }
  }

  const dictionary = settings.personalDictionary[dictionaryLanguage] ?? [];
  const word = dictionaryWord.trim();
  const canAddWord = word.length > 0 && word.length <= 100 && !dictionary.includes(word);
  const updateVersion = updateInfo?.available ? updateInfo.version : undefined;
  const progress = updateProgress?.totalBytes
    ? Math.min(100, Math.round((updateProgress.downloadedBytes / updateProgress.totalBytes) * 100))
    : undefined;
  const updateMessage = {
    checking: text("loading"),
    offline: text("updateOffline"),
    unconfigured: text("updateUnconfigured"),
    installing: text("updateInstalling") + (progress !== undefined ? " " + progress + "%" : ""),
    installed: text("updateInstalled"),
    ready: updateVersion ? text("updateAvailable") + " " + updateVersion : text("noUpdate"),
  }[updateStatus];
  const pages: Record<SettingsPage, ReactNode> = {
    general: (
      <div className="settings-fields">
        <Select
          label={text("language")}
          value={settings.language}
          options={[{ value: "en", label: "English" }, { value: "de", label: "Deutsch" }]}
          onChange={(value) => changeSetting("language", value)}
        />
        <Toggle
          label={text("restoreLastWorkspace")}
          checked={settings.restoreLastWorkspace}
          onChange={(value) => changeSetting("restoreLastWorkspace", value)}
        />
      </div>
    ),
    appearance: (
      <>
        <div className="settings-grid">
          <Select
            label={text("appearance")}
            value={settings.appearance}
            options={(["system", "light", "dark"] as const).map((value) => ({ value, label: text(value) }))}
            onChange={(value) => changeSetting("appearance", value)}
          />
          <Select
            label={text("density")}
            value={settings.density}
            options={[
              { value: "comfortable", label: text("comfortable") },
              { value: "compact", label: text("compact") },
            ]}
            onChange={(value) => changeSetting("density", value)}
          />
        </div>
        <SettingsGroup title={text("settingsThemes")}>
          <div className="settings-actions">
            <Button onClick={() => void importTheme()}>{text("importTheme")}</Button>
            <Button onClick={() => {
              clearFeedback("appearance");
              void api.exportTheme(theme).catch((error) =>
                showFeedback("appearance", displayAppError(error, language, "operationFailed")),
              );
            }}>
              {text("exportTheme")}
            </Button>
          </div>
        </SettingsGroup>
      </>
    ),
    editor: (
      <div className="settings-fields">
        <Select
          label={text("editorFontSize")}
          value={String(settings.editorFontSize)}
          options={Array.from({ length: 14 }, (_, index) => ({ value: String(index + 11), label: (index + 11) + " px" }))}
          onChange={(value) => changeSetting("editorFontSize", Number(value))}
        />
        <Toggle
          label={text("editorLineWrapping")}
          checked={settings.editorLineWrapping}
          onChange={(value) => changeSetting("editorLineWrapping", value)}
        />
        <Toggle label={text("autoSave")} checked={settings.autoSave} onChange={(value) => changeSetting("autoSave", value)} />
        <Toggle label={text("formatOnSave")} checked={settings.formatOnSave} onChange={(value) => changeSetting("formatOnSave", value)} />
      </div>
    ),
    build: (
      <>
        <SettingsGroup title={text("settingsPreviewTiming")}>
          <div className="settings-grid">
            <Select
              label={text("previewMode")}
              value={settings.previewMode}
              options={(["idle", "save", "interval", "manual"] as const).map((value) => ({
                value,
                label: text(value === "save" ? "onSave" : value),
              }))}
              onChange={(value) => {
                clearFeedback("build");
                changeSetting("previewMode", value);
              }}
            />
            {settings.previewMode === "idle" && (
              <TextField
                label={text("previewPauseMs")}
                type="number"
                min={300}
                max={10000}
                value={idleMs}
                onChange={(event) => setIdleMs(event.target.value)}
                onBlur={() => saveTiming(idleMs, 300, 10000, "previewIdleMs", setIdleMs)}
                onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
              />
            )}
            {settings.previewMode === "interval" && (
              <TextField
                label={text("previewIntervalSeconds")}
                type="number"
                min={5}
                max={3600}
                value={intervalSeconds}
                onChange={(event) => setIntervalSeconds(event.target.value)}
                onBlur={() => saveTiming(intervalSeconds, 5, 3600, "previewIntervalSeconds", setIntervalSeconds)}
                onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
              />
            )}
          </div>
        </SettingsGroup>
        <SettingsGroup title={text("settingsTexTools")}>
          <div className="settings-fields">
            <Select
              label={text("packagePolicy")}
              value={settings.packageInstallMode}
              options={[
                { value: "confirm", label: text("confirmPackages") },
                { value: "automatic", label: text("automatic") },
                { value: "never", label: text("never") },
              ]}
              onChange={(value) => changeSetting("packageInstallMode", value)}
            />
            <TextField
              label={text("texPath")}
              value={texPath}
              onChange={(event) => setTexPath(event.target.value)}
              onBlur={() => changeSetting("texBinPath", texPath || null)}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
            />
            {texAvailable === false && <Notice kind="warning">{text("setupTexDetail")}</Notice>}
          </div>
        </SettingsGroup>
      </>
    ),
    project: projectConfig ? (
      <>
        <SettingsGroup title={text("settingsDocument")}>
          <div className="settings-grid">
            <MainDocumentField
              language={language}
              value={projectConfig.mainDocument}
              options={mainDocumentOptions ?? { paths: [] }}
              disabled={savingMainDocument}
              onChange={(path) => void changeMainDocument(path)}
            />
            <Select<"auto" | "custom" | PdfEngine>
              label={text("engine")}
              value={projectConfig.pdfProfile.kind === "custom" ? "custom"
                : usesAutomaticPdfEngine(projectConfig) ? "auto" : projectConfig.pdfProfile.engine}
              options={[
                {
                  value: "auto",
                  label: text("pdfEngineAutomatic") +
                    (pdfEngineResolution && usesAutomaticPdfEngine(projectConfig)
                      ? " (" + pdfEngineLabels[pdfEngineResolution.engine] + ")" : ""),
                },
                { value: "pdflatex", label: pdfEngineLabels.pdflatex },
                { value: "xelatex", label: pdfEngineLabels.xelatex },
                { value: "lualatex", label: pdfEngineLabels.lualatex },
                ...(projectConfig.pdfProfile.kind === "custom"
                  ? [{ value: "custom" as const, label: projectConfig.pdfProfile.id }]
                  : []),
              ]}
              onChange={(value) => {
                if (value !== "custom") void onProjectConfig((config) => ({
                  ...config,
                  pdfEngineMode: value === "auto" ? "auto" : "manual",
                  pdfProfile: { kind: "latexmk", engine: value === "auto" ? "pdflatex" : value },
                }));
              }}
            />
            <Select
              label={text("documentLanguage")}
              value={projectConfig.documentLanguage}
              options={[{ value: "auto", label: text("autoDetectLanguage") }, ...documentLanguages]}
              onChange={(value) => void onProjectConfig((config) => ({ ...config, documentLanguage: value }))}
            />
            <TextField
              label={text("bibliography")}
              value={bibliography}
              onChange={(event) => setBibliography(event.target.value)}
              onBlur={() => {
                const bibliographyFile = bibliography || null;
                if (bibliographyFile !== projectConfig.bibliographyFile)
                  void onProjectConfig((config) => ({ ...config, bibliographyFile }));
              }}
              onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
            />
          </div>
          {mainDocumentOptions?.partial && <Notice>{text("mainDocumentChoicesPartial")}</Notice>}
        </SettingsGroup>
        <details className="settings-disclosure">
          <summary>{text("customProfiles")}</summary>
          <ProfileSettings
            key={workspaceId}
            config={projectConfig}
            language={language}
            onSave={onProjectConfig}
            report={(message) => showFeedback("project", message)}
          />
        </details>
        {workspaceId && (
          <SettingsGroup title={text("settingsProjectTrust")}>
            <div className="settings-actions">
              <Button onClick={() => void revokeTrust(workspaceId)}>{text("revokeTrust")}</Button>
            </div>
          </SettingsGroup>
        )}
      </>
    ) : <Notice>{text("settingsNoProject")}</Notice>,
    shortcuts: (
      <>
        <p className="settings-description">{text("settingsShortcutsHelp")}</p>
        <div className="settings-grid settings-shortcut-fields">
          {shortcutActions.map((action) => (
            <TextField
              key={action}
              label={text(action === "palette" ? "commandPalette" : action)}
              value={settings.keybindings[action] ?? defaultKeybindings[action]}
              readOnly
              onKeyDown={(event) => {
                if (event.key === "Backspace" || event.key === "Delete") {
                  event.preventDefault();
                  clearFeedback("shortcuts");
                  const next = { ...settings.keybindings };
                  if (event.key === "Backspace") next[action] = "";
                  else delete next[action];
                  changeSetting("keybindings", next);
                  return;
                }
                const value = shortcutFromEvent(event);
                if (value && (event.ctrlKey || event.metaKey || event.altKey || /^F(?:[1-9]|1[0-2])$/.test(event.key))) {
                  event.preventDefault();
                  bind(action, value);
                }
              }}
            />
          ))}
        </div>
      </>
    ),
    dictionary: (
      <>
        <form className="settings-fields" onSubmit={(event) => {
          event.preventDefault();
          if (!canAddWord) return;
          changeSetting("personalDictionary", {
            ...settings.personalDictionary,
            [dictionaryLanguage]: [...dictionary, word],
          });
          setDictionaryWord("");
        }}>
          <div className="settings-grid">
            <Select
              label={text("settingsDictionaryLanguage")}
              value={dictionaryLanguage}
              options={documentLanguages}
              onChange={setDictionaryLanguage}
            />
            <TextField
              label={text("dictionaryWord")}
              value={dictionaryWord}
              maxLength={100}
              onChange={(event) => setDictionaryWord(event.target.value)}
            />
          </div>
          <div className="settings-actions">
            <Button type="submit" disabled={!canAddWord}>{text("addDictionary")}</Button>
          </div>
        </form>
        {dictionary.length > 0 ? (
          <div className="dictionary-words">
            {dictionary.map((entry) => (
              <Button
                key={entry}
                kind="quiet"
                aria-label={text("removeWord") + " " + entry}
                onClick={() => changeSetting("personalDictionary", {
                  ...settings.personalDictionary,
                  [dictionaryLanguage]: dictionary.filter((item) => item !== entry),
                })}
              >
                {entry} ×
              </Button>
            ))}
          </div>
        ) : <p className="settings-description">{text("settingsDictionaryEmpty")}</p>}
      </>
    ),
    updates: (
      <>
        <Notice kind={updateStatus === "offline" || updateStatus === "unconfigured" ? "warning" : "info"}>
          {updateMessage}
        </Notice>
        {updateStatus === "ready" && updateVersion && updateInfo?.notes && (
          <p className="settings-release-notes">{updateInfo.notes}</p>
        )}
        <div className="settings-actions">
          {updateStatus === "ready" && updateVersion && (
            <Button kind="primary" onClick={() => void onInstallUpdate(updateVersion)}>
              {text("installUpdate")} {updateVersion}
            </Button>
          )}
          <Button
            disabled={updateStatus === "checking" || updateStatus === "installing"}
            onClick={() => void onCheckUpdate()}
          >
            {text("update")}
          </Button>
        </div>
      </>
    ),
  };

  return (
    <Dialog title={text("settings")} onClose={onClose} className="settings-dialog">
      <div className="settings-layout">
        <Tabs
          items={sections.map(({ id, label, icon: Icon }) => ({ id, label: text(label), icon: <Icon size={16} /> }))}
          selected={page}
          onSelect={(next) => { setPage(next); onPageChange?.(next); }}
          idPrefix={idPrefix}
          orientation="vertical"
          label={text("settingsSections")}
        />
        {sections.map(({ id, label }) => {
          const notice = feedback[id];
          const tabId = idPrefix + "-" + id;
          return (
            <section
              key={id}
              id={tabId + "-panel"}
              className="settings-panel"
              role="tabpanel"
              aria-labelledby={tabId}
              tabIndex={0}
              hidden={id !== page}
            >
              <h3>{text(label)}</h3>
              {notice && (
                <div className="settings-feedback">
                  <Notice kind={notice.kind}>{notice.message}</Notice>
                </div>
              )}
              {pages[id]}
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}
