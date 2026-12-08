# Product specification

## Product and audience

Open-LaTeX-IDE is a local-first desktop editor for students, researchers, and authors who write LaTeX-driven documents. A user should be able to create a project, work across source files and assets, compile with an installed TeX distribution, and inspect the result without leaving the app. The first public version targets Windows 10/11 x64 and desktop Linux x64. Project formats and core services remain portable for future platforms.

The app manages **one folder per window**. Different projects can have separate windows. Reopening an already open folder focuses its existing window to avoid concurrent edits by two app windows.

## Version-1 workflows

### Start and navigate

- Create an empty project or use bundled, institution-neutral article, report, and thesis templates.
- Open an existing folder without restructuring it. With no explicit main document, detect a saved LaTeX root from its `\documentclass` declaration. Use the sole recognized root or an unambiguous root-level `main.tex` or `main.ltx`. Leave other ambiguous or incomplete scans unresolved. The user can choose a project source in Settings or from the status bar.
- When opening a new or existing project, add a short README with the public repository link under `.open-latex-ide/` if the README is missing and the directory is writable.
- On launch, restore the last used project by default unless a project folder was explicitly passed as `--open <folder>`. A personal setting can disable automatic restoration. If the saved restoration target is missing or inaccessible, show the welcome state with an actionable explanation.
- Use the application-themed **File/Datei** menu for creating and opening files or projects, recent projects, saving, closing, and settings. Opening another folder in the current window switches projects after pending work is saved or preserved; **Open project folder in new window** explicitly creates another project window. Opening a file outside the current folder switches to its immediate parent folder. Opening a folder that already has a window focuses that window.
- Show project files in a virtualized tree with distinct file, closed-folder, and open-folder icons. Keep existing rows in view while a folder loads. Provide context actions for opening, creating, renaming, moving, copying, duplicating, revealing, and deleting entries, plus copying their paths. Edit `.tex`, `.ltx`, `.sty`, `.cls`, `.bib`, and other text files with an appropriate language mode or plain-text fallback, and preview common images and PDFs. Confirm destructive operations and review any proposed reference edits.
- Drag an Explorer file or folder to another project folder or to the Explorer heading for the project root. Highlight valid destinations. The operation retains the entry name, updates open tabs, and keeps an existing destination intact.
- Drag a PNG, JPEG, or PDF into a LaTeX source editor to insert a `figure` with a project-relative graphics path. Reuse an existing project image and copy external images into the project's `figures/` folder. Tab through width, caption, and label.
- Pin or unpin files from their Explorer context menu. In each folder, including the project root, pinned files appear after the subfolders and before the other files. Pins are personal and restored for the project.
- Before renaming or moving a referenced source, bibliography, or image, show a diff of recognized `\input`, `\include`, bibliography, and image-path updates. Leave unrecognized macros untouched and warn about them.
- Restore open tabs and layout. Split the work area into multiple resizable editor groups, with source or preview tabs in either group. Provide a command palette, configurable VS Code-like shortcuts, an outline, and project-wide search and replace.
- Keep the project title by the File menu and the command palette trigger centered. Place the sidebar toggle and Settings in the activity rail. Selecting Explorer, Search, or Outline opens its panel even when the sidebar is collapsed. The command palette groups actions, supports keyboard search and execution, and lists recently used commands in the current window.
- Scroll overflowing editor tabs with a wheel or trackpad and reveal the active tab when it changes. Drag tabs within or across editor groups. The tab context menu provides pinning, keyboard-accessible reordering, and group-scoped close actions. Bulk closing keeps pinned tabs open and requests one decision for unsaved buffers that would lose their last view.
- **Close project** shows the welcome state in the current window and clears that project's restoration target. If another project remains open, remember the most recently active one as the next restoration target. Ordinary **Close window** preserves its project as the resume target. Closing or switching a project with dirty files offers Save, Preserve recovery, and Cancel; a canceled or failed save leaves the current project available.

### Write and review

- Wrap long source lines to the width of each editor group by default. Allow horizontal scrolling through the personal editor setting. Visual wraps preserve the source text and logical line numbers.

