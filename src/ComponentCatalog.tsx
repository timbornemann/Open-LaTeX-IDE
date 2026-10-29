import { useEffect, useState } from "react";
import { applyTheme, graphite } from "./theme";
import { t, type Language } from "./i18n";
import { PackageInstallDialog } from "./PackageInstallDialog";
import { FileMenu, type FileMenuAction } from "./FileMenu";
import type { PackageProposal } from "./model";
import {
  Button,
  Dialog,
  DiffReview,
  IconButton,
  Notice,
  Select,
  Splitter,
  Tabs,
  TextField,
  Toggle,
  UILanguage,
  TreeRow,
} from "./ui";

export function ComponentCatalog() {
  const [language, setLanguage] = useState<Language>("en");
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [density, setDensity] = useState<"comfortable" | "compact">(
    "comfortable",
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [packageDialogOpen, setPackageDialogOpen] = useState(false);
  const [packageState, setPackageState] = useState<"review" | "progress" | "never">("review");
  const [tab, setTab] = useState("source");
  const [expanded, setExpanded] = useState(false);
  const [split, setSplit] = useState(55);
  const [value, setValue] = useState("");
  const [pressed, setPressed] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [catalogProjectOpen, setCatalogProjectOpen] = useState(true);
  const [catalogAction, setCatalogAction] = useState<string | null>(null);
  const samplePackages = ["babel-german", "csquotes", "geometry", "hyperref", "microtype"];
  const sampleProposal: PackageProposal = {
    workspaceId: "catalog",
    initialMissingFile: "babel-german.sty",
    mainDocument: "main.tex",
    workspaceRevision: 1,
    packages: samplePackages,
    missingFiles: samplePackages.map((name) => `${name}.sty`),
    unresolvedFiles: packageState === "never" ? ["localcustom.sty"] : [],
    dynamicReferencesSkipped: packageState === "never",
    token: "catalog",
    manualInstruction: "Use the selected TeX distribution's package manager.",
    target: "pdf",
    canInstall: packageState !== "never",
  };
  const menuAction = (
    id: string,
    key: Parameters<typeof t>[1],
    enabled = true,
    separatorBefore = false,
  ): FileMenuAction => ({
    id,
    label: t(language, key),
    enabled,
    separatorBefore,
    onSelect: () => setCatalogAction(t(language, key)),
  });
  const catalogMenuActions: FileMenuAction[] = [
    menuAction("new-file", "newFile", catalogProjectOpen),
    menuAction("new-project", "newProject"),
    menuAction("open-file", "openFile", true, true),
    menuAction("open-project", "openProject"),
    menuAction("open-new-window", "openProjectNewWindow"),
    {
      ...menuAction("recent", "recent"),
      children: [
        { ...menuAction("recent-thesis", "recent"), label: "Thesis", description: "D:\\Research\\Thesis" },
        { ...menuAction("recent-report", "recent"), label: "Report", description: "D:\\Projects\\Report" },
      ],
    },
    { ...menuAction("save", "save", catalogProjectOpen, true), shortcut: "Ctrl+S" },
    menuAction("save-all", "saveAll", catalogProjectOpen),
    menuAction("close-file", "closeFile", catalogProjectOpen, true),
    menuAction("close-project", "closeProject", catalogProjectOpen),
    menuAction("settings", "settings", true, true),
    menuAction("close-window", "closeWindow"),
  ];

  useEffect(() => {
    applyTheme(graphite, mode);
    document.documentElement.lang = language;
    document.documentElement.dataset.density = density;
  }, [mode, language, density]);
  useEffect(() => {
    document.documentElement.dataset.reduceMotion = String(reducedMotion);
    return () => {
      delete document.documentElement.dataset.reduceMotion;
    };
  }, [reducedMotion]);

  return (
    <UILanguage language={language}>
      <main className="component-catalog">
        <header>
          <h1>{t(language, "componentCatalog")}</h1>
          <Select
            label={t(language, "language")}
            value={language}
            options={[
              { value: "en", label: "English" },
              { value: "de", label: "Deutsch" },
            ]}
            onChange={setLanguage}
          />
          <Select
            label={t(language, "appearance")}
            value={mode}
            options={[
              { value: "light", label: t(language, "light") },
              { value: "dark", label: t(language, "dark") },
            ]}
            onChange={setMode}
          />
          <Select
            label={t(language, "density")}
            value={density}
            options={[
              { value: "comfortable", label: t(language, "comfortable") },
              { value: "compact", label: t(language, "compact") },
            ]}
            onChange={setDensity}
          />
          <Toggle
            label={t(language, "reducedMotion")}
            checked={reducedMotion}
            onChange={setReducedMotion}
          />
        </header>
        <section>
          <h2>{t(language, "componentActions")}</h2>
          <div className="catalog-row">
            <Button>{t(language, "apply")}</Button>
            <Button kind="primary">{t(language, "save")}</Button>
            <Button kind="danger">{t(language, "delete")}</Button>
            <Button disabled>{t(language, "unavailable")}</Button>
            <IconButton icon="★" label={t(language, "symbols")} />
            <Button onClick={() => setDialogOpen(true)}>
              {t(language, "settings")}
            </Button>
          </div>
        </section>
        <section>
          <h2>{t(language, "fileMenu")}</h2>
          <div className="catalog-row">
            <FileMenu language={language} label={t(language, "fileMenu")} actions={catalogMenuActions} />
            <Button onClick={() => setCatalogProjectOpen(!catalogProjectOpen)}>
              {catalogProjectOpen ? t(language, "closeProject") : t(language, "openProject")}
            </Button>
            {catalogAction && <Notice>{catalogAction}</Notice>}
          </div>
        </section>
        <section>
          <h2>{t(language, "componentFields")}</h2>
          <div className="catalog-row">
            <TextField
              label={t(language, "search")}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
            <Select
              label={t(language, "previewMode")}
              value="idle"
              options={[{ value: "idle", label: t(language, "idle") }]}
              onChange={() => {}}
            />
            <Toggle
              label={t(language, "autoSave")}
              checked
              onChange={() => {}}
            />
          </div>
        </section>
        <section>
          <h2>{t(language, "componentStates")}</h2>
          <div className="catalog-row">
            <Notice>{t(language, "statusReady")}</Notice>
            <Notice kind="warning">{t(language, "statusStale")}</Notice>
            <Notice kind="error">{t(language, "operationFailed")}</Notice>
            <Notice kind="success">{t(language, "save")}</Notice>
            <div aria-busy="true">
              <Notice>{t(language, "loading")}</Notice>
            </div>
            <Notice>{t(language, "noResults")}</Notice>
            <Button aria-pressed={pressed} onClick={() => setPressed(!pressed)}>
              {t(language, "autoSave")}
            </Button>
            <Button className="catalog-focus-example" onClick={() => {}}>
              {t(language, "shortcut")}
            </Button>
          </div>
        </section>
        <section>
          <h2>{t(language, "componentNavigation")}</h2>
          <Tabs
            label={t(language, "componentNavigation")}
            items={[
              { id: "source", label: t(language, "source"), dirty: true },
              { id: "pdf", label: t(language, "pdf") },
            ]}
            selected={tab}
            onSelect={setTab}
          />
          <TreeRow
            label="main.tex"
            depth={0}
            selected
            directory
            expanded={expanded}
            focused
            onFocus={() => {}}
            onClick={() => setExpanded(!expanded)}
            onExpand={() => setExpanded(!expanded)}
          />
          <div className="catalog-split">
            <span>{split}%</span>
            <Splitter
              label={t(language, "resizeEditorGroups")}
              orientation="vertical"
              value={split}
              onChange={setSplit}
            />
            <span>{100 - split}%</span>
          </div>
        </section>
        <section>
          <h2>{t(language, "reviewTitle")}</h2>
          <DiffReview
            changes={[{ path: "main.tex", before: "before", after: "after" }]}
          />
        </section>
        <section>
          <h2>{t(language, "packagePolicy")}</h2>
          <div className="catalog-row">
            <Select
              label={t(language, "componentStates")}
              value={packageState}
              options={[
                { value: "review", label: t(language, "packageList") },
                { value: "progress", label: t(language, "packageInstalling") },
                { value: "never", label: t(language, "never") },
              ]}
              onChange={setPackageState}
            />
            <Button onClick={() => setPackageDialogOpen(true)}>
              {t(language, "packagePolicy")}
            </Button>
          </div>
        </section>
        {packageDialogOpen && (
          <PackageInstallDialog
            language={language}
            preparation={null}
            proposal={packageState === "progress" ? null : sampleProposal}
            installation={packageState === "progress" ? {
              workspaceId: "catalog",
              token: "catalog",
              packages: samplePackages,
              packageIndex: 3,
              packageCount: 5,
              log: "Installing geometry...",
              truncated: false,
              canceling: false,
            } : null}
            onDismiss={() => setPackageDialogOpen(false)}
            onInstall={() => setPackageState("progress")}
            onCancelInstall={() => setPackageDialogOpen(false)}
          />
        )}
        {dialogOpen && (
          <Dialog
            title={t(language, "settings")}
            onClose={() => setDialogOpen(false)}
            actions={
              <Button onClick={() => setDialogOpen(false)}>
                {t(language, "close")}
              </Button>
            }
          >
            <TextField
              label={t(language, "projectName")}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </Dialog>
        )}
      </main>
    </UILanguage>
  );
}
