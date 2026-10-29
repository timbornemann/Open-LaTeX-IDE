# Frontend implementation handoff

## Status and scope

The React/TypeScript frontend on `codex/latex-ide` is an in-progress version-1 implementation, not a released application. The [product specification](product.md) defines acceptance; [review-status.md](review-status.md) records independent native evidence and open findings. The single typed boundary is [development-contract.md](development-contract.md). The frontend never accesses a workspace through a Tauri filesystem or shell plugin.

The browser route `/?fixture=1` is an explicitly marked, in-memory interface fixture. It cannot verify native disk, TeX, LSP, terminal, Zotero, or updater behavior. `/?fixture=1&catalog=1` displays shared controls in DE/EN and Graphite light/dark for visual review.

## Clean-clone commands

Run from the repository root on Windows with PowerShell 7, Node 22+, pnpm 11, Rust, the Tauri 2 Windows prerequisites, and an installed TeX distribution for integration work:

```powershell
pnpm install
pwsh -File ./scripts/prepare-sidecars.ps1
pwsh -File ./scripts/prepare-ltex-curated-runtime.ps1
pnpm typecheck
pnpm test
pnpm audit --json
pnpm build
pnpm tauri:dev
```

Use `pnpm dev` for the browser fixture. The pinned sidecars and curated offline LTeX runtime are ignored downloads; prepare both before native compilation. A native debug executable without an installer can be built with `pnpm exec tauri build --debug --no-bundle`. Native/service tests and release evidence are described in their own handoffs.

## Module map

| Area | Files | Implemented behavior |
| --- | --- | --- |
| Native boundary | `src/bridge.ts`, `src/diagnostics.ts`, `src/errorMessages.ts` | Typed scoped commands/events, structured localized errors, bounded artifact and asset chunks, exact relative diagnostic paths, LSP request response race buffering |
| Design | `src/theme.ts`, `src/i18n.ts`, `src/ui.tsx`, `src/styles.css`, `src/ComponentCatalog.tsx` | Graphite tokens, validated import/export themes, shared controls/dialog/tabs/tree/splitter/review states, DE/EN keys and visual catalog |
| Workspace state | `src/model.ts` | Revision-aware save queue, autosave, recovery, external conflict, reviewed edits, build IDs, last-good artifacts, trust/package flows and stale event filtering |
| Writing | `src/Editor.tsx`, `src/FileTree.tsx`, `src/WorkspaceGroups.tsx`, `src/lspCompletion.ts`, `src/SettingsView.tsx` | CodeMirror LaTeX/BibTeX/plain text, independent movable/resizable source/preview groups, virtual tree, remappable commands, LSP completion and navigation |
| Views | `src/Preview.tsx`, `src/htmlPreview.ts`, `src/TerminalView.tsx` | PDF.js text/search/zoom/SyncTeX and page navigation; isolated HTML local assets/navigation/search; xterm over scoped native PTY |
| Research | `src/MathAssistant.tsx`, `src/LspTools.tsx`, `src/lspActions.ts`, `src/App.tsx` | Local math symbols and KaTeX preview; TexLab/LTeX status, outline/references/reviewed fixes; Zotero collision review; index/glossary/nomenclature diff review |
| Tests | `src/tests/*`, colocated `*.test.ts*`, `docs/wire-fixtures/native-contract.json` | Model races, parser boundary, themes, groups, preview replacement, HTML isolation, terminal rollover, writing helpers and selected UI interactions |

`src/MathAssistant*`, `src/math-symbols.ts`, `src/LspTools.tsx`, `src/lspActions.ts`, and `src/htmlPreview.ts` are maintained by the services worker; the frontend worker integrates them in App/Preview, bridge, localization, and styles.

## Product requirement checklist

“Wired” means connected to a native command or functional frontend behavior. It does not imply release acceptance. The right column records the next verification or remaining implementation rather than silently treating a screen as a finished workflow.

