import { useRef, useState } from "react";
import { t, type Language } from "./i18n";
import { Button, Dialog, Notice, Select, TextField } from "./ui";

export type ProjectTemplate = "empty" | "article" | "report" | "thesis";

export function NewProjectDialog({
  language,
  parentPath,
  projectName,
  template,
  busyExternally = false,
  onParentPath,
  onProjectName,
  onTemplate,
  onCreate,
  onError,
  onClose,
}: {
  language: Language;
  parentPath: string;
  projectName: string;
  template: ProjectTemplate;
  busyExternally?: boolean;
  onParentPath: () => Promise<void>;
  onProjectName: (name: string) => void;
  onTemplate: (template: ProjectTemplate) => void;
  onCreate: () => Promise<void>;
  onError: (error: unknown) => void;
  onClose: () => void;
}) {
  const inFlight = useRef(false);
  const [locallyBusy, setLocallyBusy] = useState(false);
  const busy = locallyBusy || busyExternally;

  async function submit() {
    if (inFlight.current || busyExternally || !parentPath || !projectName.trim())
      return;
    inFlight.current = true;
    setLocallyBusy(true);
    try {
      await onCreate();
    } catch (error) {
      onError(error);
    } finally {
      inFlight.current = false;
      setLocallyBusy(false);
    }
  }

  return (
    <Dialog
      title={t(language, "newProject")}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>
            {t(language, busy ? "close" : "cancel")}
          </Button>
          <Button
            kind="primary"
            disabled={busy || !parentPath || !projectName.trim()}
            onClick={() => void submit()}
          >
            {t(language, busy ? "creatingProject" : "newProject")}
          </Button>
        </>
      }
    >
      <div aria-busy={busy}>
        <TextField
          label={t(language, "newProject")}
          value={projectName}
          disabled={busy}
          onChange={(event) => onProjectName(event.target.value)}
        />
        <div className="path-choice">
          <span>{parentPath || "—"}</span>
          <Button disabled={busy} onClick={() => void onParentPath()}>
            {t(language, "openProject")}
          </Button>
        </div>
        <Select
          label={t(language, "chooseTemplate")}
          value={template}
          disabled={busy}
          options={(["empty", "article", "report", "thesis"] as const).map(
            (value) => ({ value, label: t(language, value) }),
          )}
          onChange={onTemplate}
        />
        {busy && <Notice>{t(language, "creatingProject")}</Notice>}
      </div>
    </Dialog>
  );
}
