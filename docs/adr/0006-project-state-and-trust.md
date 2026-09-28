# ADR 0006: Project state, personal state, and trust

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

Main-document and build choices should travel with a project, while window layout and trust are personal. Generated TeX files should not clutter the explorer or enter version control accidentally. Opening a downloaded project must not run its own commands without a user decision.

## Decision

Store shareable choices in versioned `.open-latex-ide/project.json`: main file, profiles, bibliography target, document language, and output override. Store theme, layout, keybindings, auto-save/preview preferences, distribution path, recent folders, recovery data, and trust decisions in per-user app data. Put generated output under `.open-latex-ide/build/` and ignore that subfolder through a local `.open-latex-ide/.gitignore`. Keep project paths relative and reject paths escaping the workspace for ordinary operations.

Project-defined commands and shell escape require a recorded trust decision. Bind trust to the normalized folder and the executable recipe fingerprint; changes to the recipe require renewed trust. Reopening an already open folder focuses its existing window. All multi-file source edits require a diff and revision preconditions.

## Consequences

Projects remain portable without copying personal UI choices or trust. The app needs schema migration, invalid-config recovery, path normalization, and a clear UI for trust changes. A hidden IDE directory exists in the project, with generated content ignored.

## Alternatives considered

- **All settings in app data:** collaborators lose main-document and build choices.
- **All settings in the project:** personal state and trust would be shared incorrectly.
- **Run project commands by default:** creates an avoidable execution risk.
