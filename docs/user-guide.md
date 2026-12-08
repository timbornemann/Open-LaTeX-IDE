# Open LaTeX IDE user guide

Open LaTeX IDE is a local desktop editor for LaTeX projects. See [review status](review-status.md) for the current evidence and open release gates.

## Install and first setup

When a public release is available, download the NSIS installer for Windows x64 or the AppImage for Linux x64 from [GitHub Releases](https://github.com/timbornemann/Open-LaTeX-IDE/releases). On Windows, run the per-user installer. On Linux, put the AppImage in a user-writable directory, mark it executable with `chmod +x <file>.AppImage`, and launch it. Development builds are described in the [README](../README.md).

Install a TeX distribution separately. The app detects TeX Live, TinyTeX, and MiKTeX tools on your system. If the app does not find one, enter the distribution's executable folder under **Settings → Build & preview → TeX installation path**. The folder should contain `latexmk` and your chosen PDF engine (`pdflatex`, `xelatex`, or `lualatex`). HTML output additionally needs `make4ht`; formatting needs `latexindent`; bibliography projects may need BibTeX or Biber. The current MiKTeX release lists Windows 11 as a prerequisite; Windows 10 support has not been verified.

MiKTeX's `latexmk` also needs a Perl runtime available to the app process. If **Build PDF** reports `MIKTEX_PERL_MISSING`, install Perl (for example, Strawberry Perl) or add the folder containing an existing `perl.exe` to your Windows user or machine `PATH`, then retry. For built-in MiKTeX PDF builds, the app can find a registered Perl directory even when its launcher inherited an older `PATH`; no app restart is needed for that registered change. A temporary, process-only `PATH` change still requires launching the IDE from that updated environment. TeX Live and TinyTeX may include a private Perl runtime for their own tools, but that does not automatically make it available to MiKTeX. Detecting `latexmk.exe` alone does not verify its script engine.

TexLab and LTeX+ are bundled with the planned app package for source completion and local language checks. They do not replace a TeX distribution. The grammar service runs locally and its language can be set per project.

## Start a project

The app normally restores your last used project. Turn off **Restore last project at startup** under **Settings → General** if you prefer the welcome screen. A project folder passed as `--open <folder>` takes priority over restoration. If the saved restoration folder is unavailable, the app shows the welcome screen and explains how to choose another location.

Use **File/Datei** > **Open project folder** to keep an existing folder as it is, or **New project** to create an empty project or a local article, report, or thesis template. **Open project folder** switches the current window to the chosen project; **Open project folder in new window** keeps this project window open. Each folder has one app window, so opening the same folder again focuses its existing window. **Recent projects** lists up to ten folders. The File menu also offers New file, Open file, Save, Save all, Close file, Close project, Settings, and Close window. You can open it with F10 or Alt+F in English / Alt+D in German, then use arrow keys and Enter; Escape closes it.

The IDE adds a short `.open-latex-ide/README.md` linking to the public GitHub repository when you open a writable project without one. Existing READMEs keep their contents.

Opening a file outside the current project switches to the file's immediate parent folder. Before switching projects or closing a project with unsaved work, choose **Save**, **Preserve recovery**, or **Cancel**. A failed save or Cancel leaves the current project open. **Close project** keeps this window on the welcome screen and removes that project as the automatic restoration target. If another project remains open, the most recently active one becomes the next restoration target. Ordinary **Close window** keeps its project available for restoration on the next launch.

The app detects saved files containing `\documentclass` as possible main documents. With **Automatic** selected, it uses a sole recognized root or an unambiguous root-level `main.tex` or `main.ltx`. To choose a different file, select the main-document name or prompt in the status bar, or use **Settings → Project → Main document**. An explicit choice is saved in `.open-latex-ide/project.json`. If a manual PDF or HTML build needs a main document, the IDE opens the chooser and continues the requested build when you confirm. Other personal choices, such as the window layout and theme, stay in your user app data.

Use the sidebar toggle at the top of the left rail to show or hide the sidebar. Explorer, Search, and Outline reopen it and select their panel. The Settings gear is below Assistants at the bottom of the rail.

Open the centered **Command palette** with the mouse or Ctrl+Shift+P. Browse grouped actions or type part of a command, category, or shortcut. The current window lists recently used commands at the top when the query is empty. Use the arrow keys and Enter to run an enabled result. Escape returns focus to where you were working. **Search** opens project search. **Find in file** and **Replace in file** open the active editor's search panel.

Open source files from the tree and use editor groups to keep source, PDF, or HTML visible side by side. The tree hides generated files under `.open-latex-ide/build/` by default. Project search streams matches and shows when its result or scan cap was reached; narrow the query if the result is partial.

Scroll the editor tab strip with the mouse wheel or trackpad. Drag a tab to reorder it or move it to another editor group. Right-click a tab or press Shift+F10 on it to pin it, move it by keyboard, or close tabs in its group. Pinned tabs stay at the beginning of their group and survive bulk closes. You can still close a pinned tab individually. If a bulk close affects unsaved files, choose whether to save or discard their changes, or cancel to keep all tabs open.

Drag a file or folder onto another folder in the Explorer to move it. Drop it on the **Explorer** heading to move it to the project root. The destination is highlighted while you drag. You can also use **Cut** and **Paste** on the destination. Moves or renames that affect document references show the proposed edits before applying them, and open tabs follow a successful move.

Drag a PNG, JPEG, or PDF onto a LaTeX source editor to insert a `figure` block at the drop line. It uses the image already in the project, or imports a graphic from the system file manager into the project's `figures/` folder. You can drop one file at a time, up to 32 MiB for drops from the system file manager. The graphics path is relative to the main document's folder, including when you edit a chapter in a different folder.

Use Tab to step through the width, caption, and label. Shift+Tab goes back and Escape exits the snippet. Include `\usepackage{graphicx}` in your preamble to use `\includegraphics`. Undo in the editor removes the inserted source. Imported graphics remain available in the Explorer.

Right-click an Explorer row or focus it and press Shift+F10 for its actions. Create files and folders inside a folder from its menu, or at the project root from the Explorer toolbar. **Copy** and **Paste** leave the original in place, and **Duplicate** creates a copy in the current folder. The menu also includes path copying, system file manager access, and setting a TeX file as the main document. Rename opens beside the row.

Choose **Pin file** on a frequently used file to put it above other files in its folder. Subfolders stay above the files. A small pin marks the row, and **Unpin file** returns it to its alphabetical position. The app remembers the pins when you reopen the project.

Select **Outline/Gliederung** in the activity rail to see the structure of the project from the effective main document. Chapters and sections from files included with commands such as `\input` and `\include` appear in document order. Included sources without headings or captions can appear as file links. The tree stays rooted at the main document as you switch editor tabs and updates after unsaved edits. If there is no main document yet, choose one from the outline. Complex macros and dynamic inclusions may leave the outline incomplete.

Select a row to open its source file and highlight the matching line. With a built PDF and matching SyncTeX data, the PDF also jumps beside the source. If several positions are available, the app checks nearby PDF text for the title. An older build can map unsaved changes approximately. Outline navigation does not save or build. Use the disclosure controls or arrow keys to expand and collapse sections. Open **Document tools** for the current file's sections, figures, tables, bibliography entries, or titled lists. References, code actions, and **Restart TexLab** are also available there.

## Edit, build, and preview

Long source lines wrap to the width of each editor pane. Wrapped rows share the original line number and leave the file text intact. Turn off **Wrap long lines** under **Settings → Editor** to scroll horizontally.

Drag over text or hold Shift while moving the caret to select it. Other occurrences are outlined so you can distinguish them from the selection. Right-click in the text or press Shift+F10 for editing actions. At an underlined spelling or grammar diagnostic, the menu shows the available LTeX+ suggestions. Ctrl+. opens the menu at the caret. Choosing a correction edits the current buffer and can be undone with Ctrl+Z.

The language checker skips recognized LaTeX3 command names, variables, and complete `\keys_define:nn` definitions. It also skips module and message identifiers in standard message declarations and braced names of constructed control sequences. It checks prose such as captions and the text of messages.

Use **Undo** and **Redo** from the editor context menu or press **Ctrl+Z** and **Ctrl+Y**. Each file keeps its history as long as it has an open tab, including after saving or switching tabs. If the file is open in two editor groups, both views share the same history. Closing its last tab, taking a different disk version, or reopening the project starts a fresh history.

Use Ctrl+F to find text in the current file and Ctrl+H to show replacement controls. Enter and Shift+Enter move between matches, and Escape returns focus to the editor. Select text before opening Find to use it as the initial query. Use the search sidebar for searches across the project.

Type a backslash in a LaTeX source file to see command suggestions, including recognized commands from connected project files and unsaved open buffers. Complete an environment name after `\begin{` or `\end{`. Use the arrow keys to select a suggestion and read the available description, syntax, example, or project source beside the list. The list stays open during auto-save. If formatting on save moves the command, suggestions refresh at the new position when the command can still be identified. Optional arguments are left out so their defaults apply. After inserting a snippet, use Tab and Shift+Tab to move between fields, or Escape to leave the snippet. Existing arguments are kept. A partial scan is marked in the suggestion details. Dynamic includes and complex macro definitions may be missed or may insert only a name. Reference and citation suggestions continue to come from TexLab. Completion does not save or build the project.

Completing a known command such as `\frac` or `\textbf` places the cursor in its first required argument. The hint follows the cursor through the arguments. For a path command such as `\input{}`, type inside the braces or press Ctrl+Space to see matching project entries. Select a folder to continue browsing inside it, or select a file to insert its path. Built-in LaTeX builds interpret these suggestions relative to the directory of the main document.

Point at a project command or select its complete name to see its declaration and source location. Choose **Go to definition** to open and highlight it. **F12** jumps to a unique declaration or opens a choice when the command has several matches. The context menu also provides keyboard access to the definition preview.

Auto-save is on by default under **Settings → Editor**. In the default live mode, a visible empty PDF preview builds once a main document is available. As you write, each edit restarts the 1.2-second pause. After the pause, the app saves the changes and builds from the saved files. **Settings → Build & preview** lets you adjust the pause, build on save, use a timed interval, or build manually. When you turn off auto-save, save your edits to include them in preview builds. You can use the PDF or HTML build action at any time.

Under **Settings → Project → PDF engine**, **Automatic from main document** reads the saved main file's header. For example, put `% !TeX program = lualatex` above `\documentclass` to select LuaLaTeX. The other supported values are `xelatex` and `pdflatex`. Select the current engine in the status bar to open the Project settings page. Choose a specific engine in the PDF engine field to override the directive for the project.

Scroll through the PDF pages in one continuous view. The page number follows your reading position. Use the page field or arrow buttons to jump to a page, or use search to jump to a matching page. Zoom, text selection, export, opening in an external viewer, and a Windows print request through the registered PDF application are available. While a new PDF is building or has errors, the last successful PDF stays visible and is marked as out of date. The progress bar shows activity during the build and while the new PDF opens. With `latexmk`, the status shows the current typesetting, bibliography, or index pass when available. The number of passes depends on the build output, so the bar has no percentage. Once the new PDF loads, the preview keeps the zoom and reading position where possible. Open **Problems** or the build log to inspect build errors.

When you reopen a project that already has a generated PDF, the IDE opens that preview from the build folder. After a restart it is marked out of date until a new build succeeds. You can start a build manually or let your normal automatic build setting refresh it.

Choose **Show PDF outline** in the PDF toolbar to open the sidebar to the right of the displayed PDF. Drag the divider to adjust the width, or focus it and use the Left and Right arrow keys. Expand a heading to see its bookmarks and select an entry to scroll to that position. The sidebar is also available for PDFs opened from the Explorer. If it is empty, the document has no usable internal bookmarks. LaTeX projects can embed bookmarks when building the PDF, for example with `hyperref`.

When the built PDF has matching SyncTeX data, use **Forward search** (default **Ctrl+Enter**) from the LaTeX editor to scroll to the corresponding PDF position. Double-click a location on any PDF page to center and highlight the matching source line beside the PDF. The marker clears as you move the cursor or edit. Selecting an item in the project outline also jumps to its PDF position when available.

HTML builds use `make4ht` and appear in an isolated preview with local assets, navigation, and search. Automatic HTML updates run only while its preview is visible. **Export PDF** saves a `.pdf`. **Export HTML bundle** saves a `.zip` containing the HTML plus its local CSS, images, fonts, and linked pages. Extract the ZIP before opening its HTML file elsewhere. The export does not replace an existing file. PDF and HTML retain their last successful results independently.

The **Format** command uses the selected TeX installation's `latexindent`. Enable **Format on save** under **Settings → Editor** to format LaTeX and BibTeX files as they are saved. If the formatter fails, the app saves the current text and shows a formatting warning. MiKTeX's `latexindent` needs Perl with the required modules, such as `YAML::Tiny`. The app can open a project terminal on explicit request. Terminal commands are your own local commands, so review them as you would in a normal terminal.

In **Problems**, read the full message, its severity, the reporting tool, and the available file position. Jump to a project file from its location. Use the search box, severity and source filters, and sort selector to find relevant findings. Copy an individual problem or choose **Copy displayed problems** to copy the current list. The build log shows the raw tool output.

## Trust and missing packages

Opening a project does not grant its scripts permission to run. Custom build profiles, shell escape, executable `.latexmkrc`, project `.mk4`, and discovered `.make4ht` scripts require a review and a content-bound trust decision. Review the displayed recipe and script text before granting trust. Editing an approved recipe changes its fingerprint and prompts again. Expand **Custom build profiles** under **Settings → Project** to manage profiles. Use **Revoke trust** on the same page to remove recorded approvals for that folder.

If a live build needs a main document, trust approval, or package confirmation, the preview shows what needs attention while you continue editing. Use the manual build action to open the chooser or review.

When TeX reports a missing package, the app uses a bounded check of the selected main document and its statically referenced project files to resolve exact package IDs. The default policy asks once before installing that list with **Install all**. **Settings → Build & preview → Missing packages** also offers automatic installation with per-package progress, or never install. The automatic setting also applies to current live builds. You can cancel a running batch. A failure stops later packages and returns to a review before retrying. The app starts one new build only after the full batch succeeds. Unchecked dependencies may reveal more missing packages in a later build and prompt another batch. The selected distribution handles downloads and permission requirements. Unresolved files, unsupported installation, the never-install policy, and failures show manual guidance. The last successful preview remains available.

## Bibliography and research tools

Open **Zotero** from the activity rail. With Zotero running and local access enabled, search your personal library by title, author, or year, or filter it by collection and document type. Select a result to see its available publication details, DOI, and abstract. Results contain sources such as articles or books.

Select a project `.bib` file or enter a new relative path that ends in `.bib`. Use **Preview import** to inspect the BibTeX entry, copy the citation, or review changes before applying them. If a key already exists, choose to reuse it or provide another. To insert a citation in the same operation, place the cursor in a LaTeX file before opening Zotero and enable **Insert citation in source**. Save the source if the dialog prompts you. A new bibliography file is created when you confirm the preview. Include it in your LaTeX document before building the bibliography. You can choose a primary bibliography under **Settings → Project**.

If the connection is unavailable, open Zotero and enable access for other applications under **Settings → Advanced**. Retry in the citation browser. Direct `.bib` editing remains available.

Index, glossary, and nomenclature assistants propose source and build-recipe edits as a diff. Apply only the edits you want. A proposed `.latexmkrc` change is executable configuration, so a later build still needs a fresh trust review.

## External changes and recovery

Clean open buffers reload when their disk file changes. If you have unsaved changes, the app shows both versions and asks which to keep; it does not silently overwrite either copy. On window close, choose **Save**, **Preserve recovery**, or **Cancel**. Preserve recovery stores unsaved text in your local user app data without replacing the disk file. At the next open, review the recovery and disk versions before saving. Keep recovery files until you have confirmed the intended text is on disk.

An invalid `.open-latex-ide/project.json` stays on disk. The project opens in a repair state with builds disabled; use the repair editor to correct the JSON. The app validates the result before writing and retains unknown fields when supported.

## Settings and updates

Open **Settings** from the top bar or the File menu and choose a page in the sidebar.

| Page | Controls |
| --- | --- |
| General | Interface language and startup behavior |
| Appearance | System, light, or dark mode, display density, and theme import/export |
| Editor | Font size, auto-save, and formatting on save |
| Build & preview | Preview timing, missing-package policy, and TeX installation path |
| Project | PDF engine, bibliography, document language, custom build profiles, and trust for the open project |
| Keyboard shortcuts | Edit, clear, or reset a shortcut |
| Dictionary | Manage personal words for German and English |
| Updates | Check for, download, and install signed releases |

Theme imports validate their tokens and contrast before activation. The personal dictionary is stored in user app data.

Signed release builds check for updates at startup and daily. You can also check under **Settings → Updates**. Checks send only requests for release metadata. When a newer version is available, choose **Install update** from the app's notice or the Updates page. The app checks the signature and asks you to close other project windows and handle pending work before installation. On Linux, the app replaces the AppImage in place and restarts. A development build without the release key needs a one-time installation of a signed package before it can receive in-app updates.

On Windows, the app stops its language services before launching the installer. Upgrades from the original Windows layout install the current language runtime in a separate folder so an older service can finish using its own files. This can leave an additional copy of the legacy runtime in the installation directory. If the installer reports a locked file in its current destination, save your work, close the IDE, and retry the downloaded setup. If the file remains locked, restart Windows and run setup before opening the IDE.

## Troubleshooting

For build problems, check the build log and the TeX installation path under **Settings → Build & preview**. Verify your distribution has `latexmk` for PDF builds and `make4ht` for HTML builds. For grammar or completion problems, use the language-service restart action and inspect its status. For failed package installation, check the distribution's permissions and the package policy in **Build & preview**. A missing Zotero connection does not prevent normal bibliography editing.

Open a project under a writable local folder. If Windows denies access, the app reports the file operation error; move the project or adjust its permissions rather than running the editor with broad administrator privileges.
