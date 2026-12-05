import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Artifact, BuildEvent, UserSettings, Workspace } from "../bridge";

const mocks = vi.hoisted(() => ({
  api: {
    listTree: vi.fn(),
    listRecovery: vi.fn(),
    readDocument: vi.fn(),
    saveDocument: vi.fn(),
    formatDocument: vi.fn(),
    storeRecovery: vi.fn(),
    clearRecovery: vi.fn(),
    getArtifact: vi.fn(),
    getBuildTrustFingerprint: vi.fn(),
    startBuild: vi.fn(),
    getBuild: vi.fn(),
    preparePackageInstall: vi.fn(),
    installPackage: vi.fn(),
    lspOpenDocument: vi.fn(),
    lspChangeDocument: vi.fn(),
    lspPoll: vi.fn(),
  },
  events: new Map<string, (value: unknown) => void>(),
}));

vi.mock("../bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("../bridge")>();
  return {
    ...original,
    api: { ...original.api, ...mocks.api },
    onNative: async (name: string, handler: (value: unknown) => void) => {
      mocks.events.set(name, handler);
      return () => {
        if (mocks.events.get(name) === handler) mocks.events.delete(name);
      };
    },
  };
});

import { defaultSettings } from "../bridge";
import { useWorkspace } from "../model";

const settings = { ...defaultSettings, autoSave: true, previewMode: "idle", previewIdleMs: 1200 } satisfies UserSettings;

function workspace(id: string, mainDocument: string | null = "main.tex"): Workspace {
  return {
    workspaceId: id,
    rootName: id,
    rootPath: id,
    workspaceRevision: 1,
    candidates: [],
    projectConfig: {
      schemaVersion: 1,
      mainDocument,
      bibliographyFile: null,
      documentLanguage: "auto",
      pdfProfile: { kind: "latexmk", engine: "pdflatex" },
      htmlProfile: { kind: "make4ht" },
      customProfiles: [],
      outputDirectory: null,
    },
  };
}