- Provide LaTeX and BibTeX syntax highlighting, bracket matching, indentation, snippets, command/environment completion, reference and citation suggestions, go-to-definition, and diagnostics across included files. The project outline follows the effective main document through literal inclusions in source order. It combines section headings and figure/table captions across files, shows file links for included sources without outline entries, and incorporates unsaved edits. Selecting an entry opens its source file. The document tools retain a separate outline for the active file, including bibliography entries and a fallback for titled lists and simple one-argument item wrappers. Custom sectioning macros and other dynamic TeX constructions may be missed.
- Completion combines local suggestions, TexLab and statically recognized project commands and environments without duplicates. It reflects open unsaved buffers, inserts braces for known required arguments as keyboard-navigable fields, and leaves optional defaults intact. While the cursor is in a known argument, show its purpose and position in the signature. For commands such as `\input`, `\includegraphics`, and `\addbibresource`, suggest matching project folders and files in the path argument. Background saves leave the active suggestions open while the current command is unchanged. The selected suggestion shows available help, syntax, examples, and source information. Dynamic definitions and complex signatures may be missed or inserted by name only. Completion never saves or builds the project.
- Point at or select a recognized project command to view its definition and source location. The editor offers a jump to each declaration when the connected project contains several matches. The keyboard definition action also supports TexLab references and citations.
- Include lightweight mathematics help: symbol search, formula snippets, and an optional preview of the current formula. There is no visual formula composer.
- Check German and English spelling and grammar locally, including quick fixes and a personal dictionary. Detect language hints from LaTeX where possible and allow a project override among automatic detection, English (US/GB), and German (DE/AT/CH). Other language modules in the curated checker are not exposed for selection in version 1. Crimean Tatar is excluded from the runtime because its dictionary source and resource terms are unavailable.
- Exclude recognized LaTeX3 command names, variables, key definitions, and technical identifiers inside supported arguments from spelling and grammar checks. Continue to check prose arguments such as captions and message text, with corrections pointing to the original source.
- Keep the editor caret and active text selection visible in every theme. Distinguish repeated occurrences from the selected text. The source context menu provides editing actions and language-service suggestions at the clicked position. Apply a chosen single-file correction as an undoable edit, including in an unsaved buffer. Review proposed changes that affect several files.
- Keep Undo and Redo for each open source file across tab changes and saves. Views of the same file share its history. Closing its last tab, taking a different disk version, or ending the project session starts a new history for that file.
- Support document and project search/replace. The document search bar provides previous and next match, a match count, case and whole-word options, regular expressions, and replacement of one or all matches. Offer `latexindent` formatting by command. Format-on-save for LaTeX and BibTeX is optional and off by default. If the formatter fails, save the original text and report the formatting error separately.
- Detect external file changes. Reload clean buffers automatically; when an open buffer is dirty, show the difference and ask which version to keep. Keep a recovery copy of unsaved buffers after abnormal shutdown.

### Build and preview

- Detect MiKTeX and TeX Live, including TinyTeX, and allow an explicit tool path. Show an actionable setup state if no distribution is found.
- If a manual PDF or HTML build has no effective main document, ask the user to choose one before continuing that build. Cancel leaves the build queue and project choice alone.
- Use `latexmk` profiles for pdfLaTeX, XeLaTeX, and LuaLaTeX, with BibTeX/Biber as required by the document. Offer compatible project `.latexmkrc` settings only after content-bound project trust, and make conflicting options visible.
- In automatic PDF mode, use the supported `% !TeX program = …` directive in the saved main document. Show the resulting engine in the IDE. A manual engine selection or custom profile takes precedence.
- Allow custom build profiles with an executable, argument list, working directory, environment entries, and declared output path. Ask for project trust before executing project-defined commands, executable `.latexmkrc`/make4ht recipe files, or shell escape.
- In the default live mode, start the first build when the empty PDF preview becomes visible and a main document is available. Update the visible preview after a 1.2-second writing pause. Auto-save is on by default, and the build starts after the relevant writes finish. With auto-save off, preview builds use saved changes. Users may also build on save, at an adjustable interval (30 seconds by default), or manually. A manual build is always available.
- Reopen the generated PDF preview when a usable build already exists for the main document. A PDF recovered from disk after restart is shown as out of date until a new build succeeds. Reopening with a usable PDF leaves the initial live build idle until a later change or a configured build trigger.
- Use one compiler process tree per workspace and keep the newest pending revision for each target. Show background progress and build problems without interrupting editing. Keep the last successful preview visible through newer, failed, or canceled builds, and mark it stale while it differs from the source.
- Show an indeterminate progress bar while the PDF build runs and while the new PDF opens. Show the current LaTeX, bibliography, or index pass when the built-in runner reports it. Use a general build status when the runner provides no recognized stage.
- Show complete diagnostic messages with severity, tool, and available file position in Problems. Show the tool and available diagnostic code in the editor tooltip. Group identical repeated build messages into one entry. Search, filter by severity or tool, sort, and copy an individual entry or the displayed results.
- Show PDF pages in one continuous vertical reading view. Update the current page as the reader scrolls, keep direct page navigation, and retain the reading position when the same document rebuilds and that page is still available. Provide zoom, search, text selection, print, open externally, and export. With matching SyncTeX data, jump from source to the PDF position and from a PDF page back to its source. The reverse jump centers and highlights the reported source line while keeping the PDF beside it. Selecting an outline entry centers its source and reveals the corresponding PDF position when available. Navigation does not save or build; an older preview may not correspond exactly to unsaved edits.
- Give each PDF tab a collapsible outline of the displayed PDF's embedded bookmarks. Place it to the right of the page stack with a resizable divider. Expand nested headings and select an entry to scroll to its internal destination at the current zoom. The outline works for the generated preview and for a PDF opened from the workspace. PDF bookmarks with external destinations never open another resource from the outline.
- Use `make4ht` from the selected TeX distribution for HTML. When the HTML preview is active, apply the selected update mode to HTML builds. Show HTML in a separate isolated view with local assets, navigation, and search; no SyncTeX is promised for HTML. PDF and HTML failures remain independent.
- Keep generated files under `.open-latex-ide/build/` by default and hide them from the ordinary tree. A documented project override may use an existing output directory.
- Background builds show missing main documents, trust requirements, and missing packages without opening a confirmation. A manual build opens the applicable chooser or review. On missing packages, use a bounded scan of the selected main document and its statically referenced project files to resolve exact package IDs. The default mode asks once before installing the batch. Settings also provide automatic install with visible per-package progress and no install. The automatic policy applies to current background builds. A canceled or failed batch stops before later packages. A successful batch triggers one rebuild. Respect distribution permissions and show manual instructions for unresolved files, unsupported installation, the no-install policy, or failures.

