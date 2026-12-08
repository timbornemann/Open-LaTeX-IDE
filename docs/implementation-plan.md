# Implementation plan

## Delivery rule

Development may use internal milestones. The first **public** release includes the full version-1 workflows in [the product specification](product.md) and verified Windows 10/11 x64 and Linux x64 packages. Do not label an incomplete milestone as the first release. Each stage below has an exit gate, and later stages may start when their dependencies are stable enough to support integration.

The technical contracts are in [architecture.md](architecture.md), visual contracts in [design-system.md](design-system.md), and decisions in [the ADR index](adr/README.md). A change to one contract updates the other affected documents before implementation drifts.

## Stage 0 — documented foundation

**Deliver:** README, product specification, architecture, design system, this plan, AGENTS.md, and accepted ADRs. No application code.

**Exit gate:** All version-1 functions and deliberate boundaries are represented, internal links resolve, ADRs agree with the specifications, and the docs make current repository status clear. Review project format, process trust, local privacy, and release assumptions before scaffolding.

## Stage 1 — app shell and shared UI

**Deliver:** Tauri 2/Rust backend, React/TypeScript frontend, strict type checking, typed command bridge, DE/EN localization, settings storage, token engine, theme import/export validation, shared component library, and a component catalog. Add the window shell, rail, splitters, tabs, command palette, status bar, and a settings dialog with category navigation. The app opens with placeholder content; no TeX build is claimed.

**Exit gate:** The shell runs on Windows 10/11 x64. Light, dark, system, and imported themes switch safely. Shared components show their states and support keyboard operation. At 200% zoom users can reach the File menu, its recent submenu, and the command palette. The activity rail can reveal a collapsed sidebar, and the palette can open either project search or the active editor's find and replace panel. Reduced motion works. An invalid theme keeps the active theme. Build and test commands are documented in README when they first exist.

## Stage 2 — projects, files, and editing

**Deliver:** One-folder-per-window management, project configuration migration/validation, file tree, tabs and editor groups, CodeMirror LaTeX/BibTeX modes, auto-save and recovery, external-change conflicts, templates, project-wide search/replace, outline placeholder, file previews, file operations, and reviewed path updates. Add the user-opened project terminal and configurable shortcuts.

Project opening in this stage also includes the guarded File menu flow and personal last-project restoration in [ADR 0013](adr/0013-workspace-resume-and-file-menu.md). An ordinary start resumes one project unless disabled; file and folder choices use prepare/complete/cancel so an unsaved-change decision precedes ownership changes. Current-window replacement is the default, with an explicit new-window option.

Keep one undo and redo history per open buffer for the workspace session. Verify tab switches, simultaneous views of the same file, saves, and resets after the last tab closes or the disk version is accepted.

Verify dragging files and folders between Explorer directories and to the project root. An invalid or occupied destination leaves the source in place. Reference changes go through the existing review and open tabs follow successful moves.

Verify dropping a project image and a system file-manager image into a LaTeX editor. Existing project images are reused, external imports preserve occupied paths, and an included source uses the path relative to the main document. Verify Tab navigation and Undo for the inserted figure.

Verify that Explorer file pins reorder only files in their own directory, are restored with the project, and follow successful Explorer moves and renames.

**Exit gate:** An existing multi-file project opens without destructive restructuring. The Explorer supports create, rename, move, copy, and delete, and reviews affected import paths. Expanding or refreshing a branch preserves other visible rows and the scroll anchor. Editor tabs scroll, reorder, and restore their pins. Canceling a bulk close leaves all views and buffers available. A dirty external-edit conflict preserves both versions, and recovery survives an abnormal shutdown. A 5,000-file fixture keeps tree and search responsive.

## Stage 3 — TeX builds and previews

Resolve the main document from an explicit project choice or the bounded saved-source scan. A missing main document opens the chooser before a manual build. Use the effective main document's saved PDF engine hint for automatic profiles. Show distinct and complete build findings in Problems with position, source, filters, sorting, and copy actions. Present PDF.js pages as a continuous vertical stack, render page content near the viewport, and keep the current page and SyncTeX navigation in step with scrolling. An inverse jump highlights the source line beside the retained PDF.

Expose embedded PDF bookmarks in a collapsible, resizable right-hand panel in each PDF tab. Exercise nested destinations, a PDF without bookmarks, and a live-build replacement while a bookmark is resolving. Show indeterminate build progress with observed `latexmk` passes and preserve the last successful PDF during a new build.

