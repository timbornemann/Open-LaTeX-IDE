# Agent instructions

These instructions apply to the entire repository.

## Source of truth

1. Read docs/product.md, docs/architecture.md, docs/design-system.md, and docs/implementation-plan.md before changing product behavior or structure.
2. Read the relevant accepted ADRs in docs/adr. An accepted ADR records the current decision. To change one, add a superseding ADR and update the affected documentation; do not silently rewrite its history.
3. The repository contains an in-progress Tauri 2/Rust application and React frontend. Read the current implementation and its tests before changing behavior. Implement roadmap stages only when the task asks for implementation.
4. Keep English as the language of repository documentation and code comments. The application UI must support both German and English through localization keys.

## Architecture boundaries

- Keep filesystem access, process execution, file watching, TeX integration, local Zotero calls, and update handling in the Rust/Tauri backend. The React frontend communicates through typed, validated commands and events.
- Do not expose a general shell or unrestricted filesystem API to the webview. Resolve and validate workspace paths in the backend. Project-specific commands and shell escape require a recorded trust decision.
- Keep build scheduling per workspace serialized. Associate progress, diagnostics, and artifacts with a build ID and document revision; never replace the last good preview with a failed or stale artifact.
- Keep document text local. Do not add telemetry, cloud document services, or remote grammar services. The only automatic external network request planned for the app is an update metadata check; TeX package downloads follow the selected package policy.
- Use the project configuration for shareable build and document choices. Store personal settings, theme selection, window layout, keybindings, recent folders, and trust decisions in user app data.

## UI and design system

- Create shared primitives and layout components before feature-specific views. Reuse them throughout the app; do not duplicate buttons, dialogs, inputs, panels, or tree rows.
- Read colors, spacing, radii, typography, focus styles, and motion from design tokens. Do not hard-code theme colors in feature components. Imported themes must be validated and must fall back safely.
- Support keyboard operation, visible focus, accessible names, sufficient contrast, and reduced motion. Use the design-system state model for loading, empty, error, dirty, and stale states.
- Keep the first-run UI calm and legible. Add controls only where they support a documented workflow.

## Change discipline

- Keep changes within the requested roadmap stage. Update product, architecture, design-system documentation, and ADRs when a change alters their contract.
- Add meaningful unit tests for parsing, scheduling, settings validation, and path handling; add integration tests for TeX adapters, LSP supervision, and preview synchronization. Use end-to-end tests for the release workflows in docs/product.md.
- Test both MiKTeX and TeX Live/TinyTeX before claiming distribution support. Include missing-tool, permission, canceled-build, external-edit, and unavailable-Zotero cases.
- Keep third-party license and attribution records for every bundled binary, library, font, and asset. Verify redistribution obligations before packaging.
- Never claim a release gate passed without its recorded test evidence. The public release requires the complete version-1 scope.
