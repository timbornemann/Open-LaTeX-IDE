# Design system

## Purpose and source of truth

The interface should feel like a calm writing workspace: neutral surfaces, legible text, restrained controls, and a graphite default accent. The visual system is shared across the entire app. Feature views consume tokens and central components; they do not define their own button, panel, dialog, or theme rules. This specification applies to both German and English UI copy.

The design system has three layers:

1. **Tokens** — colors, typography, spacing, radii, borders, elevation, icon sizes, and motion.
2. **Primitives** — accessible buttons, inputs, menus, dialogs, tabs, splitters, tree rows, and status elements.
3. **Compositions** — explorer, editor group, preview host, command palette, problems/build panel, settings, and assistants.

The eventual code layout should have one token source and one shared component package consumed by all feature modules. A component catalog should show every state in both built-in themes, DE/EN, keyboard focus, and reduced-motion mode.

## Application identity

The application mark combines a mint backslash and a white T on a rounded graphite tile. [The SVG master](../src-tauri/icons/logo.svg) is the source for the welcome screen, favicon, native app icons, installer, and repository README. In the workspace, keep the mark separate from controls and file-type icons.

To regenerate the desktop icons, run `pnpm exec tauri icon src-tauri/icons/logo.svg --output <staging-directory>` and copy `icon.ico` and `icon.png` back into `src-tauri/icons/`. Use the same command with `--png 40 --png 100` for the installer artwork. Place the 40 px mark at (8, 8) on a white 150 × 57 canvas for the header. Place the 100 px mark at (32, 107) on a graphite `#121416` 164 × 314 canvas for the sidebar. Export both as 24-bit BMPs for NSIS.

## Color tokens

Colors below are the initial reference values. Every component uses semantic names rather than literal hex values. The app supports light, dark, and system selection. System mode selects the corresponding built-in or imported variant on OS theme changes.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `canvas` | `#F7F7F5` | `#121416` | Window background |
| `surface` | `#FFFFFF` | `#1B1E21` | Editor chrome, panels, menus |
| `surfaceRaised` | `#EFEFEC` | `#252A2E` | Hover and raised controls |
| `text` | `#1C2125` | `#F4F5F6` | Primary text |
| `textMuted` | `#59636B` | `#B7BEC4` | Secondary text |
| `border` | `#D5D9DC` | `#3D444A` | Decorative one-pixel panel dividers |
| `accent` | `#4E5B66` | `#C8D0D7` | Active selection and focus |
| `onAccent` | `#FFFFFF` | `#182027` | Text on accent |
| `error` | `#A92828` | `#FF9691` | Errors |
| `warning` | `#805400` | `#F2CB75` | Warnings |
| `success` | `#16623D` | `#8ED9A8` | Success |
| `selection` | `#DDE3E6` | `#38444C` | Active text or tree selection |
| `searchMatch` | `#F3E6BD` | `#665329` | Search match background |
| `errorSurface` | `#F8E9E8` | `#3D2525` | Error background |
| `warningSurface` | `#F8F2DF` | `#3F3522` | Warning background |
| `successSurface` | `#E6F2EA` | `#23392E` | Success background |

The default editor syntax palette uses sparing color to distinguish concepts while leaving prose visually dominant:

| Syntax token | Light | Dark |
| --- | --- | --- |
| `syntax.command` | `#385D73` | `#A9C8D7` |
| `syntax.environment` | `#6A4B7C` | `#C9ADD9` |
| `syntax.math` | `#8B4B23` | `#E7B991` |
| `syntax.comment` | `#6A737B` | `#A7B0B8` |
| `syntax.path` | `#356653` | `#A9D4BB` |

Normal text uses `text`. The focus ring uses `accent`; the SyncTeX highlight uses `selection` plus an outline. Do not use color alone to distinguish severity: add icons and labels. The listed primary, muted, status, and syntax text colors have at least 4.5:1 contrast against their reference surface. `border` is a decorative divider and may have lower contrast. Editable fields use the derived `controlBorder` token, set to the validated `textMuted` color, so their boundaries exceed the 3:1 non-text minimum on their actual surface in both built-in and imported variants. Focus rings use the separately validated `accent` token. Theme import must validate these semantic foreground/background pairs; a low-contrast decorative divider is not a substitute for a control boundary.

A user-selectable accent changes `accent` and `onAccent` in both variants only after contrast validation. The initial choice is graphite. The semantic severity colors remain independent of accent.

## Typography, dimensions, and motion

