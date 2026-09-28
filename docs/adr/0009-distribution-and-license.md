# ADR 0009: First release, updates, privacy, and license

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

The repository already contains GNU GPL version 3 text and a NOTICE declaring GPL-3.0-or-later. The first public build should be a complete Windows application, including the local grammar runtime, with an update path. No cloud collaboration or telemetry is planned.

## Decision

Keep GPL-3.0-or-later and correct the README to match. Use English repository documentation and DE/EN application UI. Target Windows 10/11 x64 first. Plan a per-user NSIS installer distributed through GitHub Releases, bundling TexLab and LTeX+ but not TeX itself. Use the Tauri updater with mandatory signed update artifacts. Check update metadata automatically without sending document text; let users defer or decline installation. Keep updater signing keys outside the repository. Do not claim Windows Authenticode signing unless it is actually configured and verified.

Before release, inventory bundled licenses and notices, verify redistribution terms, test install/uninstall and update-signature rejection on clean Windows systems, and record the full product acceptance matrix. Internal milestones are not public version 1.

## Consequences

The installer is larger because the offline grammar runtime is included. CI needs protected signing material for updater artifacts and a reproducible release process. Lack of TeX remains a first-run setup case. Windows installer reputation and optional Authenticode signing remain release considerations separate from the updater's cryptographic signature.

## Alternatives considered

- **Ship a partial public beta:** conflicts with the selected complete-first-release goal.
- **Bundle a TeX distribution:** greatly increases distribution size and maintenance.
- **Manual-only updates:** adds friction for security and bug fixes.
- **Change the repository license:** unnecessary for the chosen open-source direction.

See [Tauri Windows installer](https://v2.tauri.app/distribute/windows-installer/) and [Tauri updater signing](https://v2.tauri.app/plugin/updater/).
