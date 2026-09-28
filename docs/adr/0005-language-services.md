# ADR 0005: Project intelligence and offline language checking

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

The first release needs project-aware commands, labels, citations, symbols, diagnostics, German/English spelling, and grammar. Document text should not leave the computer. A full local grammar runtime is larger and more memory-intensive than the core editor, so startup cost matters.

## Decision

Bundle TexLab for LaTeX/BibTeX project intelligence and LTeX+ with its local runtime for spelling and grammar. Run each as a supervised backend child process over LSP/stdio. Start TexLab for the opened workspace; start LTeX+ lazily on a supported open document and check incrementally. Merge diagnostics by source without losing their origin. Use document language hints with a project override; release-quality tests cover German and English. Run `latexindent` through the selected toolchain or a configured executable for manual formatting; format-on-save is opt-in.

## Consequences

The installer includes substantial language resources, but the editor can become usable before grammar starts. The backend must handle process crashes, restarts, document resynchronization, and large-file throttling. Typing, saving, and building continue if either server is unavailable. Bundled binaries and their dependencies require a release-time license and attribution audit.

## Alternatives considered

- **Build all language intelligence in-house:** duplicates mature LaTeX analysis and expands maintenance.
- **Online grammar service:** conflicts with the local-first privacy requirement.
- **Require users to install language servers:** makes promised first-release features unreliable.

See [TexLab](https://github.com/latex-lsp/texlab) and [LTeX+ LS](https://github.com/ltex-plus/ltex-ls-plus).
