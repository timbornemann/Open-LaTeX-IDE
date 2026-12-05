import { lazy, Suspense, useEffect, useState, type DragEvent } from "react";
import { Ellipsis, FileCode2, FileText, Play, Split, Square, X } from "lucide-react";
import type {
  Artifact,
  BuildEvent,
  BuildTarget,
  Diagnostic,
  EditorGroup,
  GroupTab,
  ReviewedChange,
} from "./bridge";
import type { OpenDocument } from "./model";
import type { AutoPreviewState } from "./livePreview";
import type { Language } from "./i18n";
import { t } from "./i18n";
import { Editor, type EditorSearchRequest } from "./Editor";
import type { FigureDrop } from "./editorFigureDrop";
import { Button, IconButton, Notice, Splitter, Tabs, type TabDropTarget } from "./ui";
import type { PdfJump } from "./outlineNavigation";
import { addTab, mergeEditorTabs, moveTab, setTabPinned, tabKey, type TabDropTarget as TabPosition } from "./editorTabs";
import { EditorTabMenu } from "./EditorTabMenu";
import { Menu, type MenuAction, type MenuAnchor } from "./Menu";
import type { LspRange } from "./lspActions";
import type { SourceNavigation } from "./sourceNavigation";

export { addTab, moveTab, pruneUnavailableSources, tabKey } from "./editorTabs";

const Preview = lazy(() =>
  import("./Preview").then((module) => ({ default: module.Preview })),
);
const basename = (path: string) => path.split("/").pop() ?? path;
const tabDragType = "application/x-open-latex-tab";
const outlineTabId = (workspaceId: string, groupId: string, tab: GroupTab) =>
  JSON.stringify([workspaceId, groupId, tabKey(tab)]);
type PdfOutlineLayout = { open?: boolean; divider?: number };

function previewIcon(kind: BuildTarget) {
  return kind === "pdf" ? <FileText size={16} /> : <FileCode2 size={16} />;
}

export const initialGroups: EditorGroup[] = [
  { id: "source", tabs: [], active: null },
  { id: "preview", tabs: [{ kind: "pdf" }, { kind: "html" }], active: "pdf" },
];

/** Pick a visible preview after workspace/session restoration. */
export function preferredPreviewTarget(
  groups: EditorGroup[],
  activeGroup: string,
  previous: BuildTarget = "pdf",
): BuildTarget {
  const activeTabs = groups
    .map((group) => ({
      groupId: group.id,
      tab: group.tabs.find((tab) => tabKey(tab) === group.active),
    }))
    .filter(
      (item): item is { groupId: string; tab: GroupTab & { kind: BuildTarget } } =>
        item.tab?.kind === "pdf" || item.tab?.kind === "html",
    );
  const focused = activeTabs.find((item) => item.groupId === activeGroup);
  if (focused) return focused.tab.kind;
  if (activeTabs.some((item) => item.tab.kind === previous)) return previous;
  return activeTabs[0]?.tab.kind ?? "pdf";
}

export function sourceGroupForPath(
  groups: EditorGroup[],
  path: string,
  activeGroup: string,
): string | null {
  const key = tabKey({ kind: "source", path });
  return (
    groups.find((group) => group.id === activeGroup && group.active === key)?.id ??
    groups.find((group) => group.active === key)?.id ??
    groups.find((group) =>
      group.tabs.some((tab) => tab.kind === "source" && tab.path === path),
    )?.id ??
    groups.find((group) => group.tabs.some((tab) => tab.kind === "source"))
      ?.id ??
    groups.find((group) => group.id === activeGroup)?.id ??
    groups[0]?.id ??
    null
  );
}

