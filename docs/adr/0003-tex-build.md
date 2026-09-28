# ADR 0003: Installed TeX distributions and controlled builds

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

Users should compile with an existing MiKTeX or TeX Live installation, including TinyTeX. Documents may require pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX/Biber, custom tools, or missing packages. Live preview must not launch overlapping compilers or replace a good artifact with a failed one.

## Decision

Do not bundle a TeX distribution. Detect installed toolchains and allow a manual path. Use `latexmk` profiles for the three PDF engines and project-defined custom profiles for specialized workflows. The Rust build coordinator serializes one process tree per workspace, tags results with build and source revisions, cancels stale work, streams logs/diagnostics, and promotes only validated successful artifacts. Store generated output in `.open-latex-ide/build/` by default; respect compatible `.latexmkrc` settings and surface conflicts.

Missing-package policy has `confirm` (default), `automatic` with progress, and `never` modes. Distribution adapters avoid duplicate native/IDE prompts and provide manual instructions when rights or tooling prevent installation. Custom project commands and shell escape require project trust; standard builds leave shell escape off. Commands use executable and argument arrays rather than interpolated shell strings.

## Consequences

The app remains dependent on an installed, correctly configured TeX distribution. Adapter tests must cover both distributions, multiple installs, package-manager permission failures, and cancellation. A build failure keeps the last successful preview with a stale indicator.

## Alternatives considered

- **Bundled TeX distribution:** much larger installer and ongoing package-maintenance burden.
- **Direct engine invocation only:** would require the app to reimplement multi-pass and bibliography orchestration.

See [latexmk manual](https://tug.ctan.org/support/latexmk/latexmk.pdf), [MiKTeX package installation](https://docs.miktex.org/manual/autoinstall.html), and [TeX Live tlmgr](https://tug.org/texlive/doc/tlmgr.html).