function artifact(buildId = "last-good", workspaceRevision = 1): Artifact {
  return { artifactId: `${buildId}-artifact`, target: "pdf", dataBase64: "pdf", mimeType: "application/pdf", stale: false, buildId, workspaceRevision };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function buildEvent(buildId: string, workspaceRevision: number, state: BuildEvent["state"]): BuildEvent {
  return { workspaceId: "one", buildId, workspaceRevision, target: "pdf", profileId: "latexmk:pdflatex", state };
}

async function tick(milliseconds: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
}

async function openLiveProject(options: UserSettings = settings, project = workspace("one")) {
  const report = vi.fn();
  const view = renderHook(({ preferences }) => useWorkspace(preferences, report), { initialProps: { preferences: options } });
  await act(async () => view.result.current.loadWorkspace(project));
  await act(async () => view.result.current.configureAutoPreview(["pdf"], true));
  return { ...view, report };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.events.clear();
  mocks.api.listTree.mockResolvedValue({ entries: [], nextCursor: null, workspaceRevision: 1 });
  mocks.api.listRecovery.mockResolvedValue({ buffers: [] });
  mocks.api.readDocument.mockImplementation(async (_workspace: string, path: string) => ({
    path, content: `saved ${path}`, revision: `initial-${path}`, workspaceRevision: 1,
  }));
  let savedRevision = 1;
  mocks.api.saveDocument.mockImplementation(async (_workspace: string, path: string) => {
    const workspaceRevision = ++savedRevision;
    return { path, revision: `r${workspaceRevision}`, workspaceRevision };
  });
  mocks.api.storeRecovery.mockResolvedValue({ saved: true });
  mocks.api.clearRecovery.mockResolvedValue({ cleared: true });
  mocks.api.getArtifact.mockResolvedValue(artifact());
  mocks.api.getBuildTrustFingerprint.mockResolvedValue({ recipeFingerprint: null, trusted: true });
  mocks.api.startBuild.mockImplementation(async (request) => ({ state: "queued", buildId: `build-${request.workspaceRevision}` }));
  mocks.api.getBuild.mockImplementation(async (_workspace: string, buildId: string) => ({
    ...buildEvent(buildId, Number(buildId.slice(6)), "queued"), log: "", logSequence: 0, diagnostics: [],
  }));
  mocks.api.lspOpenDocument.mockResolvedValue({ opened: true });
  mocks.api.lspChangeDocument.mockResolvedValue({ changed: true });
  mocks.api.lspPoll.mockResolvedValue({ ready: true, events: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("live preview scheduling", () => {
  it("builds an empty visible PDF once and leaves hidden HTML alone", async () => {
    mocks.api.getArtifact.mockResolvedValue(null);
    const { result } = await openLiveProject();
    expect(mocks.api.getArtifact).toHaveBeenCalledTimes(1);
    expect(mocks.api.getArtifact).toHaveBeenCalledWith("one", "pdf");
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mainDocument: "main.tex", target: "pdf", reason: "idle", workspaceRevision: 1,
    }));
    expect(result.current.autoPreview.pdf).toBe("building");
    await tick(5_000);
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(1);
  });

  it("keeps a historical PDF on startup and rebuilds after a later edit is saved", async () => {
    const previous = { ...artifact("previous-run", 0), stale: true };
    mocks.api.getArtifact.mockResolvedValue(previous);
    const { result } = await openLiveProject();
    await tick(5_000);
    expect(result.current.artifacts.pdf).toEqual(previous);
    expect(mocks.api.getBuildTrustFingerprint).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();

    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "saved after restart"));
    await tick(1_200);
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      target: "pdf", reason: "idle", workspaceRevision: 2,
    }));
    expect(result.current.artifacts.pdf).toEqual(previous);
    mocks.api.getArtifact.mockResolvedValueOnce(artifact("build-2", 2));
    await act(async () => mocks.events.get("buildFinished")?.(buildEvent("build-2", 2, "succeeded")));
    expect(result.current.artifacts.pdf).toEqual(artifact("build-2", 2));
  });

  it("shares one writing pause across files and builds only after both saves finish", async () => {
    const main = deferred<{ path: string; revision: string; workspaceRevision: number }>();
    const chapter = deferred<{ path: string; revision: string; workspaceRevision: number }>();
    mocks.api.saveDocument.mockImplementation((_workspace: string, path: string) =>
      path === "main.tex" ? main.promise : chapter.promise);
    const { result } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); await result.current.openDocument("chapter.tex"); });
    act(() => result.current.changeDocument("main.tex", "unfinished"));
    await tick(600);
    act(() => {
      result.current.changeDocument("main.tex", "completed");
      result.current.changeDocument("chapter.tex", "chapter changes");
    });
    await tick(1_199);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    await tick(1);
    expect(mocks.api.saveDocument).toHaveBeenCalledTimes(2);
    expect(mocks.api.saveDocument).toHaveBeenCalledWith("one", "main.tex", "completed", "initial-main.tex");
    expect(mocks.api.saveDocument).toHaveBeenCalledWith("one", "chapter.tex", "chapter changes", "initial-chapter.tex");
    await act(async () => chapter.resolve({ path: "chapter.tex", revision: "r3", workspaceRevision: 3 }));
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    await act(async () => main.resolve({ path: "main.tex", revision: "r2", workspaceRevision: 2 }));
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRevision: 3 }));
    expect(result.current.documents["main.tex"].dirty).toBe(false);
    expect(result.current.documents["chapter.tex"].dirty).toBe(false);
    await tick(1_200);
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(1);
  });

  it("autosaves the original text and builds the saved revision when formatting fails", async () => {
    const formatError = { code: "FORMAT_PERL_MODULE_MISSING", localizationKey: "formatPerlModuleMissing", detail: "YAML::Tiny" };
    mocks.api.formatDocument.mockRejectedValueOnce(formatError);
    const { result, report } = await openLiveProject({ ...settings, language: "de", formatOnSave: true });
    await act(async () => { await result.current.openDocument("main.tex"); });
    const content = "\\begin{itemize}\n\\item Änderung\n\\end{itemize}\n";
    act(() => result.current.changeDocument("main.tex", content));
    await tick(1_200);
    expect(mocks.api.formatDocument).toHaveBeenCalledExactlyOnceWith("one", "main.tex", content);
    expect(mocks.api.saveDocument).toHaveBeenCalledExactlyOnceWith("one", "main.tex", content, "initial-main.tex");
    expect(result.current.documents["main.tex"]).toMatchObject({ content, dirty: false });
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRevision: 2 }));
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("gespeichert. In der Perl-Installation für latexindent fehlt das Modul YAML::Tiny."));
  });

  it("discards a formatter failure for an earlier draft and saves the later formatted edit", async () => {
    const earlierFormat = deferred<{ content: string }>();
    mocks.api.formatDocument.mockReturnValueOnce(earlierFormat.promise).mockResolvedValueOnce({ content: "formatted latest" });
    const { result, report } = await openLiveProject({ ...settings, formatOnSave: true });
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "first draft"));
    await tick(1_200);
    expect(mocks.api.formatDocument).toHaveBeenCalledTimes(1);
    act(() => result.current.changeDocument("main.tex", "latest draft"));
    await act(async () => earlierFormat.reject(new Error("Late formatting failure")));
    expect(report).not.toHaveBeenCalled();
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    await tick(1_200);
    expect(mocks.api.saveDocument).toHaveBeenCalledExactlyOnceWith("one", "main.tex", "formatted latest", "initial-main.tex");
  });

  it("saves plain text without passing it to the LaTeX formatter", async () => {
    const { result } = await openLiveProject({ ...settings, formatOnSave: true, previewMode: "manual" });
    await act(async () => { await result.current.openDocument("notes.md"); });
    act(() => result.current.changeDocument("notes.md", "  Markdown keeps its indentation"));
    await tick(1_200);
    expect(mocks.api.formatDocument).not.toHaveBeenCalled();
    expect(mocks.api.saveDocument).toHaveBeenCalledExactlyOnceWith("one", "notes.md", "  Markdown keeps its indentation", "initial-notes.md");
  });

  it("skips a superseded trust check and keeps the last PDF when a running build becomes stale", async () => {
    const firstTrust = deferred<{ recipeFingerprint: null; trusted: true }>();
    mocks.api.getBuildTrustFingerprint.mockReturnValueOnce(firstTrust.promise);
    const { result } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "first draft"));
    await tick(1_200);
    expect(mocks.api.getBuildTrustFingerprint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRevision: 2 }));
    act(() => result.current.changeDocument("main.tex", "second draft"));
    await act(async () => firstTrust.resolve({ recipeFingerprint: null, trusted: true }));
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    await tick(1_200);
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRevision: 3 }));

    act(() => result.current.changeDocument("main.tex", "third draft"));
    mocks.api.getArtifact.mockResolvedValueOnce(artifact("build-3", 3));
    await act(async () => mocks.events.get("buildFinished")?.(buildEvent("build-3", 3, "succeeded")));
    expect(result.current.artifacts.pdf).toMatchObject({ artifactId: "last-good-artifact", stale: true });
    expect(mocks.api.getArtifact).toHaveBeenCalledTimes(1);

    await tick(1_200);
    expect(mocks.api.startBuild).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceRevision: 4 }));
    mocks.api.getArtifact.mockReset().mockResolvedValue(artifact("build-4", 4));
    await act(async () => mocks.events.get("buildFinished")?.(buildEvent("build-4", 4, "succeeded")));
    expect(result.current.artifacts.pdf).toMatchObject({ artifactId: "build-4-artifact", stale: false });
  });

  it("leaves trust approval to the manual build", async () => {
    mocks.api.getArtifact.mockResolvedValue(null);
    mocks.api.getBuildTrustFingerprint.mockResolvedValue({ recipeFingerprint: "recipe", trusted: false, reviewText: "project recipe" });
    const { result, report } = await openLiveProject();
    expect(result.current.autoPreview.pdf).toBe("trustRequired");
    expect(result.current.trustRequest).toBeNull();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    await act(async () => result.current.startBuild("pdf", "manual"));
    expect(result.current.trustRequest).toMatchObject({ fingerprint: "recipe", request: { reason: "manual" } });
  });

  it("keeps package confirmation quiet and never installs from a superseded background failure", async () => {
    const pending = deferred<{ token: string; packages: string[]; canInstall: boolean; requiresConfirmation: boolean }>();
    mocks.api.preparePackageInstall.mockReturnValue(pending.promise);
    const { result, rerender } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "needs a package"));
    await tick(1_200);
    const failure = buildEvent("build-2", 2, "failed");
    mocks.api.getBuild.mockResolvedValueOnce({ ...failure, diagnostics: [], log: "Missing package", missingPackage: "example.sty" });
    await act(async () => mocks.events.get("buildFinished")?.(failure));
    expect(result.current.autoPreview.pdf).toBe("packagesRequired");
    expect(result.current.packageRequest).toBeNull();
    expect(mocks.api.preparePackageInstall).not.toHaveBeenCalled();

    act(() => result.current.changeDocument("main.tex", "still needs a package"));
    rerender({ preferences: { ...settings, packageInstallMode: "automatic" } });
    mocks.api.startBuild.mockResolvedValueOnce({ state: "queued", buildId: "automatic-package-build" });
    await tick(1_200);
    const secondFailure = buildEvent("automatic-package-build", 3, "failed");
    mocks.api.getBuild.mockResolvedValueOnce({ ...secondFailure, diagnostics: [], log: "Missing package", missingPackage: "example.sty" });
    await act(async () => mocks.events.get("buildFinished")?.(secondFailure));
    expect(mocks.api.preparePackageInstall).toHaveBeenCalledExactlyOnceWith("one", "example.sty", "main.tex", 3);
    expect(result.current.packagePreparation).toBeNull();
    act(() => result.current.changeDocument("main.tex", "package removed"));
    await act(async () => pending.resolve({ token: "batch", packages: ["example"], canInstall: true, requiresConfirmation: false }));
    expect(mocks.api.installPackage).not.toHaveBeenCalled();
    expect(result.current.packageRequest).toBeNull();
  });

  it("retains the last PDF through a failed live build and replaces it after a correction", async () => {
    const { result, report } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "\\textbf{"));
    await tick(1_200);
    const failure = buildEvent("build-2", 2, "failed");
    mocks.api.getBuild.mockResolvedValueOnce({ ...failure, diagnostics: [], log: "Runaway argument", message: "Runaway argument" });
    await act(async () => mocks.events.get("buildFinished")?.(failure));
    expect(result.current.autoPreview.pdf).toBe("failed");
    expect(result.current.artifacts.pdf).toMatchObject({ artifactId: "last-good-artifact", stale: true });
    expect(result.current.diagnostics).toContainEqual(expect.objectContaining({ severity: "error", message: "Runaway argument" }));
    expect(report).not.toHaveBeenCalled();
    await tick(2_400);
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(1);

    act(() => result.current.changeDocument("main.tex", "\\textbf{done}"));
    await tick(1_200);
    const success = buildEvent("build-3", 3, "succeeded");
    mocks.api.getBuild.mockResolvedValueOnce({ ...success, diagnostics: [], log: "success" });
    mocks.api.getArtifact.mockResolvedValueOnce(artifact("build-3", 3));
    await act(async () => mocks.events.get("buildFinished")?.(success));
    expect(mocks.api.startBuild).toHaveBeenCalledTimes(2);
    expect(result.current.artifacts.pdf).toMatchObject({ artifactId: "build-3-artifact", stale: false });
    expect(result.current.diagnostics).toHaveLength(0);
  });

  it("honors disabled auto-save and keeps auto-save usable with manual builds", async () => {
    const { result, rerender } = await openLiveProject({ ...settings, autoSave: false });
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "unsaved edits"));
    await tick(2_400);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();

    rerender({ preferences: { ...settings, previewMode: "manual" } });
    await tick(1_200);
    expect(mocks.api.saveDocument).toHaveBeenCalledExactlyOnceWith("one", "main.tex", "unsaved edits", "initial-main.tex");
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
    await act(async () => result.current.startBuild("pdf", "manual"));
    expect(mocks.api.startBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceRevision: 2, reason: "manual" }));
  });

  it("keeps the visible artifact when switching to manual mode while a live PDF download is pending", async () => {
    const replacement = deferred<Artifact>();
    const { result, rerender } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => result.current.changeDocument("main.tex", "live revision"));
    await tick(1_200);
    mocks.api.getArtifact.mockReturnValueOnce(replacement.promise);
    await act(async () => mocks.events.get("buildFinished")?.(buildEvent("build-2", 2, "succeeded")));
    rerender({ preferences: { ...settings, previewMode: "manual" } });
    await act(async () => replacement.resolve(artifact("build-2", 2)));
    expect(result.current.artifacts.pdf).toMatchObject({ artifactId: "last-good-artifact", stale: true });
    expect(result.current.autoPreview.pdf).toBeUndefined();
  });

  it("waits for composition to finish and drops a pending save when switching workspaces", async () => {
    const { result } = await openLiveProject();
    await act(async () => { await result.current.openDocument("main.tex"); });
    act(() => {
      result.current.setDocumentComposing("main.tex", true);
      result.current.changeDocument("main.tex", "composing text");
    });
    await tick(2_400);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    act(() => result.current.setDocumentComposing("main.tex", false));
    await tick(1_199);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    await act(async () => result.current.loadWorkspace(workspace("two")));
    await tick(1_200);
    expect(mocks.api.saveDocument).not.toHaveBeenCalled();
    expect(mocks.api.startBuild).not.toHaveBeenCalled();
  });
});