/** Reveal the built PDF beside, without replacing or focusing, the source group. */
export function revealPdfBesideSource(
  groups: EditorGroup[],
  sizes: number[],
  sourceGroup: string,
  newGroupId: string,
): { groups: EditorGroup[]; sizes: number[] } | null {
  if (!groups.some((group) => group.id === sourceGroup)) return null;
  const others = groups.filter((group) => group.id !== sourceGroup);
  if (!others.length) {
    return {
      groups: [...groups, { id: newGroupId, tabs: [{ kind: "pdf" }], active: "pdf" }],
      sizes: [50, 50],
    };
  }
  const destination = others.find((group) => group.active === "pdf") ??
    others.find((group) => group.tabs.some((tab) => tab.kind === "pdf")) ??
    others.find((group) => group.active === "html") ?? others[0];
  return { groups: addTab(groups, destination.id, { kind: "pdf" }), sizes };
}

export function sourceLayoutBesidePdf(
  groups: EditorGroup[],
  sizes: number[],
  pdfGroupId: string,
  path: string,
  newGroupId: () => string,
): { groups: EditorGroup[]; sizes: number[]; groupId: string } | null {
  if (!groups.some((group) => group.id === pdfGroupId && group.active === "pdf")) return null;
  const neighbors = groups.filter((group) => group.id !== pdfGroupId);
  if (!neighbors.length) {
    const groupId = newGroupId();
    return { groups: [{ id: groupId, tabs: [], active: null }, ...groups], sizes: [50, 50], groupId };
  }
  const sourceGroups = neighbors.filter((group) => !group.active || group.active.startsWith("source:"));
  const groupId = sourceGroupForPath(sourceGroups.length ? sourceGroups : neighbors, path, "");
  return groupId ? { groups, sizes, groupId } : null;
}

type Props = {
  workspaceId: string;
  language: Language;
  keybindings?: Record<string, string>;
  editorLineWrapping?: boolean;
  figureDrop?: FigureDrop;
  groups: EditorGroup[];
  activeGroup: string;
  groupSizes: number[];
  onLayout: (
    groups: EditorGroup[],
    activeGroup: string,
    sizes: number[],
  ) => void;
  documents: Record<string, OpenDocument>;
  diagnostics: Diagnostic[];
  artifacts: Partial<Record<BuildTarget, Artifact>>;
  builds: Partial<Record<BuildTarget, BuildEvent>>;
  autoPreview?: Partial<Record<BuildTarget, AutoPreviewState>>;
  assetPreviews: Record<string, { mimeType: string; artifact: Artifact }>;
  assetErrors: Record<string, string>;
  onRetryAsset: (path: string) => void;
  jump: PdfJump | null;
  navigation: (SourceNavigation & { groupId?: string }) | null;
  insertion?: { path: string; text: string; id: number } | null;
  editorSearchRequest?: (EditorSearchRequest & { groupId: string; workspaceId: string }) | null;
  onSearchRequestHandled?: (id: number) => void;
  onSourceSelect: (path: string) => void;
  onCloseTabs: (groupId: string, keys: readonly string[]) => void | Promise<void>;
  onSourceChange: (path: string, content: string) => void;
  onSourceCompositionChange?: (path: string, composing: boolean) => void;
  onSourceSave: (path: string) => void;
  completionSnapshot?: (path: string, includeBuffers?: boolean) => import("./bridge").ProjectCompletionSnapshot | null;
  completionContextKey?: (path: string) => string;
  getLspVersion?: (path: string) => number | undefined;
  onLanguageReview?: (changes: ReviewedChange[], title: string) => void;
  onCursor: (line: number, column: number, path: string, groupId: string) => void;
  onSelection?: (text: string) => void;
  onForward: (path: string, line: number, column: number) => void;
  onDefinition: (path: string, line: number, column: number, range?: LspRange) => void;
  beginInverse?: () => () => boolean;
  onInverse: (path: string, line: number, column: number, groupId: string, isCurrent: () => boolean) => void;
  onTargetSelect: (target: BuildTarget) => void;
  onBuild: (target: BuildTarget) => void;
  onCancelBuild: (target: BuildTarget) => void;
  onError: (text: string) => void;
};

