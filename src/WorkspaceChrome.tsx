import type { ReactNode, Ref } from "react";
import {
  BookOpen, FolderOpen, ListTree, PanelLeftClose, PanelLeftOpen, Search, Settings2, WandSparkles,
} from "lucide-react";
import { t, type Language } from "./i18n";
import { Button, IconButton } from "./ui";
import "./workspaceChrome.css";

export function WorkspaceHeader({
  language,
  title,
  fileMenu,
  paletteShortcut,
  paletteDisabled,
  onOpenPalette,
}: {
  language: Language;
  title: string;
  fileMenu: ReactNode;
  paletteShortcut?: string;
  paletteDisabled?: boolean;
  onOpenPalette: () => void;
}) {
  const palette = t(language, "commandPalette");
  const accessibleShortcut = paletteShortcut?.replace(/^Ctrl(?=\+|$)/i, "Control");
  return (
    <header className="topbar">
      <div className="topbar-project">
        {fileMenu}
        <strong className="topbar-title" title={title}>{title}</strong>
      </div>
      <div className="topbar-command-slot">
        <Button
          className="quick-command"
          type="button"
          aria-label={palette}
          title={paletteShortcut ? `${palette} (${paletteShortcut})` : palette}
          aria-haspopup="dialog"
          aria-keyshortcuts={accessibleShortcut || undefined}
          disabled={paletteDisabled}
          onClick={onOpenPalette}
        >
          <Search size={15} aria-hidden="true" />
          <span>{palette}</span>
          {paletteShortcut && <kbd aria-hidden="true">{paletteShortcut}</kbd>}
        </Button>
      </div>
    </header>
  );
}

const sidebarViews = [
  { view: "explorer", Icon: FolderOpen },
  { view: "search", Icon: Search },
  { view: "outline", Icon: ListTree },
] as const;

type SidebarView = (typeof sidebarViews)[number]["view"];

export function WorkspaceRail({
  language,
  sidebar,
  sidebarId,
  onZotero,
  onAssistants,
  onSettings,
  settingsButtonRef,
}: {
  language: Language;
  sidebar?: { view: SidebarView; collapsed: boolean; onSelect: (view: SidebarView) => void; onToggle: () => void };
  sidebarId?: string;
  onZotero?: () => void;
  onAssistants?: () => void;
  onSettings: () => void;
  settingsButtonRef?: Ref<HTMLButtonElement>;
}) {
  const SidebarToggle = sidebar?.collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <nav className="rail" aria-label={t(language, "workspaceViews")}>
      {sidebar && (
        <div className="rail-views">
          <IconButton
            className="icon-button rail-sidebar-toggle"
            label={t(language, sidebar.collapsed ? "showSidebar" : "hideSidebar")}
            icon={<SidebarToggle size={20} />}
            aria-controls={sidebarId}
            aria-expanded={!sidebar.collapsed}
            onClick={sidebar.onToggle}
          />
          {sidebarViews.map(({ view, Icon }) => (
            <IconButton
              key={view}
              label={t(language, view)}
              icon={<Icon size={20} />}
              aria-controls={sidebarId}
              aria-pressed={!sidebar.collapsed && sidebar.view === view}
              onClick={() => sidebar.onSelect(view)}
            />
          ))}
        </div>
      )}
      <div className="rail-tools">
        {onZotero && <IconButton label={t(language, "zotero")} icon={<BookOpen size={20} />} onClick={onZotero} />}
        {onAssistants && <IconButton label={t(language, "assistants")} icon={<WandSparkles size={20} />} onClick={onAssistants} />}
        <IconButton
          ref={settingsButtonRef}
          label={t(language, "settings")}
          icon={<Settings2 size={20} />}
          onClick={onSettings}
        />
      </div>
    </nav>
  );
}
