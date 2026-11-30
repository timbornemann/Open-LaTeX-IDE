# ADR 0016: Live builds from auto-saved sources

- **Status:** Accepted
- **Date:** 2026-11-30
- **Refines:** [ADR 0003](0003-tex-build.md), [ADR 0004](0004-previews.md), and [ADR 0012](0012-batch-package-installation.md)

## Context

Authors need a current PDF beside the editor. Starting builds during a burst of input wastes compiler work and can surface errors while a command is still being typed. Opening a preview should also work before an author edits the project.

## Decision

Auto-save and live preview share a writing pause of 1,200 ms by default. Later input restarts the pause. The build can start when the relevant atomic saves finish and uses their saved workspace revision. Personal settings retain manual saving and the existing preview triggers.

In live mode a visible empty PDF starts its first build with a resolved main document. Load the last good preview when one is available. Automatic updates are scoped to visible generated previews, and the native coordinator keeps one compiler process tree per workspace. Requests for older revisions are superseded. Reopening a canonical workspace in the same process advances its native revision so abandoned requests and retained results remain distinguishable from current work.

Keep the last successful preview visible while a replacement builds or loads. Failed, canceled, and stale results leave that preview in place. The editor keeps focus during background work. Required main document choices, trust approval, and package confirmation are shown as status while editing. The manual build opens the applicable chooser or approval. An explicitly enabled automatic package policy continues to use exact batches for current build failures under [ADR 0012](0012-batch-package-installation.md).

## Consequences

Live builds use the same typed native commands, distribution, and trust checks as manual builds. Scheduling needs to check the frontend workspace session, the saved workspace revision, and any later editor changes before applying an asynchronous result. Compile time still depends on the project and selected TeX tools.
