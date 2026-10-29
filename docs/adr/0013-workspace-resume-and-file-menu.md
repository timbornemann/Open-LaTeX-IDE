# ADR 0013: Workspace resume and File menu opening

- **Status:** Accepted
- **Date:** 2026-10-29
- **Refines:** ADR 0006 and ADR 0007

## Context

The application restores editor tabs and groups for a workspace, but it must also decide which project to open on cold start. File menu operations need a safe point for an unsaved-change decision before changing workspace ownership. A file selected outside the current project needs a predictable folder.

## Decision

Keep a versioned, personal `resume.json` separate from recent projects and user settings. The first read migrates the newest legacy recent project only if this file is absent. An explicit null remains an empty resume target. `restoreLastWorkspace` defaults to true, including for older settings. An ordinary cold start restores one last-used project in the first window. Explicit `--open` takes precedence. Missing, unreadable, or invalid resume data leaves the welcome screen and presents a localized recoverable error; it never opens another recent project automatically.

Successful opens and activation of a project window update the target. Explicit project close chooses the most recently active remaining project or null. Closing a window normally preserves the target. Files, tabs, and editor groups remain personal UI session data.

The File menu opens folders in the current window by default, with an explicit new-window choice. Native folder/file pickers and known recent entries are the only path authorization sources. A selected file inside the current canonical workspace opens as a relative tab; an external file opens its immediate parent folder. Existing owners are focused rather than duplicated. The backend retains a requested-file ID until the owning frontend confirms it opened the tab, including across webview initialization.

The typed prepare/complete/cancel sequence validates target selection before the frontend asks about dirty buffers. Tokens are scoped to their caller and current workspace, are single-use, and are revalidated on completion. Opening preflights target access and watcher readiness before replacing an owner. Old services are stopped only after activation succeeds. A later manual choice wins over an in-flight startup restoration.

## Consequences

The frontend can keep dirty buffers intact when a picker is canceled or a target cannot open. The backend needs short-lived token state, serialized owner changes, and ordered persistence for focus events. A failed resume is visible but does not make startup fatal.

## Alternatives considered

- **Use only the recent-project list for restoration:** this cannot distinguish a deliberately empty resume target from a first run, and closing a project could silently reopen it.
- **Always open projects in new windows:** this makes ordinary File menu navigation accumulate windows and bypasses the familiar current-window workflow.
