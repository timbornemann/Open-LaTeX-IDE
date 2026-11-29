# ADR 0014: Stable GitHub Release builds and Linux AppImage updates

- **Status:** Accepted
- **Date:** 2026-11-29
- **Supersedes:** The Windows-only first-release target and distribution process in ADR 0001 and ADR 0009. Extends the curated-runtime approach in ADR 0011 to Linux x64.

## Context

The app already checks GitHub release metadata and verifies signed Tauri updates. Maintainers need a single release action and users need a signed update path for Windows and Linux.

## Decision

A maintainer publishes a stable GitHub Release tagged `vMAJOR.MINOR.PATCH` from the intended source commit. The release event starts native x64 builds. The tag sets the packaged version. Build Windows as a per-user NSIS installer and Linux as an AppImage. Keep the pinned TexLab and curated offline LTeX+ runtime in both packages. Use release signing credentials outside Git and embed the matching public key in each shipped app.

After both builds succeed, attach their signed packages and corresponding source to the existing release. Attach the shared `latest.json` last so it references the two available packages. The app checks the latest stable release and offers applicable newer versions. Install only after consent, package verification, and the final save check. Linux AppImage updates replace the file in place and restart the app.

## Consequences

GitHub releases must allow assets to be attached after publication. The previous installer remains valid with future packages signed by the same update key. Existing development builds without the embedded key need a one-time installation of a signed release. Linux users need to run the AppImage from a location they can write to for in-place updates.

The first public release still requires the complete product acceptance and license gates. Package publication and passing the release acceptance suite are separate checks.

## Alternatives considered

- **Publish from each platform job:** a partial publish can leave update metadata pointing to missing files.
- **Use a distro-managed Linux package as the update target:** package-manager ownership changes how updates are delivered. AppImage supports the application's in-place update flow.
- **Build on every branch push:** release packaging would run for ordinary development changes and release ownership would be unclear.

See [the implementation plan](../implementation-plan.md), [Tauri updater](https://v2.tauri.app/plugin/updater/), and [GitHub release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release).