export function WorkspaceGroups(props: Props) {
  const { groups, activeGroup, groupSizes, onLayout } = props;
  const [context, setContext] = useState<{ workspaceId: string; groupId: string; key: string; anchor: MenuAnchor } | null>(null);
  const [toolbarMenu, setToolbarMenu] = useState<{ workspaceId: string; groupId: string; anchor: MenuAnchor } | null>(null);
  const [pdfOutlineLayouts, setPdfOutlineLayouts] = useState<ReadonlyMap<string, PdfOutlineLayout>>(() => new Map());
  useEffect(() => {
    setPdfOutlineLayouts((previous) => {
      if (!previous.size) return previous;
      const retained = new Map<string, PdfOutlineLayout>();
      for (const group of groups) {
        for (const tab of group.tabs) {
          const id = outlineTabId(props.workspaceId, group.id, tab);
          const layout = previous.get(id);
          if (layout) retained.set(id, layout);
        }
      }
      return retained.size === previous.size ? previous : retained;
    });
  }, [groups, props.workspaceId]);
  function updatePdfOutline(id: string, patch: PdfOutlineLayout) {
    setPdfOutlineLayouts((previous) => {
      const current = previous.get(id);
      const layout = { ...current, ...patch };
      if (current?.open === layout.open && current?.divider === layout.divider) return previous;
      return new Map(previous).set(id, layout);
    });
  }
  const menuGroup = context?.workspaceId === props.workspaceId
    ? groups.find((group) => group.id === context.groupId)
    : undefined;
  const menuTab = menuGroup?.tabs.find((tab) => tabKey(tab) === context?.key);
  const update = (
    next: EditorGroup[],
    selected = activeGroup,
    sizes = groupSizes,
  ) => onLayout(next, selected, sizes);

  function select(groupId: string, key: string) {
    const group = groups.find((item) => item.id === groupId);
    const tab = group?.tabs.find((item) => tabKey(item) === key);
    if (!tab) return;
    update(
      groups.map((item) =>
        item.id === groupId ? { ...item, active: key } : item,
      ),
      groupId,
    );
    if (tab.kind === "source" && tab.path) props.onSourceSelect(tab.path);
    if (tab.kind === "pdf" || tab.kind === "html")
      props.onTargetSelect(tab.kind);
  }

  function move(fromId: string, toId: string, key: string, position?: TabPosition) {
    const next = moveTab(groups, fromId, toId, key, position);
    if (next === groups) return;
    update(next, toId);
    if (fromId !== toId) {
      const tab = next.find((group) => group.id === toId)?.tabs.find((item) => tabKey(item) === key);
      if (tab?.kind === "source" && tab.path) props.onSourceSelect(tab.path);
      else if (tab?.kind === "pdf" || tab?.kind === "html") props.onTargetSelect(tab.kind);
    }
  }

  function dropTab(event: DragEvent<HTMLDivElement>, toId: string, target: TabDropTarget<string> | null = null) {
    if (!event.dataTransfer.types.includes(tabDragType)) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const source = JSON.parse(event.dataTransfer.getData(tabDragType));
      if (source?.workspaceId === props.workspaceId && typeof source.groupId === "string" && typeof source.key === "string")
        move(source.groupId, toId, source.key, target ? { key: target.id, side: target.side } : undefined);
    } catch {
      // Ignore drag data from an inactive or incompatible tab strip.
    }
  }

  function split(groupId: string) {
    if (groups.length >= 4) return;
    const index = groups.findIndex((group) => group.id === groupId);
    const source = groups[index];
    const tab = source.tabs.find((item) => tabKey(item) === source.active);
    const id = `group-${crypto.randomUUID()}`;
    const next = {
      id,
      tabs: tab ? [tab] : [],
      active: tab ? tabKey(tab) : null,
    };
    const sizes = [...groupSizes];
    const original = sizes[index] ?? 100 / groups.length;
    if (original < 20) {
      sizes.splice(index + 1, 0, 0);
      sizes.fill(100 / sizes.length);
    } else {
      sizes[index] = original / 2;
      sizes.splice(index + 1, 0, original / 2);
    }
    update(
      [...groups.slice(0, index + 1), next, ...groups.slice(index + 1)],
      id,
      sizes,
    );
  }

  function closeGroup(groupId: string) {
    if (groups.length <= 1) return;
    const index = groups.findIndex((group) => group.id === groupId);
    const destination = index > 0 ? index - 1 : 1;
    const from = groups[index];
    const to = groups[destination];
    const merged = {
      ...to,
      tabs: mergeEditorTabs(to.tabs, from.tabs),
    };
    const next = groups
      .map((group) => (group.id === to.id ? merged : group))
      .filter((group) => group.id !== groupId);
    const sizes = groupSizes.filter((_, position) => position !== index);
    sizes[destination > index ? destination - 1 : destination] +=
      groupSizes[index];
    update(next, to.id, sizes);
  }

  function resize(index: number, cumulative: number) {
    const preceding = groupSizes
      .slice(0, index)
      .reduce((sum, size) => sum + size, 0);
    const pair = groupSizes[index] + groupSizes[index + 1];
    const left = Math.max(10, Math.min(pair - 10, cumulative - preceding));
    const sizes = [...groupSizes];
    sizes[index] = left;
    sizes[index + 1] = pair - left;
    update(groups, activeGroup, sizes);
  }

  function focus(group: EditorGroup) {
    if (activeGroup === group.id) return;
    update(groups, group.id);
    const tab = group.tabs.find((item) => tabKey(item) === group.active);
    if (tab?.kind === "source" && tab.path) props.onSourceSelect(tab.path);
    if (tab?.kind === "pdf" || tab?.kind === "html")
      props.onTargetSelect(tab.kind);
  }

  return (
    <div className="workspace-groups">
      {context && menuGroup && menuTab && (
        <EditorTabMenu
          language={props.language}
          anchor={context.anchor}
          group={menuGroup}
          tab={menuTab}
          onDismiss={() => setContext(null)}
          onClose={(keys) => void props.onCloseTabs(menuGroup.id, keys)}
          onPin={(pinned) => update(setTabPinned(groups, menuGroup.id, context.key, pinned))}
          onMove={(position) => move(menuGroup.id, menuGroup.id, context.key, position)}
        />
      )}
      {groups
        .map((group, index) => {
          const active = group.tabs.find(
            (item) => tabKey(item) === group.active,
          );
          const target: BuildTarget | null =
            active?.kind === "pdf" || active?.kind === "html"
              ? active.kind
              : null;
          const asset =
            active?.kind === "asset" && active.path
              ? props.assetPreviews[active.path]
              : undefined;
          const outlineId = active && (target === "pdf" || asset?.mimeType === "application/pdf")
            ? outlineTabId(props.workspaceId, group.id, active)
            : null;
          const outlineLayout = outlineId ? pdfOutlineLayouts.get(outlineId) : undefined;
          const outlineProps = outlineId ? {
            outlineOpen: outlineLayout?.open ?? false,
            outlineDivider: outlineLayout?.divider,
            onOutlineOpenChange: (open: boolean) => updatePdfOutline(outlineId, { open }),
            onOutlineDividerChange: (divider: number) => updatePdfOutline(outlineId, { divider }),
          } : {};
          const build = target ? props.builds[target] : undefined;
          const toolbarActions: MenuAction[] = [];
          if (target) {
            toolbarActions.push({
              id: "build",
              icon: <Play size={15} />,
              label: t(props.language, target === "pdf" ? "buildPdf" : "buildHtml"),
              enabled: true,
              onSelect: () => props.onBuild(target),
            });
            if (build && ["queued", "running"].includes(build.state)) {
              toolbarActions.push({
                id: "cancelBuild",
                icon: <Square size={14} />,
                label: t(props.language, "stopBuild"),
                enabled: true,
                onSelect: () => props.onCancelBuild(target),
              });
            }
          }
          for (const preview of ["pdf", "html"] as const) {
            toolbarActions.push({
              id: preview,
              icon: previewIcon(preview),
              label: t(props.language, preview),
              enabled: true,
              onSelect: () => {
                update(addTab(groups, group.id, { kind: preview }), group.id);
                props.onTargetSelect(preview);
              },
            });
          }
          toolbarActions.push({
            id: "split",
            icon: <Split size={15} />,
            label: t(props.language, "splitOpen"),
            enabled: groups.length < 4,
            onSelect: () => split(group.id),
            separatorBefore: true,
          });
          if (groups.length > 1) {
            toolbarActions.push({
              id: "closeSplit",
              icon: <X size={15} />,
              label: t(props.language, "splitClose"),
              enabled: true,
              onSelect: () => closeGroup(group.id),
            });
          }
          const compactMenu = toolbarMenu?.workspaceId === props.workspaceId && toolbarMenu.groupId === group.id
            ? toolbarMenu.anchor : undefined;
          const toolbarLabel = t(props.language, "tabGroupActions");
          return (
            <div
              className={`workspace-group ${activeGroup === group.id ? "focused-group" : ""}`}
              key={group.id}
              style={{ flexGrow: groupSizes[index] ?? 1 }}
              onMouseDown={(event) => { if (event.button === 0) focus(group); }}
              onFocusCapture={() => focus(group)}
            >
              <div
                className="pane-toolbar"
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes(tabDragType)) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                  }
                }}
                onDrop={(event) => dropTab(event, group.id)}
              >
                <Tabs
                  label={t(props.language, "editorGroupLabel").replace(
                    "{number}",
                    String(index + 1),
                  )}
                  items={group.tabs.map((tab) => ({
                    id: tabKey(tab),
                    label:
                      tab.kind === "source" || tab.kind === "asset"
                        ? basename(tab.path ?? "")
                        : t(props.language, tab.kind),
                    accessibleLabel: tab.path ?? undefined,
                    pinned: tab.pinned,
                    icon: tab.kind === "pdf" || tab.kind === "html" ? previewIcon(tab.kind) : undefined,
                    dirty:
                      tab.kind === "source"
                        ? props.documents[tab.path ?? ""]?.dirty
                        : false,
                  }))}
                  selected={group.active ?? ""}
                  scrollable
                  onSelect={(key) => select(group.id, key)}
                  onClose={(key) => void props.onCloseTabs(group.id, [key])}
                  onContext={(key, anchor) => setContext({ workspaceId: props.workspaceId, groupId: group.id, key, anchor })}
                  onDragStart={(key, event) => {
                    setContext(null);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(tabDragType, JSON.stringify({ workspaceId: props.workspaceId, groupId: group.id, key }));
                  }}
                  drop={{ type: tabDragType, onDrop: (event, target) => dropTab(event, group.id, target) }}
                />
                <div className="pane-toolbar-actions">
                  {toolbarActions.map((action) => (
                    <IconButton
                      key={action.id}
                      icon={action.icon}
                      label={action.label}
                      disabled={!action.enabled}
                      onClick={() => void action.onSelect()}
                    />
                  ))}
                </div>
                <IconButton
                  className="icon-button pane-compact-actions"
                  icon={<Ellipsis size={17} />}
                  label={toolbarLabel}
                  aria-haspopup="menu"
                  aria-expanded={!!compactMenu}
                  onClick={(event) => {
                    const target = event.currentTarget;
                    const rect = target.getBoundingClientRect();
                    setToolbarMenu(compactMenu ? null : {
                      workspaceId: props.workspaceId,
                      groupId: group.id,
                      anchor: { x: rect.left, y: rect.bottom, target },
                    });
                  }}
                />
                {compactMenu && (
                  <Menu context={compactMenu} label={toolbarLabel} actions={toolbarActions}
                    onDismiss={() => setToolbarMenu(null)} />
                )}
              </div>
              {active?.kind === "source" &&
              active.path &&
              props.documents[active.path] ? (
                <Editor
                  workspaceId={props.workspaceId}
                  path={active.path}
                  value={props.documents[active.path].content}
                  documentHistory={props.documents[active.path].documentHistory}
                  formattedSaveVersion={props.documents[active.path].formattedSaveVersion}
                  onChange={(text) => props.onSourceChange(active.path!, text)}
                  onCompositionChange={(composing) => props.onSourceCompositionChange?.(active.path!, composing)}
                  onSave={() => props.onSourceSave(active.path!)}
                  completionSnapshot={props.completionSnapshot}
                  completionContextKey={props.completionContextKey?.(active.path)}
                  language={props.language}
                  lineWrapping={props.editorLineWrapping}
                  figureDrop={props.figureDrop}
                  onCursor={(line, column) => props.onCursor(line, column, active.path!, group.id)}
                  onSelection={props.onSelection}
                  diagnostics={props.diagnostics}
                  getLspVersion={() => props.getLspVersion?.(active.path!)}
                  documentDirty={props.documents[active.path].dirty}
                  onReview={props.onLanguageReview}
                  onForward={(line, column) =>
                    props.onForward(active.path!, line, column)
                  }
                  onDefinition={props.onDefinition}
                  onError={props.onError}
                  keybindings={props.keybindings ?? {}}
                  navigation={!props.navigation?.groupId || props.navigation.groupId === group.id ? props.navigation : null}
                  insertion={activeGroup === group.id ? props.insertion : null}
                  searchRequest={props.editorSearchRequest?.groupId === group.id &&
                    props.editorSearchRequest.workspaceId === props.workspaceId ? props.editorSearchRequest : null}
                  onSearchRequestHandled={props.onSearchRequestHandled}
                />
              ) : active?.kind === "asset" && active.path ? (
                <div className="asset-view">
                  {props.assetErrors[active.path] ? (
                    <div className="empty-preview">
                      <Notice kind="error">
                        {props.assetErrors[active.path]}
                      </Notice>
                      <Button onClick={() => props.onRetryAsset(active.path!)}>
                        {t(props.language, "retry")}
                      </Button>
                    </div>
                  ) : !asset ? (
                    <div className="empty-preview">
                      {t(props.language, "loading")}
                    </div>
                  ) : asset.mimeType === "application/pdf" ? (
                    <Suspense
                      fallback={
                        <div className="empty-preview">
                          {t(props.language, "loading")}
                        </div>
                      }
                    >
                      <Preview
                        key={active.path}
                        target="pdf"
                        artifact={asset.artifact}
                        workspaceId={props.workspaceId}
                        language={props.language}
                        projectAsset
                        {...outlineProps}
                        onError={props.onError}
                        onInverse={() => {}}
                      />
                    </Suspense>
                  ) : (
                    <div className="image-scroll">
                      <img
                        src={`data:${asset.mimeType};base64,${asset.artifact.dataBase64}`}
                        alt={active.path}
                      />
                    </div>
                  )}
                </div>
              ) : target ? (
                <Suspense
                  fallback={
                    <div className="empty-preview">
                      {t(props.language, "loading")}
                    </div>
                  }
                >
                  <Preview
                    target={target}
                    artifact={props.artifacts[target]}
                    autoPreview={props.autoPreview?.[target]}
                    build={build}
                    workspaceId={props.workspaceId}
                    language={props.language}
                    jump={props.jump}
                    {...outlineProps}
                    onError={props.onError}
                    beginInverse={props.beginInverse}
                    onInverse={(path, line, column, isCurrent) => props.onInverse(path, line, column, group.id, isCurrent)}
                  />
                </Suspense>
              ) : (
                <div className="empty-editor">
                  {t(props.language, "selectFile")}
                </div>
              )}
            </div>
          );
        })
        .flatMap((element, index) =>
          index < groups.length - 1
            ? [
                element,
                <Splitter
                  key={`${groups[index].id}-splitter`}
                  orientation="vertical"
                  label={t(props.language, "resizeEditorGroups")}
                  value={groupSizes
                    .slice(0, index + 1)
                    .reduce((sum, size) => sum + size, 0)}
                  min={
                    groupSizes
                      .slice(0, index)
                      .reduce((sum, size) => sum + size, 0) + 10
                  }
                  max={
                    groupSizes
                      .slice(0, index + 2)
                      .reduce((sum, size) => sum + size, 0) - 10
                  }
                  onChange={(value) => resize(index, value)}
                />,
              ]
            : [element],
        )}
    </div>
  );
}