In the default live mode, build the visible empty PDF when a main document is available. Start later updates after the writing pause and the associated saves. Coalesce background requests by target and saved revision. Keep the prior preview and editor focus when a background build fails or needs user action.

Verify that reopening an existing project recovers its generated PDF and leaves the idle build waiting for a later change. Verify a missing or invalid PDF still allows the first visible build.

**Deliver:** MiKTeX and TeX Live/TinyTeX detection and override, built-in latexmk profiles, custom-profile trust, package policy adapters, serialized/cancelable builds, logs and diagnostics, PDF.js viewer, SyncTeX forward/inverse navigation, make4ht HTML output, and isolated HTML preview. Add artifact retention and PDF export/print.

**Exit gate:** Test real installations of both distributions with pdfLaTeX, XeLaTeX, LuaLaTeX, BibTeX, Biber, and make4ht. Verify all three automatic preview modes and manual build. Exercise the first visible PDF, a burst of multi-file edits, typing during a build, a project reopened in the same window, and correction after a broken live build. A project with several known missing packages presents one exact, deduplicated confirmation when requested, installs sequentially with indexed progress, and rebuilds once. Changed sources, cancellation, manager failure, and unresolved dynamic dependencies are handled without expanding that approval. Missing package/tool, canceled build, broken TeX, and stale result preserve the last good artifact. Untrusted recipes and shell escape do not run.

## Stage 4 — language and writing assistance

**Deliver:** Bundled TexLab and LTeX+ supervision, project-aware completion and navigation, references/citations/outline, merged diagnostics, snippets, math symbol search and formula preview, German/English local spelling and grammar, personal dictionary, and latexindent integration.

The sidebar outline follows the effective main document and its included files in source order. Test that the tree works before any file is opened, picks up saved and unsaved chapter changes, and opens an included source without changing the project's build or saving it.

Current completion merges version-guarded TexLab suggestions with built-ins and a bounded index of static project declarations, including unsaved imported buffers. That index also supplies original source excerpts and jump targets for custom-command previews. Complex TeX expansion remains outside this index.

Verify insertion of required braces, keyboard navigation between arguments, and contextual hints for typed and completed commands. Verify file suggestions inside path arguments with a nested main document, a partial directory name, and a stopped language service. Keep existing arguments, bibliography and label completion, and the active undo history intact.

Run the real TexLab sidecar against labels with one macro, adjacent macros, and an expl3 sequence expression. These complete labels should produce no brace diagnostics. An unclosed label must still produce a missing-brace diagnostic.

Run the local LTeX+ sidecar in German on expl3 declarations and a key definition alongside a misspelling in prose and a caption. Verify that only the prose and caption receive spelling results. Repeat after an unsaved edit and verify that the correction still targets the matching source text.

**Exit gate:** Included files and large bibliographies produce useful completion without blocking typing. Grammar starts lazily, remains offline, and survives server restart. Formatting is manual by default; format-on-save requires an explicit setting. The editor/build continue when either language server is unavailable.

## Stage 5 — research and guided project changes

**Deliver:** BibTeX/Biber project workflow, read-only local Zotero search and selective citation import, key-collision review, and index, glossary, and nomenclature assistants with file diffs and build-step proposals.

**Exit gate:** Browse and filter a paged Zotero library containing attachments and nested collections. Preview import into an existing or explicitly new `.bib` with and without inserting a citation. Zotero import changes only the chosen project files, handles collisions, and rejects stale previews. Zotero-unavailable projects remain fully editable. Assistants support a complete example for each feature and cancel without changing files. Multi-file application is transactional and rejects stale snapshots.

## Stage 6 — hardening and release

**Deliver:** Performance tuning, accessibility and localization review, release fixtures, an automated GitHub Release pipeline for Windows NSIS and Linux AppImage, signed updater artifacts, privacy and license audit, user documentation, and support diagnostics that stay local. Publish through GitHub Releases only after the full gate passes.

**Exit gate:** Every acceptance case in [product.md](product.md) passes on Windows 10/11 x64 and all applicable cases pass on a clean Linux x64 desktop. Test cold start, typing, tree, search, 1,000-page PDF behavior, and grammar memory/startup on the 16-GB reference machine. Record the Windows install/uninstall cycle, the Linux AppImage launch, first-run TeX detection, an update between signed versions on each platform, update-signature rejection, offline editing, all bundled-component notices, and absence of document text in update requests.

## Test strategy

