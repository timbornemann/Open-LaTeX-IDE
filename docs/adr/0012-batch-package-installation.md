# ADR 0012: Batch installation of missing TeX packages

- **Status:** Accepted
- **Date:** 2026-10-29
- **Refines:** [ADR 0003](0003-tex-build.md) by defining how one confirmation covers a prepared batch. Its distribution and policy decisions remain in force.

## Context

A TeX build often reports only its first missing file. Installing that file and rebuilding can repeat the same confirmation for several packages. The app can identify some package dependencies from literal source declarations before asking the user, but project macros and generated inputs cannot be safely predicted without executing the project.

## Decision

After a failed build reports a missing TeX file, scan the selected main document and bounded, literal local includes. Extract literal package, class, and Babel file dependencies, then check whether each file is present in the selected distribution. Resolve exact package-manager owners for absent files and deduplicate the install queue by owner ID. Keep unresolved files and skipped dynamic references visible. The scan is read-only; it does not execute TeX, macros, scripts, or package installers. TeX Live's package-owner lookup may fetch catalog metadata from its configured repository before installation confirmation. It uses missing file names and sends no document text; package archives and installation require the selected policy's approval. Source files and outputs remain local.

In `confirm` mode, one IDE confirmation lists the exact package owners and authorizes the whole queue. There is no second IDE/native confirmation for the same queue. In `automatic` mode, the queue runs with visible progress. In `never` mode, there is no installation or remote package-owner lookup, and manual guidance is shown. Read-only local availability checks may still run. Manager-specific permissions may still prevent installation; a failure stops the remaining queue and presents the log and manual guidance.

The backend holds an opaque, single-use prepared action token. It binds the owning workspace, failed build's selected main document and revision, fingerprints of scanned source files, selected distribution, policy, and exact immutable install commands. Before starting, the backend checks ownership and approval, re-scans sources, validates current context, and prevents simultaneous installations against the same selected distribution. Packages run sequentially with per-package index/count progress and cancellation. A successful queue triggers one rebuild from the frontend. No approval becomes a permanent automatic-install permission.

Dynamic or generated dependencies that cannot be statically resolved are outside the prepared queue. If a later build finds another missing file, that file requires a newly prepared queue and a fresh review under `confirm` mode.

## Consequences

Ordinary multi-package projects need one review and one rebuild after installation. Package list preparation may take time because owner resolution and distribution probes are blocking operations; they run on a worker and are bounded. Tests cover duplicate owners, stale tokens, changed sources or settings, wrong workspace, cancellation, manager failure, and successful sequential installation. Real MiKTeX and TeX Live/TinyTeX distribution tests remain required before claiming release support.

## Alternatives considered

- **Rebuild after every installed file:** repeatedly interrupts the user and does not show the eventual install set.
- **Execute TeX or project macros during discovery:** could run untrusted project code and alter the project before consent.
- **Permanent approval for a project:** could silently authorize future dependencies that were absent from the reviewed list.
