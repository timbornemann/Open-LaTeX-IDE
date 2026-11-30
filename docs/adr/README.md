# Architecture decision records

An ADR records a significant decision, its context, alternatives, and consequences. Accepted ADRs are the current source of truth together with the product, architecture, and design-system specifications. If a decision changes, add a new ADR that explicitly supersedes the old one; retain the prior record.

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-desktop-stack.md) | Tauri, React, TypeScript, Rust, Windows-first | Accepted |
| [0002](0002-editor-core.md) | CodeMirror 6 editor core | Accepted |
| [0003](0003-tex-build.md) | Installed TeX distributions and controlled builds | Accepted |
| [0004](0004-previews.md) | PDF.js/SyncTeX and make4ht HTML | Accepted |
| [0005](0005-language-services.md) | Bundled TexLab and offline LTeX+ | Accepted |
| [0006](0006-project-state-and-trust.md) | Split project/user state and project trust | Accepted |
| [0007](0007-design-system.md) | Shared tokens, components, and validated themes | Accepted |
| [0008](0008-zotero-and-assistants.md) | Local Zotero reads and reviewed research edits | Accepted |
| [0009](0009-distribution-and-license.md) | Complete Windows release, updates, and GPL | Accepted |
| [0010](0010-executable-project-recipes.md) | Trust executable latexmk and make4ht project recipes | Accepted; supersedes parts of 0003/0006 |
| [0011](0011-curated-offline-language-runtime.md) | Curated offline LTeX+ runtime for German/English | Accepted; supersedes bundle-composition parts of 0005/0009 |
| [0012](0012-batch-package-installation.md) | One reviewed batch for exact missing TeX package owners | Accepted; refines 0003 |
| [0013](0013-workspace-resume-and-file-menu.md) | Last-project resume and guarded File menu opening | Accepted; refines 0006/0007 |
| [0014](0014-release-automation-and-linux.md) | Stable GitHub Release builds, Windows NSIS and Linux AppImage updates | Accepted; supersedes platform and publication parts of 0001/0009 and extends 0011 |
| [0015](0015-main-document-pdf-engine.md) | Automatic PDF engine from the saved main document | Accepted; refines 0003/0010 |
| [0016](0016-live-compile-and-autosave.md) | Live builds from auto-saved sources | Accepted, refines 0003/0004/0012 |
| [0017](0017-windows-language-runtime-upgrade.md) | Separate Windows language-runtime paths during upgrades | Accepted; refines 0014/0005 |