| Layer | Examples | First required |
| --- | --- | --- |
| Unit | Project-schema validation, path containment, root detection, recipe parsing, build coalescing, theme contrast, citation-key collision | Stages 1–3 |
| Component | Shared states, focus behavior, panel resizing, settings navigation, DE/EN expansion, theme fallback, visible caret and selection, contextual editor actions, document find and replace | Stages 1–2 |
| Integration | Atomic save/conflict, version-guarded quick fixes and undo, MiKTeX/TeX Live adapters, LSP restart, continuous PDF scrolling and SyncTeX mapping across pages, make4ht assets, Zotero local API, assistant transaction | Stages 2–5 |
| End to end | Create/open/write/build/preview/export; missing package; failed build; untrusted recipe; offline Zotero; signed update; Windows upgrade with legacy runtime in use and blocked current runtime overwrite | Stages 3–6 |
| Performance | 5,000-file tree, 10,000-entry bibliography, 1,000-page PDF, cold start and typing on the reference machine | Stages 2–6 |

CI should run formatting, type checks, unit/component tests, and documentation link checks on every change. Windows integration fixtures run when a stage introduces the relevant TeX dependency. Release candidates run the full matrix on clean Windows 10 and 11 x64 environments with MiKTeX and TeX Live/TinyTeX.

## Risks and controls

| Risk | Control |
| --- | --- |
| Bundled offline grammar increases installer size and RAM use | Start LTeX+ lazily; measure core startup separately; document installer size before release |
| HTML conversion differs from PDF for custom packages | Keep make4ht errors isolated; show its log and preserve prior HTML; test representative documents |
| TeX package installation needs rights or a configured repository | Prompt by default, respect native managers, and give manual steps after failure |
| Large projects overload indexing or grammar checking | Virtualize tree, stream search, debounce language checks, and run book-sized fixtures from Stage 2 onward |
| Custom recipes or generated HTML execute unsafe content | Require project trust, pass argument arrays, isolate HTML assets and scripts, test path containment |
| Third-party bundle obligations or updater signing block release | Audit and record licenses early; keep signing material outside the repository and verify signed artifacts in the release gate |

## Handoff for each implementation stage

Every stage ends with a short record of completed behavior, relevant files, test commands/results, unresolved risks, and documentation/ADR changes. The next stage uses this record and the current specifications rather than assuming an earlier milestone is complete.

### 2026-10-29 — Stage 2 workspace session and File menu increment

Implemented [ADR 0013](adr/0013-workspace-resume-and-file-menu.md): an application-themed, localized File menu shares actions with shortcuts and the command palette; guarded file/folder opening supports current-window replacement, explicit new-window opening, recent projects, and last-project restoration. Save, recovery, and Cancel decisions precede project replacement. Explicit Close project returns the current window to welcome and clears that project's resume target. The frontend work is in `src/App.tsx`, `src/Menu.tsx`, `src/FileMenu.tsx`, `src/model.ts`, and `src/bridge.ts`; the backend contract and ownership work is in `src-tauri/src/lib.rs`, `src-tauri/src/config.rs`, and `src-tauri/src/workspace.rs`. The product, architecture, design-system, and user-guide documentation was updated.

| Check | Result |
| --- | --- |
| `pnpm test` | 150 passed across 33 files |
| `pnpm typecheck` | Passed |
| `pnpm build` | Passed with a bundle-size warning |
| `cargo test --manifest-path crates/latex-services/Cargo.toml` | 15 unit and 31 integration tests passed in the configured environment |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 66 passed; 3 pre-existing ignored |
| `cargo build --manifest-path src-tauri/Cargo.toml` and `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` | Passed with the standard target directory |

Bounded native Windows checks used isolated A/B projects: launching with `--open A` opened A with its existing `main.tex` tab; F10 opened the File menu; Ctrl+Shift+O opened a native folder picker; Recent projects switched A to B in the same window (same HWND); `chapter.tex` opened; Close window preserved B as the resume target; a new no-argument launch restored B, its tab, and two editor groups; Close project showed welcome, disabled dependent actions, and cleared `resume.json`. English/light and German/dark catalog menus, submenu keyboard navigation, and Escape focus return were visually checked. The native picker was not completed by automation, and the full external-file handoff was not exercised end to end. An initial native failure exposed missing Tauri ACL entries; permissions and a regression test were added before the final host run. Isolated personal settings, recent-project data, and resume data were restored byte-for-byte after the check. This increment does not establish the Stage 2 exit gate, the TeX distribution matrix, or the full public release gate.