- UI font: Windows system UI font (Segoe UI Variable, then Segoe UI, then system sans-serif). Editor font: Cascadia Code when available, then Consolas, then system monospace. Do not require a downloadable font.
- Base UI text: 13 px with 19 px line height. Compact metadata: 12/17. Section title: 15/22, medium weight. Editor: 14/22 by default, user-adjustable from 11 to 24 px.
- Spacing scale: 4, 8, 12, 16, 24, and 32 px; 2 px only for icon alignment. Standard control height: 30 px; dense tree row: 28 px; tabs: 34 px; toolbar: 40 px. Hit targets for small icons extend to at least 28 by 28 px.
- Corner radii: 4 px for fields and controls, 8 px for dialogs and menus. Dividers: 1 px. Use elevation mainly through surface contrast and border, not large shadows.
- Animation: 120–180 ms for small transitions; no motion for core typing, scrolling, preview refresh, or diagnostics. Respect OS reduced-motion preference and remove nonessential transitions.
- Keep panel density adjustable between comfortable and compact without changing component structure.

## Shell and layout

Default desktop layout at 1366 by 768:

~~~text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Project name     Quick command/search                         Window actions │
├────┬─────────────────┬───────────────────────────┬─────────────────────────┤
│Rail│ Explorer /      │ Source tabs               │ PDF or HTML tabs        │
│    │ Outline / Search├───────────────────────────┼─────────────────────────┤
│    │                 │ CodeMirror editor         │ Preview                 │
│    │                 │                           │                         │
├────┴─────────────────┴───────────────────────────┴─────────────────────────┤
│ Problems | Build log | Terminal                              Panel actions  │
├──────────────────────────────────────────────────────────────────────────────┤
│ Branch-free project status | Main file | Engine | Build state | Cursor | Lang │
└──────────────────────────────────────────────────────────────────────────────┘
~~~

The initial sidebar is 248 px, the source/preview split is 55/45, and the optional bottom panel is 220 px high. All pane boundaries are keyboard- and pointer-resizable and persist per window. The rail switches Explorer, Search, and Outline. Panels can collapse so that the editor remains usable at the minimum window size of 1024 by 680. Several editor groups may contain source or preview tabs; opening PDF beside source is the default, not a fixed restriction. Opening another project folder switches the current window by default; the explicit new-window action opens it in another window.

Editor tab strips hide the native scrollbar while keeping horizontal scrolling and active-tab reveal. The selected tab has a visible accent, pinned tabs show a pin at the beginning of the group, and the PDF and HTML controls use labeled file icons. Narrow groups move toolbar controls into an actions menu to leave enough space for tabs. Dragging shows the insertion edge and scrolls the strip near its boundaries. The shared Menu provides context actions at the selected tab, including keyboard alternatives to dragging. Bulk close lists affected unsaved files in one shared Dialog.

The top bar places **File/Datei** and the project title on the left, with a centered command palette trigger. Windows retains its native title bar and window controls. Long project titles can truncate visually while retaining their full text in the tooltip. Keep the command trigger reachable when space is tight and omit its shortcut hint before reducing the clickable control. The File menu shares action definitions, enabled states, shortcuts, and callbacks with the palette and keybindings. It groups creation, opening, recent projects, saving, closing, and settings. Recent projects show a name and distinguishing path, with the full path exposed to assistive technology and a tooltip. A submenu contains at most ten recent folders. The menu and its submenu fit the viewport at 1024-pixel minimum width and 200% zoom.

The left rail places the sidebar toggle above Explorer, Search, and Outline. The toggle indicates the current sidebar state with distinct icons and an expanded attribute. Selecting an activity reveals its sidebar panel. Zotero, Assistants, and Settings sit at the bottom in that order. Settings remains available when no project is open.

The command palette groups available actions by task and shows recently run actions in the current window. Search matches command names, categories, supported keywords, and shortcuts. The filter accepts multiple words and spelling without diacritics. The active result remains in view during keyboard navigation. Keep the real shortcut on each result and visibly distinguish unavailable results from actionable commands.

The status bar shows only actionable state: main document, TeX engine, build progress/result, SyncTeX availability, cursor position, and document language. The main-document control displays the effective source path or an invitation to choose one. Both states open the same chooser used before a manual build without a main document. The Project settings page uses the same field and shows the automatic result. Errors link to the Problems panel. The terminal never opens automatically.

The status bar shows the effective PDF engine and opens the Project settings page. That page offers automatic selection from the main document and explicit built-in choices.

## Component contract

Every component documents appearance, keyboard behavior, accessible name, loading/empty/error states, and theme tokens. The shared library begins with:

| Layer | Components |
| --- | --- |
| Primitives | Button, IconButton, TextField, SearchField, Select, Toggle, Checkbox, Menu, Tooltip, Dialog, Toast, Progress, Badge, Tabs, TreeRow, Splitter, StatusItem |
| Shell | AppShell, ActivityRail, Sidebar, EditorGroup, PreviewHost, BottomPanel, StatusBar, CommandPalette |
| Workflows | FileExplorer, OutlineTree, SearchResults, ProblemsList, BuildLog, PdfToolbar, HtmlToolbar, BibEntryPicker, DiffReview, AssistantStep, SettingsSection |

