# ADR 0011: Curated offline language runtime

- **Status:** Accepted
- **Date:** 2026-10-09
- **Supersedes:** The bundle-composition portions of ADR 0005 and ADR 0009. Their offline German/English, supervision, privacy, installer, and release decisions remain in force.

## Context

The pinned LTeX+ 18.7.0 Windows archive contains 172 JARs. The Crimean Tatar dictionary JAR has no accessible corresponding `pos_dict.txt` input or established resource license terms. Its publisher's versioned repository contains build scripts and metadata matching the shipped JAR, but the linked input redirects to a Google sign-in. The release inventory must not treat that missing evidence as resolved.

German and English are the required release languages. Removing only the Crimean dictionary left its language module trying to load it, so both JARs must be excluded together. A staged copy without `lib/language-crh-6.8.jar` and `lib/morfologik-crh-lt-1.0.1.jar` passed the required real TexLab/LTeX+ workflow, including German and English diagnostics, completion, crash restart, and unsaved-document replay. The final curated copy is retested after preparation.

## Decision

Keep the complete upstream archive and extraction intact and SHA-verified. Prepare a separate Windows runtime that excludes exactly those two JARs. [The curated runtime manifest](../../third-party/ltex-curated-runtime.json) pins the upstream archive hash, the hashes of all 481 included files, and the hashes of the two excluded JARs. The preparation script verifies the complete upstream tree before copying, creates the curated tree in an ignored staging directory, verifies its exact contents, and moves it into place. Packaging and release checks use only the curated tree. They fail if any included file is missing or changed, an excluded JAR appears, or an extra file appears.

The shipped language checker guarantees local German and English. Crimean Tatar is unavailable in the version-1 bundle. Other languages can be offered only if their modules remain in the curated runtime and the application supports their configuration. The unshipped Crimean upstream source and license gap stays visible in the full upstream audit; the shipped-component license gate excludes exactly the two manifest-listed JARs. All remaining runtime JARs, notices, JDK legal files, and source records remain in scope.

## Consequences

The release build must run `prepare-sidecars.ps1` followed by `prepare-ltex-curated-runtime.ps1` and package the curated path. `check-license-bundle.ps1` verifies that exact path and checks every shipped JAR. Future LTeX+ updates require a fresh full upstream audit, a reviewed exclusion decision, regenerated file hashes, and German/English restart tests. The original archive is never edited to make a failing audit appear complete.

## Alternatives considered

- Ship the complete upstream archive: leaves a concrete dictionary source and resource-license gap in the released bundle.
- Remove only the dictionary JAR: the remaining Crimean module fails during language discovery.
- Replace the dictionary or infer a license from the parent code: would not establish the original resource's corresponding source or terms.
