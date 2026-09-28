# ADR 0008: Local Zotero and reviewed research edits

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

Researchers use project `.bib` files and may keep a library in Zotero. They also need index, glossary, and nomenclature setup without losing control over their LaTeX source. The product is local-first and has no cloud account integration in version 1.

## Decision

Connect to a running Zotero desktop instance through its enabled local API, using read requests only. Let the user search, select, preview BibTeX/BibLaTeX export, resolve citation-key collisions, append to a chosen project `.bib` file, and insert a citation. Do not modify Zotero or access its SQLite database directly. If Zotero is closed or the API is disabled, ordinary `.bib` workflows continue.

Index, glossary, and nomenclature assistants propose package declarations, commands, and build steps from a project snapshot. Show a file-by-file diff and apply accepted edits transactionally; cancel or stale snapshots change nothing. Custom macros and incompatible package choices receive an explanation instead of a blind rewrite.

## Consequences

Zotero must be running with its local API enabled for direct search. The IDE needs a citation-key and bibliography-target conflict flow, but no account credentials or Zotero write authorization. Assistant logic requires integration fixtures for standard and customized preambles.

## Alternatives considered

- **Zotero cloud API:** adds credentials and remote data transfer.
- **Direct SQLite reads:** depends on internal schema and locking behavior.
- **Automatic project edits without review:** risks damaging custom documents.

See [Zotero Local API](https://www.zotero.org/support/dev/web_api/v3/local_api) and [item export formats](https://www.zotero.org/support/dev/web_api/v3/basics).