Shared states are `default`, `hover`, `pressed`, `focusVisible`, `selected`, `disabled`, `busy`, `error`, `empty`, `dirty`, and `stale`. A stale preview shows a visible but quiet marker and retains its last successful content. A dirty tab has a shape marker and accessible label. A busy build reports progress in text as well as animation. Dialogs have predictable initial focus, Escape handling, and focus restoration.

Live preview keeps the editor focused and uses localized status text for waiting, building, and a stale result. During a PDF build or PDF load, add an indeterminate progress bar to the status. Show a static indicator with reduced motion. When the preview has no artifact yet, show the status and progress in its empty view. Keep diagnostics in Problems and the build log. Missing main documents and required approvals use a quiet preview status during background builds. An explicit manual build opens the applicable chooser or confirmation.

Use the existing stale marker for a PDF recovered from a previous app session. Loading that PDF uses the normal preview loading state.

Feature views compose primitives. For example, Zotero import and file-rename review both use the same DiffReview, Dialog, Button, and conflict treatment; only their content differs. A component change must be checked in light/dark, compact/comfortable, DE/EN, high zoom, and keyboard mode.

The Zotero browser places searchable, keyboard-navigable results beside source metadata and import settings. At narrow widths the sections stack in reading order. Result rows stay readable with long titles and creator lists. The import workflow keeps the selected source and target when showing the citation, BibTeX, and suggested file changes. Use distinct status text for an empty search, a disabled local API, and an unavailable connection.

Settings uses the shared dialog and form controls. The category sidebar marks the selected page and stays within reach as the page content scrolls. Use visible page headings and group related controls. Show a timing field only for the preview mode it applies to and keep advanced build-profile controls in a disclosure. Make category selection operable by keyboard and keep both navigation and controls within reach at high zoom. Show a localized empty state on the Project page when no project is open.

Problems uses shared fields, selects, and buttons. Severity has a written label. Each entry wraps its message and shows the reporting tool and available position. The editor tooltip also shows the tool and its diagnostic code when available. A workspace file can be opened from the entry, while a toolchain file is a display location. Search, severity and source filters, and sorting apply to the visible list. The copy actions include the message and its context for one entry or the current list.

The project outline uses shared tree rows for the main document and its included sources. Show the effective main path near the top and provide the main-document chooser when necessary. Rows expose their source path and distinguish included files from headings. Selecting a row opens its source and, when available, its PDF position. The source group remains active while the PDF is shown beside it. Disclosure controls expand or collapse children. Arrow keys, Home, and End move within the tree. Enter or Space navigates. Localize loading, updating, empty, unavailable, error, and partial-result states. During a same-root refresh, preserve visible rows, focus, and expansion where possible. Document tools provide a separate disclosure for active-file language actions and symbols.

The PDF toolbar toggles the outline inside its own tab. Place it to the right of the PDF with the shared keyboard- and pointer-resizable splitter. Share the tree keyboard and disclosure behavior with the project outline. Give bookmarks and pages separate scrolling areas, and keep both accessible in narrow splits. Use localized loading, empty, error, and partial states. Selecting a bookmark keeps the viewer zoom and scrolls the continuous stack to the available destination.

The editor's completion list and information panel use `surface`, `surfaceRaised`, `text`, `textMuted`, and `border`; the selected option and its details and icon use `accent` and `onAccent`. Show the available description, LaTeX syntax, example, and source alongside the selected option. Keep the headings localized and render language-server documentation as text. Snippet fields use `selection` and an `accent` outline. These semantic tokens update with light, dark, system, and imported themes without recreating the editor. Completion is keyboard operable; Tab and Shift+Tab move through active snippet fields and Escape dismisses them. A partial project scan is identified in localized metadata.

Show argument hints near the insertion point without obscuring the current line. Emphasize the active argument in the localized signature. Workspace paths use the shared completion list, with folder labels that distinguish destinations users can continue browsing.

The editor caret uses the text token. Focused and unfocused selections keep readable foreground and background colors. Matching occurrences use outlines, and the active line uses an edge marker to keep the selection visible. The Find and Replace panel uses the editor's top panel and shares control, focus, and match tokens. The editor context menu anchors to the pointer or caret and restores editor focus before invoking an action. Quick fixes appear at the relevant diagnostic while standard editing actions remain available.

Undo and Redo act on the file in the focused editor group. Their context menu uses the same history as the keyboard shortcuts. Returning to an open tab retains the available actions regardless of which group was last active.

Wrap source lines within the editor pane by default. The gutter labels each logical source line once. The Editor settings page offers horizontal scrolling for long lines.