### Research tools

- Edit `.bib` files, suggest keys, and compile with BibTeX or Biber. A project can designate its primary bibliography file.
- Browse the personal library of a running Zotero desktop app through its enabled local API. Search, filter by collection or document type, and sort the paged results. Show bibliographic sources and their available details.
- Preview BibTeX and citation text, resolve key collisions, and import into an existing or explicitly created project `.bib` file. Optionally insert the citation at the captured position of a saved LaTeX source. Existing project bibliography remains usable when Zotero is unavailable. The IDE never writes to Zotero or uses a Zotero cloud account.
- Provide index, glossary, and nomenclature assistants that explain required packages, create entries and print commands, configure build steps, and preview all source edits as a diff before applying them. Apply accepted multi-file edits transactionally.

### Customize and update

- Open Settings and choose a category for the controls you need. Personal preferences are available from the welcome screen and from a project. Project configuration and trust controls require an open project.
- Offer light, dark, and system appearance with a graphite default accent. Import and export validated token-based UI and syntax themes. Provide DE/EN UI localization.
- Check for version metadata at startup and daily without transmitting document content or telemetry. Offer newer signed packages in the app and install only after confirmation.
- Distribute a per-user Windows x64 NSIS installer and a Linux x64 AppImage through GitHub Releases. Publishing a stable release starts builds for both platforms and attaches the signed packages and update metadata to that release. Install TeX separately. TexLab and the offline grammar component are bundled.

## Deliberate version-1 boundaries

There is no cloud collaboration, Git user interface, public plugin API, direct Zotero cloud connection, PDF annotation editor, or DVI/PS viewer. Internal modules and typed adapters should keep future additions possible.

## Release acceptance

The acceptance suite must cover:

| Scenario | Required result |
| --- | --- |
| Existing multi-file project with images and references | Correct main document, build, continuous PDF scrolling, and SyncTeX navigation in both directions across page boundaries |
| Live PDF with several open source files | Visible empty PDF builds with a valid main document, a burst of edits produces one build after saving, and fixing a broken edit updates the retained preview |
| MiKTeX and TeX Live/TinyTeX on Windows | Detection, explicit path override, PDF and HTML builds where required tools are installed |
| Missing packages or missing HTML tool | One reviewed batch confirmation, or automatic/never policy respected; per-package progress and cancellation; one rebuild after full success; actionable error and no hanging build |
| BibTeX and Biber projects | References resolve and repeated builds converge |
| Broken TeX source or canceled build | Diagnostics and log are visible; last good PDF/HTML remains |
| External edit while buffer is dirty | Conflict is shown without overwriting either version |
| Untrusted project with custom command | Command and shell escape cannot run before trust is granted |
| Zotero browsing and citation import | Search and filter sources without attachments. Import into an existing or new `.bib`, with or without a citation, after reviewing the edits. Handle duplicate keys, disabled or unreachable Zotero, and stale source or bibliography files. |
| Invalid theme | Import rejected with reasons; current theme remains intact |
| Index, glossary, and nomenclature wizard | Proposed diff and build steps are correct; cancel changes nothing |
| Stable release and update on Windows and Linux | Both packages and the shared update manifest attach to the selected release. A signed older NSIS or AppImage installation offers the new version, preserves pending work, and updates after consent. On Windows, an upgrade from a legacy installation succeeds with the old runtime in use. A lock in the current installation destination stops setup before overwrites. An altered package is rejected. |

Performance is measured on a mid-range Windows x64 laptop with SSD and 16 GB RAM. The fixture has at least 5,000 project files, 10,000 bibliography entries, and a 1,000-page PDF. The editor should be usable within three seconds of a cold start before lazy grammar startup; typing should remain responsive, tree expansion should not block the UI, and searches should begin yielding results within two seconds. TeX compilation time is reported separately because it depends on the project and installed distribution.

The release gate also includes keyboard-only operation, accessible labels and focus, light/dark contrast checks, DE/EN completeness, a dependency license audit, and recorded Windows installer and Linux AppImage tests. No public release is labeled complete until the entire version-1 scope passes.
