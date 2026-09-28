# ADR 0002: CodeMirror 6 editor core

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

The application needs multiple source tabs and groups, syntax highlighting, snippets, diagnostics, search, and project-aware LaTeX help. The editor must remain responsive in large projects and allow a visual design distinct from VS Code.

## Decision

Use CodeMirror 6 for text editing. Wrap it in a single shared Editor component and compose language support, completion, diagnostics, and keymaps as extensions. Keep file buffers and revisions in an application document model; editor instances are views of those buffers. Add LaTeX/BibTeX syntax and local snippets in the frontend. Connect TexLab and LTeX+ through the backend LSP supervisor rather than embedding server logic in components.

## Consequences

Some VS Code behaviors must be implemented explicitly, including keybinding compatibility, cross-file LSP actions, and editor-to-preview navigation. The modular editor can load only needed features and allows central styling. Tests must cover multiple views of one document, undo history, IME input, large files, and extension restarts.

## Alternatives considered

- **Monaco:** familiar VS Code behavior but a larger editor platform than needed for the chosen UI.
- **Custom editor:** too much risk around input methods, accessibility, selection, and undo.

See [CodeMirror reference](https://codemirror.net/docs/ref/) and [completion example](https://codemirror.net/examples/autocompletion/).
