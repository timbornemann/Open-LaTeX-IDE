import { useState } from "react";
import type { ProjectConfig, ProjectConfigUpdate } from "./bridge";
import { t, type Language } from "./i18n";
import { Button, Select, TextAreaField, TextField } from "./ui";

type Profile = ProjectConfig["customProfiles"][number];
const blankProfile = (): Profile => ({
  id: "",
  target: "pdf",
  executable: "",
  args: [],
  workingDirectory: ".",
  environment: {},
  outputPath: "",
});

export function ProfileSettings({
  config,
  language,
  onSave,
  report,
}: {
  config: ProjectConfig;
  language: Language;
  onSave: (update: ProjectConfigUpdate) => Promise<void>;
  report: (text: string) => void;
}) {
  const [draft, setDraft] = useState<Profile>(blankProfile());
  const [selected, setSelected] = useState("");
  const [argsJson, setArgsJson] = useState("[]");
  const [environmentLines, setEnvironmentLines] = useState("");

  function select(id: string) {
    setSelected(id);
    const profile =
      config.customProfiles.find((item) => item.id === id) ?? blankProfile();
    setDraft({ ...profile });
    setArgsJson(JSON.stringify(profile.args, null, 2));
    setEnvironmentLines(
      Object.entries(profile.environment)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
    );
  }

  async function save() {
    const id = draft.id.trim();
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(id) ||
      !draft.executable.trim() ||
      !draft.outputPath.trim()
    ) {
      report(t(language, "profileInvalid"));
      return;
    }
    if (
      config.customProfiles.some(
        (item) => item.id === id && item.id !== selected,
      )
    ) {
      report(t(language, "profileDuplicate"));
      return;
    }
    let args: string[];
    try {
      const value: unknown = JSON.parse(argsJson);
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === "string")
      )
        throw new Error();
      args = value;
    } catch {
      report(t(language, "profileArgumentsInvalid"));
      return;
    }
    const environment: Record<string, string> = {};
    for (const line of environmentLines.split("\n")) {
      if (line === "") continue;
      const separator = line.indexOf("=");
      if (separator < 1) {
        report(t(language, "profileEnvironmentInvalid"));
        return;
      }
      environment[line.slice(0, separator)] = line.slice(separator + 1);
    }
    const profile = { ...draft, id, args, environment };
    await onSave((current) => {
      const pdfProfile =
        current.pdfProfile.kind === "custom" && current.pdfProfile.id === selected
          ? { kind: "custom" as const, id }
          : current.pdfProfile;
      const htmlProfile =
        current.htmlProfile.kind === "custom" && current.htmlProfile.id === selected
          ? { kind: "custom" as const, id }
          : current.htmlProfile;
      const resetPdf = profile.target !== "pdf" && pdfProfile.kind === "custom" && pdfProfile.id === id;
      return {
        ...current,
        pdfEngineMode: resetPdf ? "auto" : current.pdfEngineMode,
        pdfProfile: resetPdf ? { kind: "latexmk", engine: "pdflatex" } : pdfProfile,
        htmlProfile:
          profile.target === "html"
            ? htmlProfile
            : htmlProfile.kind === "custom" && htmlProfile.id === id
              ? { kind: "make4ht" }
              : htmlProfile,
        customProfiles: [
          ...current.customProfiles.filter((item) => item.id !== selected),
          profile,
        ],
      };
    });
    setSelected(id);
  }

  async function remove() {
    if (!selected) return;
    await onSave((current) => {
      const resetPdf = current.pdfProfile.kind === "custom" && current.pdfProfile.id === selected;
      return {
        ...current,
        customProfiles: current.customProfiles.filter((item) => item.id !== selected),
        pdfEngineMode: resetPdf ? "auto" : current.pdfEngineMode,
        pdfProfile: resetPdf ? { kind: "latexmk", engine: "pdflatex" } : current.pdfProfile,
        htmlProfile:
          current.htmlProfile.kind === "custom" &&
          current.htmlProfile.id === selected
            ? { kind: "make4ht" }
            : current.htmlProfile,
      };
    });
    select("");
  }

  return (
    <div className="profile-settings">
      <h4>{t(language, "settingsActiveProfiles")}</h4>
      <div className="settings-grid">
        <Select
          label={t(language, "useForPdf")}
          value={
            config.pdfProfile.kind === "custom" ? config.pdfProfile.id : ""
          }
          options={[
            { value: "", label: t(language, "builtinLatexmk") },
            ...config.customProfiles
              .filter((item) => item.target === "pdf")
              .map((item) => ({ value: item.id, label: item.id })),
          ]}
          onChange={(value) =>
            void onSave((current) => ({
              ...current,
              pdfEngineMode: value ? current.pdfEngineMode : "auto",
              pdfProfile: value
                ? { kind: "custom", id: value }
                : { kind: "latexmk", engine: "pdflatex" },
            }))
          }
        />
        <Select
          label={t(language, "useForHtml")}
          value={
            config.htmlProfile.kind === "custom" ? config.htmlProfile.id : ""
          }
          options={[
            { value: "", label: t(language, "builtinMake4ht") },
            ...config.customProfiles
              .filter((item) => item.target === "html")
              .map((item) => ({ value: item.id, label: item.id })),
          ]}
          onChange={(value) =>
            void onSave((current) => ({
              ...current,
              htmlProfile: value
                ? { kind: "custom", id: value }
                : { kind: "make4ht" },
            }))
          }
        />
      </div>
      <h4 className="settings-profile-editor-heading">{t(language, "settingsProfileEditor")}</h4>
      <div className="inline-search">
        <Select
          label={t(language, "profile")}
          value={selected}
          options={[
            { value: "", label: t(language, "newProfile") },
            ...config.customProfiles.map((item) => ({
              value: item.id,
              label: item.id,
            })),
          ]}
          onChange={select}
        />
        <Button onClick={() => select("")}>{t(language, "newProfile")}</Button>
      </div>
      <div className="settings-grid">
        <TextField
          label={t(language, "profileId")}
          value={draft.id}
          onChange={(event) => setDraft({ ...draft, id: event.target.value })}
        />
        <Select
          label={t(language, "target")}
          value={draft.target}
          options={[
            { value: "pdf", label: "PDF" },
            { value: "html", label: "HTML" },
          ]}
          onChange={(value) => setDraft({ ...draft, target: value })}
        />
        <TextField
          label={t(language, "executable")}
          value={draft.executable}
          onChange={(event) =>
            setDraft({ ...draft, executable: event.target.value })
          }
        />
        <TextField
          label={t(language, "workingDirectory")}
          value={draft.workingDirectory}
          onChange={(event) =>
            setDraft({ ...draft, workingDirectory: event.target.value })
          }
        />
        <TextField
          label={t(language, "outputPath")}
          value={draft.outputPath}
          onChange={(event) =>
            setDraft({ ...draft, outputPath: event.target.value })
          }
        />
        <TextAreaField
          label={t(language, "argumentsJson")}
          value={argsJson}
          onChange={(event) => setArgsJson(event.target.value)}
        />
        <TextAreaField
          label={t(language, "environmentLines")}
          value={environmentLines}
          onChange={(event) => setEnvironmentLines(event.target.value)}
        />
      </div>
      <div className="settings-actions">
        <Button
          kind="primary"
          onClick={() => void save().catch((error) => report(String(error)))}
        >
          {t(language, "saveProfile")}
        </Button>
        <Button
          kind="danger"
          disabled={!selected}
          onClick={() => void remove().catch((error) => report(String(error)))}
        >
          {t(language, "deleteProfile")}
        </Button>
      </div>
    </div>
  );
}
