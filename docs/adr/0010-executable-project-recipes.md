# ADR 0010: Executable project recipe files

- **Status:** Accepted
- **Date:** 2026-09-28
- **Supersedes:** The automatic `.latexmkrc` loading assumption in [ADR 0003](0003-tex-build.md) and the recipe-fingerprint scope in [ADR 0006](0006-project-state-and-trust.md). The prior records remain unchanged.

## Context

`.latexmkrc` contains executable Perl, `filename.mk4` contains executable Lua, and make4ht also loads `.make4ht` configuration files from the current directory and its ancestors. Treating these as passive configuration would allow an opened project to run arbitrary instructions during an otherwise built-in build. Assistants may propose `.latexmkrc` edits for makeindex, glossaries, or nomenclature build dependencies.

## Decision

Built-in latexmk builds always use `-norc` to suppress automatic system, user, and project RC files. A project `.latexmkrc` is passed explicitly through `-r` only after a recorded trust decision for the canonical workspace and exact script content. Shell escape and custom executable profiles also need a recipe fingerprint. IDE engine and output choices are passed after the approved RC to take precedence. The UI shows relevant conflicting options before running.

Built-in make4ht builds pass an IDE-owned empty build file through `-e`, suppressing the default project `.mk4`. Selecting the project `.mk4` requires the same content-bound trust. Because make4ht can load `.make4ht` scripts from the working directory and ancestors, their discovered contents are included in the trust fingerprint. A changed script invalidates trust. The build directory and output directory both point to the approved hidden workspace build area.

Assistant edits are pure plans containing source and `.latexmkrc` diffs. Applying them uses multi-file revision preconditions, including a precondition that a newly created `.latexmkrc` did not exist in the snapshot. The app does not automatically run the changed RC. The user reviews the executable recipe and records trust for its new fingerprint before a build can load it. Existing unrecognized custom rules require manual merge.

## Consequences

Untrusted projects can still use the built-in PDF/HTML profiles without running project recipe files when make4ht has no discovered `.make4ht` configuration. Projects depending on RC or build scripts show a trust action and may need a manual merge. Changes to any trusted script prompt again. A global make4ht configuration outside the project may need explicit user trust when it would be loaded. Packaging and integration tests must cover these files as executable inputs.

## References

- [latexmk manual](https://texdoc.org/serve/latexmk/0)
- [make4ht documentation](https://ctan.org/tex-archive/support/make4ht?lang=en)
