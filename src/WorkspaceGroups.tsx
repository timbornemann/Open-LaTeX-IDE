import { lazy, Suspense } from "react";
import { Play, Split, Square, X } from "lucide-react";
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
import type { Language } from "./i18n";
import { t } from "./i18n";
import { Editor } from "./Editor";
import { Button, IconButton, Notice, Splitter, Tabs } from "./ui";
import type { PdfJump } from "./outlineNavigation";

const Preview = lazy(() =>
  import("./Preview").then((module) => ({ default: module.Preview })),
);
export const tabKey = (tab: GroupTab): string =>
  tab.kind === "source" || tab.kind === "asset"
    ? `${tab.kind}:${tab.path ?? ""}`
    : tab.kind;
const basename = (path: string) => path.split("/").pop() ?? path;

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

export function addTab(
  groups: EditorGroup[],
  groupId: string,
  tab: GroupTab,
): EditorGroup[] {
  const key = tabKey(tab);
  return groups.map((group) =>
    group.id === groupId
      ? {
          ...group,
          tabs: group.tabs.some((item) => tabKey(item) === key)
            ? group.tabs
            : [...group.tabs, tab],
          active: key,
        }
      : group,
  );
}

export function pruneUnavailableSources(
  groups: EditorGroup[],
  openedPaths: ReadonlySet<string>,
): EditorGroup[] {
  return groups.map((group) => {
    const tabs = group.tabs.filter(
      (tab) => tab.kind !== "source" || !!tab.path && openedPaths.has(tab.path),
    );
    return {
      ...group,
      tabs,
      active: tabs.some((tab) => tabKey(tab) === group.active)
        ? group.active
        : tabs.length
          ? tabKey(tabs[0])
          : null,
    };
  });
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

export function moveTab(
  groups: EditorGroup[],
  fromId: string,
  toId: string,
  key: string,
): EditorGroup[] {
  if (fromId === toId) return groups;
  const tab = groups
    .find((group) => group.id === fromId)
    ?.tabs.find((item) => tabKey(item) === key);
  if (!tab) return groups;
  return groups.map((group) => {
    if (group.id === fromId) {
      const tabs = group.tabs.filter((item) => tabKey(item) !== key);
      return {
        ...group,
        tabs,
        active:
          group.active === key
            ? tabs.length
              ? tabKey(tabs[0])
              : null
            : group.active,
      };
    }
    if (group.id === toId)
      return {
        ...group,
        tabs: group.tabs.some((item) => tabKey(item) === key)
          ? group.tabs
          : [...group.tabs, tab],
        active: key,
      };
    return group;
  });
}

type Props = {
  workspaceId: string;
  language: Language;
  keybindings?: Record<string, string>;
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
  assetPreviews: Record<string, { mimeType: string; artifact: Artifact }>;
  assetErrors: Record<string, string>;
  onRetryAsset: (path: string) => void;
  jump: PdfJump | null;
  navigation: { path: string; line: number; column: number; id: number; groupId?: string } | null;
  insertion?: { path: string; text: string; id: number } | null;
  onSourceSelect: (path: string) => void;
  onSourceClose: (path: string) => Promise<boolean>;
  onSourceChange: (path: string, content: string) => void;
  onSourceSave: (path: string) => void;
  completionSnapshot?: (path: string, includeBuffers?: boolean) => import("./bridge").ProjectCompletionSnapshot | null;
  completionContextKey?: (path: string) => string;
  getLspVersion?: (path: string) => number | undefined;
  onLanguageReview?: (changes: ReviewedChange[], title: string) => void;
  onCursor: (line: number, column: number, path: string, groupId: string) => void;
  onSelection?: (text: string) => void;
  onForward: (path: string, line: number, column: number) => void;
  onDefinition: (path: string, line: number, column: number) => void;
  onInverse: (path: string, line: number, column: number) => void;
  onTargetSelect: (target: BuildTarget) => void;
  onBuild: (target: BuildTarget) => void;
  onCancelBuild: (target: BuildTarget) => void;
  onError: (text: string) => void;
};

export function WorkspaceGroups(props: Props) {
  const { groups, activeGroup, groupSizes, onLayout } = props;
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

  async function closeTab(groupId: string, key: string) {
    const tab = groups
      .find((group) => group.id === groupId)
      ?.tabs.find((item) => tabKey(item) === key);
    if (!tab) return;
    if (
      tab.kind === "source" &&
      tab.path &&
      !groups.some(
        (group) =>
          group.id !== groupId &&
          group.tabs.some((item) => tabKey(item) === key),
      )
    ) {
      if (!(await props.onSourceClose(tab.path))) return;
    }
    update(
      groups.map((group) => {
        if (group.id !== groupId) return group;
        const tabs = group.tabs.filter((item) => tabKey(item) !== key);
        return {
          ...group,
          tabs,
          active:
            group.active === key
              ? tabs.length
                ? tabKey(tabs[0])
                : null
              : group.active,
        };
      }),
    );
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
      tabs: [
        ...to.tabs,
        ...from.tabs.filter(
          (tab) =>
            !to.tabs.some((existing) => tabKey(existing) === tabKey(tab)),
        ),
      ],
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
          const build = target ? props.builds[target] : undefined;
          return (
            <div
              className={`workspace-group ${activeGroup === group.id ? "focused-group" : ""}`}
              key={group.id}
              style={{ flexGrow: groupSizes[index] ?? 1 }}
              onMouseDown={() => focus(group)}
              onFocusCapture={() => focus(group)}
            >
              <div
                className="pane-toolbar"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  try {
                    const item = JSON.parse(
                      event.dataTransfer.getData(
                        "application/x-open-latex-tab",
                      ),
                    ) as { groupId: string; key: string };
                    update(
                      moveTab(groups, item.groupId, group.id, item.key),
                      group.id,
                    );
                  } catch {
                    /* Ignore unrelated drag data. */
                  }
                }}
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
                    dirty:
                      tab.kind === "source"
                        ? props.documents[tab.path ?? ""]?.dirty
                        : false,
                  }))}
                  selected={group.active ?? ""}
                  onSelect={(key) => select(group.id, key)}
                  onClose={(key) => void closeTab(group.id, key)}
                  onDragStart={(key, event) =>
                    event.dataTransfer.setData(
                      "application/x-open-latex-tab",
                      JSON.stringify({ groupId: group.id, key }),
                    )
                  }
                />
                <div className="spacer" />
                {target && (
                  <>
                    <IconButton
                      icon={<Play size={15} />}
                      label={
                        target === "pdf"
                          ? t(props.language, "buildPdf")
                          : t(props.language, "buildHtml")
                      }
                      onClick={() => props.onBuild(target)}
                    />
                    {build && ["queued", "running"].includes(build.state) && (
                      <IconButton
                        icon={<Square size={14} />}
                        label={t(props.language, "stopBuild")}
                        onClick={() => props.onCancelBuild(target)}
                      />
                    )}
                  </>
                )}
                <IconButton
                  icon="P"
                  label={t(props.language, "pdf")}
                  onClick={() => {
                    update(addTab(groups, group.id, { kind: "pdf" }), group.id);
                    props.onTargetSelect("pdf");
                  }}
                />
                <IconButton
                  icon="H"
                  label={t(props.language, "html")}
                  onClick={() => {
                    update(
                      addTab(groups, group.id, { kind: "html" }),
                      group.id,
                    );
                    props.onTargetSelect("html");
                  }}
                />
                <IconButton
                  icon={<Split size={15} />}
                  label={t(props.language, "splitOpen")}
                  disabled={groups.length >= 4}
                  onClick={() => split(group.id)}
                />
                {groups.length > 1 && (
                  <IconButton
                    icon={<X size={15} />}
                    label={t(props.language, "splitClose")}
                    onClick={() => closeGroup(group.id)}
                  />
                )}
              </div>
              {active?.kind === "source" &&
              active.path &&
              props.documents[active.path] ? (
                <Editor
                  workspaceId={props.workspaceId}
                  path={active.path}
                  value={props.documents[active.path].content}
                  onChange={(text) => props.onSourceChange(active.path!, text)}
                  onSave={() => props.onSourceSave(active.path!)}
                  completionSnapshot={props.completionSnapshot}
                  completionContextKey={props.completionContextKey?.(active.path)}
                  language={props.language}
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
                    workspaceId={props.workspaceId}
                    language={props.language}
                    jump={props.jump}
                    onError={props.onError}
                    onInverse={props.onInverse}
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
