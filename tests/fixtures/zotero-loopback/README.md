# Disposable Zotero local API fixture

Run `pwsh -File scripts/run-zotero-fixture.ps1` from the repository root, then stop it with Ctrl+C. It binds only `127.0.0.1:23119` and refuses to start if Zotero or another process already owns that address. The process logs only the request method and path; it does not read or write the user's Zotero library.

The search endpoint returns a Unicode Müller item (`ABCD1234`) and an English item (`EFGH5678`). The first export uses citation key `mueller2024`. For collision review, create a disposable project's `refs.bib` with `@article{mueller2024,title={Existing}}`; preview the import, verify the collision choice, cancel once and confirm no files changed, then choose a new key and review the `.bib` and source edits. Put a supplementary-plane character before the insertion cursor to exercise UTF-16 column handling. Stop the fixture and retry search to verify the unavailable-Zotero state. This fixture is for native end-to-end QA only.
