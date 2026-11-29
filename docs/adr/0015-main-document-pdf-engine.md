# ADR 0015 — Main-document PDF engine selection

- **Status:** Accepted
- **Date:** 2026-11-29
- **Refines:** [ADR 0003](0003-tex-build.md) and [ADR 0010](0010-executable-project-recipes.md)

## Context

LaTeX projects may declare their expected PDF engine in a `% !TeX program` comment. Many existing IDE projects have the former default of pdfLaTeX stored in their project file. That default can fail when a document expects a Unicode engine.

## Decision

Add optional `pdfEngineMode` to the existing project schema. New projects use automatic mode. With no stored mode, the former pdfLaTeX default uses automatic mode and built-in XeLaTeX and LuaLaTeX choices retain their existing behavior. Explicit manual selections and custom profiles take precedence.

In automatic mode, the backend checks the saved, validated main file. Read at most 64 lines and 64 KiB of its initial blank and comment header. Match `% !TeX program = …` case-insensitively and accept the first supported value among `pdflatex`, `xelatex`, and `lualatex`. Use the configured built-in engine as a fallback. Opening a project or resolving its engine leaves the project file untouched.

Supply the effective engine to the fixed latexmk profile before checking trust and scheduling the build. Existing rules still govern executable recipes and shell escape. Build status and the engine selector use the backend's saved-revision resolution.
