import type { Workspace } from "./bridge";

export function effectiveMainDocument(workspace: Workspace | null | undefined): string | null {
  if (!workspace) return null;
  return workspace.mainDocumentResolution === undefined
    ? workspace.projectConfig.mainDocument
    : workspace.mainDocumentResolution?.path ?? null;
}
