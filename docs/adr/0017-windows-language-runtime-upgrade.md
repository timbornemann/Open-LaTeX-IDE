# ADR 0017: Separate bundled language-runtime paths for Windows upgrades

- **Status:** Accepted
- **Date:** 2026-11-30
- **Refines:** [ADR 0014](0014-release-automation-and-linux.md) and [ADR 0005](0005-language-services.md)

## Context

Older Windows builds can exit during the updater handoff before their LTeX+ launcher and Java child stop. The running JVM locks files in the installed `sidecars/` directory. The incoming installer cannot replace that directory safely, even when the IDE window has closed.

## Decision

Install the current Windows language services under `sidecars-v2/` and resolve the packaged services from that directory. The installer preflights the current destination and aborts before overwriting package files if the destination is locked. The legacy runtime remains in its original directory during migration. Language-service shutdown stays with the IDE, which closes its supervised process trees before starting an update.

## Consequences

An upgrade from a legacy Windows build can proceed while its old language-service files are in use. Existing installations can retain a redundant legacy runtime on disk. The installer lifecycle test covers both a locked legacy runtime during upgrade and a locked current destination during a subsequent update.
