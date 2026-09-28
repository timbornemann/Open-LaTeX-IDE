# ADR 0004: PDF and HTML preview paths

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

Authors need source beside rendered output. PDF is the primary LaTeX result and needs precise navigation in both directions. The first complete release also requires an HTML output and preview, although LaTeX-to-HTML conversion has different compatibility and synchronization behavior.

## Decision

Render PDF inside the app with PDF.js. Enable SyncTeX during PDF builds and use the installed `synctex` tool for source-to-PDF and PDF-to-source jumps. Give the viewer pages, zoom, search, selection, print, open, and export actions. Generate HTML with `make4ht` from the selected TeX distribution and refresh it automatically only while the HTML view is active, according to the selected preview trigger. The HTML preview loads generated local assets in an isolated view, blocks remote requests and arbitrary scripts, and offers navigation and search without claiming SyncTeX.

PDF and HTML artifacts and errors are independent. Both keep the last successful result on failure. The build coordinator still serializes their TeX processes for one workspace and prefers a pending PDF refresh before HTML.

## Consequences

PDF.js requires a controlled artifact-loading path and viewer integration. HTML conversion may not faithfully represent every custom LaTeX macro; the app reports make4ht diagnostics and leaves the PDF workflow intact. Security review must include generated HTML and asset paths.

## Alternatives considered

- **External-only PDF viewer:** weaker split-view and SyncTeX experience.
- **Always build PDF and HTML in parallel:** unnecessary load and overlapping TeX processes.
- **Custom LaTeX-to-HTML parser:** high maintenance and poorer compatibility than an established converter.

See [PDF.js getting started](https://mozilla.github.io/pdf.js/getting_started/), [SyncTeX manual](https://texdoc.org/serve/synctex.man1.pdf/0), and [make4ht documentation](https://ctan.org/tex-archive/support/make4ht?lang=en).
