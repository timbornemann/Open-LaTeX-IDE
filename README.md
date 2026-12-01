<img src="src-tauri/icons/logo.svg" width="64" height="64" alt="">

# Open-LaTeX-IDE

Open-LaTeX-IDE is a local-first desktop workspace for writing, building, and previewing LaTeX projects with an installed TeX distribution. The release targets are Windows 10/11 x64 and Linux x64. The [review status](docs/review-status.md) records the available release evidence.

## Development

Prerequisites: Windows 10/11 x64, PowerShell 7 (`pwsh`), Node.js 22 or newer, pnpm 11, Rust stable, the [Tauri 2 Windows prerequisites](https://v2.tauri.app/start/prerequisites/), and an installed TeX distribution for build integration testing. TeX is not bundled. The checked-in manifests pin the TexLab and LTeX+ sidecars and the curated offline grammar runtime, but their downloaded binaries are ignored by Git. Prepare both the upstream sidecars and curated runtime before compiling the native app from a clean clone.

```powershell
pnpm install
pwsh -File ./scripts/prepare-sidecars.ps1
pwsh -File ./scripts/prepare-ltex-curated-runtime.ps1
pnpm typecheck
pnpm test
pnpm build
pnpm tauri:dev
```

`pnpm dev` runs only the Vite frontend. Open `http://127.0.0.1:1420/?fixture=1` for an explicitly marked, in-memory browser fixture used for interface review. The fixture has no real disk, TeX, terminal, Zotero, or update capabilities. Native workflow verification requires `pnpm tauri:dev`.

For a native debug build without an installer, run `pnpm exec tauri build --debug --no-bundle`. You can run host and service tests after both preparation steps with `cargo test --manifest-path src-tauri/Cargo.toml --lib` and `cargo test --manifest-path crates/latex-services/Cargo.toml`.

## Current writing workflows

- Open or create a local LaTeX folder, choose the main document, edit source in tabs and movable split groups, and build PDF or HTML with the installed TeX toolchain. Auto-save, external-change review, preserved recovery, and last-good preview states are wired to native commands.
- Use the project tree, streaming search with reviewed replace, diagnostics, build log, PDF text/search/SyncTeX, isolated HTML navigation/search, local language-service completion and quick fixes, and a user-opened VT terminal. The browser fixture demonstrates the layout only.
- Export a PDF as a `.pdf` file or export HTML as a `.zip` bundle containing its generated pages and local CSS/image/formula assets, so the document remains usable outside the workspace.
- Configure appearance, layout, shortcuts, preview timing, engines and custom profiles, project trust, package policy, personal dictionary, and optional update checks in Settings. Zotero citations and index/glossary/nomenclature assistants produce reviewed local edits.

Implementation is still being tested. See the [frontend handoff](docs/frontend-handoff.md), [native handoff](docs/native-handoff.md), [services handoff](docs/services-handoff.md), and [independent review record](docs/review-status.md) for the current limits and evidence. Do not treat a successful local build as a version-1 release gate.

The frontend and native host communicate through the typed commands in [docs/development-contract.md](docs/development-contract.md). The webview has no general filesystem or shell access.

## Publishing a release

Complete the Stage 6 [release acceptance checks](docs/implementation-plan.md) before publishing. Configure the GitHub Actions secrets `OLI_UPDATE_PUBKEY` and `TAURI_SIGNING_PRIVATE_KEY` with a matching Tauri updater key pair. Set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for a password-protected key. Keep a recoverable backup of the key pair and password outside the repository. Use the same signing identity for future versions so installed apps can verify updates. The repository must allow assets to be attached to published releases.

1. Publish a normal GitHub Release from the intended commit with a new stable tag such as `v0.1.0`. The tag sets the installer and updater version. GitHub's latest stable release is the app's update channel.
2. Follow the release workflow in **Actions**. After both native builds succeed, it attaches the Windows x64 NSIS installer, the Linux x64 AppImage, their signatures, and the corresponding-source archive to the release you created. It uploads `latest.json` last.
3. Open the release and check that both packages and `latest.json` are available. After users install a signed release once, later versions signed with the same key can be installed from the app.

## Documentation

- [User guide](docs/user-guide.md) — setup and day-to-day writing workflows.
- [Product specification](docs/product.md) — version-1 workflows and release acceptance.
- [Architecture](docs/architecture.md) — modules, data flow, persistence, and failure behavior.
- [Design system](docs/design-system.md) — themes, components, interaction, and accessibility rules.
- [Implementation plan](docs/implementation-plan.md) — staged delivery and verification gates.
- [Architecture decision records](docs/adr/README.md) — accepted decisions.
- [Frontend handoff](docs/frontend-handoff.md) — implemented screens, checks, and open requirements.
- [Review status](docs/review-status.md) — independent findings and release evidence.

## License

Open-LaTeX-IDE is licensed under **GNU GPL-3.0-or-later**. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The third-party bundle inventory and redistribution review must be completed before release.
