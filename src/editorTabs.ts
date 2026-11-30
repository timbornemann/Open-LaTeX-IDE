import type { EditorGroup, GroupTab } from "./bridge";

export type TabDropTarget = { key: string; side: "before" | "after" };
export type TabCloseScope = "tab" | "all" | "others" | "right" | "left";

export function tabKey(tab: GroupTab): string {
  return tab.kind === "source" || tab.kind === "asset"
    ? `${tab.kind}:${tab.path ?? ""}`
    : tab.kind;
}

function pinnedCount(tabs: GroupTab[]): number {
  const firstUnpinned = tabs.findIndex((tab) => !tab.pinned);
  return firstUnpinned < 0 ? tabs.length : firstUnpinned;
}

function orderPinnedTabs(tabs: GroupTab[]): GroupTab[] {
  const boundary = pinnedCount(tabs);
  if (!tabs.slice(boundary).some((tab) => tab.pinned)) return tabs;
  return [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
}

function insertTab(tabs: GroupTab[], tab: GroupTab, target?: TabDropTarget): GroupTab[] {
  const boundary = pinnedCount(tabs);
  const targetIndex = target ? tabs.findIndex((item) => tabKey(item) === target.key) : -1;
  const requested = targetIndex < 0
    ? (tab.pinned ? boundary : tabs.length)
    : targetIndex + (target?.side === "after" ? 1 : 0);
  const index = tab.pinned ? Math.min(boundary, requested) : Math.max(boundary, requested);
  return [...tabs.slice(0, index), tab, ...tabs.slice(index)];
}

export function addTab(groups: EditorGroup[], groupId: string, tab: GroupTab): EditorGroup[] {
  const key = tabKey(tab);
  return groups.map((group) => {
    if (group.id !== groupId) return group;
    const tabs = orderPinnedTabs(group.tabs);
    return {
      ...group,
      tabs: tabs.some((item) => tabKey(item) === key) ? tabs : insertTab(tabs, tab),
      active: key,
    };
  });
}

export function setTabPinned(
  groups: EditorGroup[], groupId: string, key: string, pinned: boolean,
): EditorGroup[] {
  return groups.map((group) => {
    if (group.id !== groupId) return group;
    const tab = group.tabs.find((item) => tabKey(item) === key);
    if (!tab || Boolean(tab.pinned) === pinned) return group;
    const remaining = orderPinnedTabs(group.tabs.filter((item) => tabKey(item) !== key));
    const index = pinnedCount(remaining);
    const updated = { ...tab };
    if (pinned) updated.pinned = true;
    else delete updated.pinned;
    return { ...group, tabs: [...remaining.slice(0, index), updated, ...remaining.slice(index)] };
  });
}

export function mergeEditorTabs(existing: GroupTab[], incoming: GroupTab[]): GroupTab[] {
  const tabs = new Map(existing.map((tab) => [tabKey(tab), tab]));
  for (const tab of incoming) {
    const key = tabKey(tab);
    const present = tabs.get(key);
    if (!present) tabs.set(key, tab);
    else if (tab.pinned && !present.pinned) tabs.set(key, { ...present, pinned: true });
  }
  return orderPinnedTabs([...tabs.values()]);
}

export function tabKeysToClose(group: EditorGroup, scope: TabCloseScope, key?: string): string[] {
  const index = group.tabs.findIndex((tab) => tabKey(tab) === key);
  if (scope === "tab") return index < 0 ? [] : [tabKey(group.tabs[index])];
  if (scope !== "all" && index < 0) return [];
  const candidates = scope === "all"
    ? group.tabs
    : scope === "right"
      ? group.tabs.slice(index + 1)
      : scope === "left"
        ? group.tabs.slice(0, index)
        : group.tabs.filter((tab) => tabKey(tab) !== key);
  return candidates.filter((tab) => !tab.pinned).map(tabKey);
}

export function removeGroupTabs(group: EditorGroup, keys: ReadonlySet<string>): EditorGroup {
  const kept = (tab: GroupTab) => !keys.has(tabKey(tab));
  const tabs = group.tabs.filter(kept);
  const activeIndex = group.tabs.findIndex((tab) => tabKey(tab) === group.active);
  const active = activeIndex < 0
    ? tabs[0]
    : group.tabs.slice(activeIndex).find(kept) ?? tabs.at(-1);
  const nextActive = active ? tabKey(active) : null;
  return tabs.length === group.tabs.length && group.active === nextActive
    ? group
    : { ...group, tabs, active: nextActive };
}

export function pruneUnavailableSources(
  groups: EditorGroup[], openedPaths: ReadonlySet<string>,
): EditorGroup[] {
  return groups.map((group) => {
    const missing = new Set(group.tabs
      .filter((tab) => tab.kind === "source" && (!tab.path || !openedPaths.has(tab.path)))
      .map(tabKey));
    const pruned = removeGroupTabs(group, missing);
    const tabs = orderPinnedTabs(pruned.tabs);
    return tabs === pruned.tabs ? pruned : { ...pruned, tabs };
  });
}

export function moveTab(
  groups: EditorGroup[], fromId: string, toId: string, key: string, target?: TabDropTarget,
): EditorGroup[] {
  const from = groups.find((group) => group.id === fromId);
  const to = groups.find((group) => group.id === toId);
  const tab = from?.tabs.find((item) => tabKey(item) === key);
  if (!from || !to || !tab) return groups;
  if (target && !to.tabs.some((item) => tabKey(item) === target.key)) return groups;
  if (from === to && target?.key === key) return groups;

  const isDuplicate = from !== to && to.tabs.some((item) => tabKey(item) === key);
  const destination = mergeEditorTabs(to.tabs, [tab]);
  const moved = destination.find((item) => tabKey(item) === key)!;
  const tabs = isDuplicate && (!target || target.key === key)
    ? destination
    : insertTab(destination.filter((item) => tabKey(item) !== key), moved, target);
  if (from === to && tabs.length === from.tabs.length &&
      tabs.every((item, index) => item === from.tabs[index])) return groups;
  if (from === to) return groups.map((group) => group === from ? { ...group, tabs } : group);
  const remaining = removeGroupTabs(from, new Set([key]));
  return groups.map((group) =>
    group === from ? remaining : group === to ? { ...group, tabs, active: key } : group,
  );
}