| Requirement | Frontend state | Remaining evidence or action |
| --- | --- | --- |
| DE/EN, Graphite light/dark/system, theme import/export | Wired | App Ctrl+Plus/Minus/0 and palette zoom are bounded at 75–200%; native WebView2 200% keyboard/contrast and imported-theme round trips remain. Rust and TypeScript validators check semantic pairs. Editable controls use validated `textMuted` for a visible boundary; decorative panel dividers retain `border`. Problems severity labels are localized without changing TeX diagnostic messages. |
| Shared primitives, keyboard focus, reduced motion | Wired with catalog | Portaled dialogs make background/lower layers inert and trap focus, with disabled/hidden/root/stack regressions. Whole tree rows/carets activate, tablists support arrow/Home/End and have accessible names, and the catalog exposes reduced motion. Finish native keyboard-only traversal and audit remaining fixed CSS values. |
| Create/open project and templates; main candidates; one folder/window | Wired | New project form blocks duplicate native creation, shows a localized busy state, and retains inputs after an error. Native asynchronous child-window creation, multiwindow close and restored-session QA remain. |
| Virtual 5,000-file tree and file create/move/delete | Wired | Root and expanded directories now paint 200-entry pages progressively; session restore waits only for the first page; collapsed directories ignore late pages and loaded directories are cached. Native large-folder first-page responsiveness and reviewed path changes remain in QA. Arrow navigation focuses rows without opening tabs. |
| Source, generated preview, and local image/PDF asset tabs in up to four resizable groups | Wired | Asset tabs have per-group path keys and load again on session restore. On workspace entry, the summary/log and automatic build target follow the visible active preview instead of another window's global preference. Verify group focus, asset move/close/restore and 200% layout natively. The native settings validator accepts `asset` tabs. |
| Autosave, external changes/conflicts and abnormal-shutdown recovery | Wired | New source preserves recovered text before session tabs reopen, offers Save As for a missing source, prunes that source's ghost tabs, and activates the recovered destination in its group. Retest this full flow in pinned native build. |
| Project search/replace, outline, command palette and keybindings | Wired | Palette now has a shared combobox/listbox with Arrow, Home/End, Enter and an empty state. Native keyboard QA, streaming search/truncation, replacement semantics, and large bibliography responsiveness remain. |
| TexLab completion/definition/references and local LTeX grammar | Wired, quick fixes in integration | Real TexLab and LTeX UI QA; LTeX code actions require native versioned edits and source-side review. Personal dictionary and language override are wired. |
| Manual formatting, snippets and math helper | Wired | Native latexindent guard/format-on-save and formula insertion QA. |
| Toolchain detection, built-in engines, custom profiles and project trust | Wired | Native MiKTeX/TeX Live/TinyTeX, denied trust and custom recipe matrix. Invalid project config has an explicit repair editor. |
| Manual/idle/save/interval PDF and active HTML builds | Wired | Build events arriving before `start_build` returns are reconciled by build ID/revision; a terminal event cannot regress to running. Live logs merge by native monotonic sequence, including delayed chunks and snapshot gaps. Native build log/cancel/stale matrix remains. |
| Missing-package confirm/automatic/never policy | Wired | Confirm and automatic installs subscribe to bounded native progress before invocation; user cancellation calls native process-tree cancellation. Stale one-use tokens refresh the proposal and respect the current policy. Native policy/missing-owner UI matrix and installation progress verification remain. Unsafe nested MiKTeX auto-install reports localized guidance. |
| PDF pages/zoom/search/selection/SyncTeX/last-good | Wired | Native QA opened a 1,000-page PDF, jumped to page 1000 and found a hit on page 777. Search highlight is translucent. The latest source sets PDF.js text-layer CSS scale to the displayed canvas scale, fixing 200% WebView text/search geometry; verify visually at 100/200% in the next native snapshot. Windows print-verb handoff still needs real printer/default-app QA. |
| Isolated HTML pages/assets/search | Wired | HTML export is labelled as a ZIP bundle containing generated pages and local assets; PDF export remains a PDF. Native atomic ZIP and representative make4ht math/external SVG QA remain; sanitizer disallows script/network/navigation. |
| Zotero lookup/export/collision/citation and bibliography | Wired | Native QA passed local search, collision cancel, reviewed new-key apply and UTF-16 citation after an emoji. Offline search now clears stale results, disables import and shows localized Zotero/API guidance; retest in new native snapshot. `.bib` remains editable without Zotero. |
| Index/glossary/nomenclature assistants | Wired | Native multi-file stale/cancel/rollback and `.latexmkrc` trust recipe QA. |
| Explicit VT terminal | Wired | Native interactive prompt/history/resize/close process-tree check. |
| Metadata-only periodic updates and explicit signed install | Wired | Daily metadata checks and native two-phase download/final save acknowledgment are wired; signed install fixture and native multiwindow/error QA remain. No production signing key is configured. |
| Installer, bundled licenses, Windows 10/11, performance | Release work | See native/services handoffs and independent review. No public version-1 or distribution support claim yet. |

## Verification snapshot

- On 2026-10-09, `pnpm test` (116/116 in 30 files), `pnpm build` (including TypeScript checking), and `pnpm audit --json` passed. The current `dist/index.html` SHA-256 is `4DE7DFB4EA62010710FFE2D7077A4C8D3AF84E9276524A143F281FEBF0421467`. This snapshot adds keyboard command execution, recovery group repair, race-safe build states and sequenced logs, package progress/cancellation and stale-token refresh, scoped PDF text-layer CSS, visible editable control borders, localized build and diagnostic severity labels, explicit complete HTML ZIP export, guarded new-project creation, and workspace-local visible-preview target selection. The native worker must embed this exact hash for those behaviors; older pinned snapshots do not cover them.
- `pnpm audit --json` reports zero advisories after pinning `source-map-js >=1.2.2` in `pnpm-workspace.yaml`; the previous 1.2.1 high advisory is closed for this lockfile snapshot.
- Browser fixture/catalog visual inspection at a 640×360 CSS viewport (the effective width/height of a 1280×720 window at 200% zoom) showed legible light/dark controls, DE labels, and a collapsing sidebar that frees both editor groups. This is not a real WebView2 200% keyboard/contrast acceptance result.
- The prior BB2A embedded native snapshot independently exercised file open, PDF/HTML builds, SyncTeX, conflict, recovery write and config repair. Later pinned snapshots verified restored unsaved text, Zotero collision/apply, a repaired-config first PDF without false stale status, and a responsive first page for a 5,000-file tree. The root reviewer verified PDF search geometry at 125%, 150%, 175% and 200% UI zoom on the previous embedded snapshot. The current scoped PDF stylesheet and light-theme portal fix still need a new embedded visual retest. See [review-status.md](review-status.md) for exact evidence and limits.

## Coordination and release limits

The native worker owns `src-tauri/**`; the services worker owns `crates/**` and the isolated frontend modules listed above. Native owns all filesystem, process, TeX, Zotero and update operations. The frontend never reports a successful action until a scoped native result arrives. The generated browser fixture does not imply native success. Do not claim a Windows installer, updater signing, MiKTeX on Windows 10, full license clearance, 16-GB large-fixture performance, or version-1 completion without the recorded release matrix.