Source jumps center the destination and mark the line with a selection tint and an accent edge. A valid definition range adds an outline around the target text. The marker is separate from the editable selection and clears on a cursor move or text edit. A command preview stays near the token, shows bounded source excerpts and file positions, and offers keyboard-operable jump actions. Escape dismisses the preview.

The missing-package dialog composes Dialog, Button, and Notice. It first reports that the main document is being checked, then lists each exact resolved package ID from the bounded scan in one review with one **Install all** action. During installation it shows the current package number and count, the current ID, bounded output, and Cancel. A failed or canceled batch returns to a review before retry. Unresolved files and unchecked dependencies receive separate explanations; manual instructions appear when installation is unavailable, disallowed, or failed. The dialog keeps focus and state while a backend command is pending.

A background update check offers an available version through a dismissible, localized shell notice. Its install action uses the same confirmation and installation flow as Settings. The notice leaves focus where the user is working. Settings display availability, progress, and installation errors. A Windows installer blocked by locked files in its current runtime destination provides a localized next step before any package files are replaced.

Explorer rows use file and open/closed folder icons, branch guides, and the shared tree focus and selection states. Folder loading is indicated on its row without changing the surrounding layout. Context menus open at the pointer or focused row and stay within the viewport. Create and rename forms anchor to their invoking row or toolbar button. Confirmations for permanent changes use the shared Dialog.

When dragging an Explorer row, identify the source and highlight the destination folder or project root. Keep the keyboard move workflow through Cut and Paste available. Reuse the reference review when a drop changes document paths.

On a LaTeX editor, show a copy cursor for a supported Explorer image or a file-manager drop. Insert the figure beside the targeted source line and select its width field. Use the existing snippet selection styles and Tab navigation for width, caption, and label. Report rejected files through the workspace notice.

Mark pinned files with a small pin icon and a localized accessible description. Keep the file icon, row height, and focus treatment. Offer pin and unpin through the file context menu.

## Themes

Theme files are declarative JSON, not arbitrary CSS. The public theme contract is versioned:

~~~json
{
  "schemaVersion": 1,
  "id": "example.theme",
  "name": "Example Theme",
  "variants": {
    "light": { "colors": {}, "syntax": {} },
    "dark": { "colors": {}, "syntax": {} }
  }
}
~~~

The actual file must include every UI and syntax token listed in the two tables above. Values are opaque `#RRGGBB` colors. Import rejects malformed JSON, missing tokens, duplicate IDs, unsupported versions, and insufficient required contrast, with a localized explanation. It never executes theme content. Export writes the same schema. A failed theme load preserves the active theme; startup failure falls back to the built-in graphite theme. User font size and panel density remain personal settings rather than theme-file fields.

## Interaction and accessibility rules

- All primary actions have command-palette entries. Standard shortcuts are VS Code-like and user-remappable; shortcut conflicts are detected before saving.
- The File/Datei menu opens from its trigger, F10, or Alt+F in English / Alt+D in German. Arrow keys move among enabled menu items and open or return from a submenu; Home/End move to the first/last enabled item, Enter/Space activates, Escape closes and restores focus, and an outside click dismisses. Disabled items remain announced but are skipped by keyboard navigation. The menu closes before an action opens a native picker or dialog so its focus restoration cannot take focus away. Modal dialogs take precedence over menu mnemonics.
- Keyboard users can reach the rail, tree, tabs, editor, preview controls, Problems panel, and status actions. Splitters expose keyboard resize controls. Focus is always visible and never hidden under a panel.
- File operations, Zotero insertion, and assistant-generated edits show a preview when they can alter several source locations. Confirmations name the files and the action; cancel leaves files unchanged.
- Search and indexing stream results. Large folders use virtualized rows; no interaction waits for the entire project scan.
- PDF and HTML preview toolbars share control placement where functions match, but HTML never suggests SyncTeX. Zoom, search, and active page/section are visible without persistent toolbars covering content.
- Leave a visible gap between PDF pages in the vertical stack. The toolbar reflects the current page during scrolling. Page controls and search bring their results into view. A forward SyncTeX jump scrolls to the result and marks the point on the destination page.
- All icons have labels or accessible names. Error and success messages use plain language and include a direct action when possible. DE/EN text is designed for expansion without truncating essential information.
- Validate the built-in palettes and imported themes to WCAG 2.2 AA contrast criteria, test at 200% UI zoom, and honor reduced motion.

## Design review checklist

Before a component or view is accepted, verify token-only styling; all documented states; keyboard focus and Escape behavior; DE/EN strings; light, dark, and system appearance; 200% zoom; reduced motion; narrow-window layout; and a large-project loading state. Use screenshots of the component catalog and main workspace for visual review.
