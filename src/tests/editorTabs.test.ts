import { describe, expect, it } from "vitest";
import type { EditorGroup, GroupTab } from "../bridge";
import {
  addTab, mergeEditorTabs, moveTab, pruneUnavailableSources, removeGroupTabs, setTabPinned,
  tabKey, tabKeysToClose,
} from "../editorTabs";

function source(path: string, pinned = false): GroupTab {
  return pinned ? { kind: "source", path, pinned } : { kind: "source", path };
}

const intro = source("intro.tex");
const results = source("results.tex");
const methods = source("methods.tex");
const pdf = { kind: "pdf", pinned: true } as const;

function group(id: string, tabs: GroupTab[], active?: GroupTab): EditorGroup {
  return { id, tabs, active: active ? tabKey(active) : null };
}

describe("editor tab operations", () => {
  it("reorders tabs on both sides of a destination without changing the same group's active tab", () => {
    const initial = [group("source", [intro, results, methods], methods)];
    const left = moveTab(initial, "source", "source", tabKey(methods), { key: tabKey(intro), side: "before" });
    expect(left[0].tabs).toEqual([methods, intro, results]);
    expect(left[0].active).toBe(tabKey(methods));
    const right = moveTab(left, "source", "source", tabKey(intro), { key: tabKey(results), side: "after" });
    expect(right[0].tabs).toEqual([methods, results, intro]);
    expect(right[0].active).toBe(tabKey(methods));
    expect(initial[0].tabs).toEqual([intro, results, methods]);
    expect(moveTab(right, "source", "source", tabKey(intro), { key: tabKey(intro), side: "after" })).toBe(right);
    expect(moveTab(right, "source", "missing", tabKey(intro))).toBe(right);
    expect(moveTab(right, "source", "source", tabKey(intro), { key: "missing", side: "before" })).toBe(right);
  });

  it("keeps pinned tabs at the start and places an unpinned tab beside the remaining pins", () => {
    const initial = [group("source", [pdf, intro, results, methods], intro)];
    const pinned = setTabPinned(initial, "source", tabKey(results), true);
    expect(pinned[0].tabs).toEqual([pdf, { ...results, pinned: true }, intro, methods]);
    expect(pinned[0].active).toBe(tabKey(intro));
    const open = addTab(pinned, "source", results);
    expect(open[0].tabs).toBe(pinned[0].tabs);
    expect(open[0].active).toBe(tabKey(results));
    const unpinned = setTabPinned(open, "source", tabKey(results), false);
    expect(unpinned[0].tabs).toStrictEqual([pdf, results, intro, methods]);
    expect(unpinned[0].active).toBe(tabKey(results));
  });

  it("moves across groups while respecting the pin boundary and selecting a neighboring source tab", () => {
    const pinnedResults = { ...results, pinned: true };
    const initial = [
      group("source", [pinnedResults, intro, methods], pinnedResults),
      group("preview", [pdf, results], results),
    ];
    const moved = moveTab(initial, "source", "preview", tabKey(results), { key: tabKey(results), side: "after" });
    expect(moved[0]).toEqual(group("source", [intro, methods], intro));
    expect(moved[1]).toEqual(group("preview", [pdf, pinnedResults], results));
    const second = moveTab(moved, "source", "preview", tabKey(intro), { key: "pdf", side: "before" });
    expect(second[0]).toEqual(group("source", [methods], methods));
    expect(second[1]).toEqual(group("preview", [pdf, pinnedResults, intro], intro));
  });

  it("merges groups without losing pinned state or reordering tabs within each section", () => {
    const pinnedIntro = { ...intro, pinned: true };
    const pinnedMethods = { ...methods, pinned: true };
    const html = { kind: "html" } as const;
    expect(mergeEditorTabs([pdf, intro, results], [pinnedMethods, pinnedIntro, html]))
      .toEqual([pdf, pinnedIntro, pinnedMethods, results, html]);
  });

  it("keeps pins during batch closes and allows explicitly closing a pinned tab", () => {
    const current = group("source", [pdf, intro, results, methods], results);
    expect(tabKeysToClose(current, "all")).toEqual([intro, results, methods].map(tabKey));
    expect(tabKeysToClose(current, "others", tabKey(results))).toEqual([intro, methods].map(tabKey));
    expect(tabKeysToClose(current, "left", tabKey(results))).toEqual([tabKey(intro)]);
    expect(tabKeysToClose(current, "right", tabKey(results))).toEqual([tabKey(methods)]);
    expect(tabKeysToClose(current, "right", "missing")).toEqual([]);
    expect(tabKeysToClose(current, "tab", "pdf")).toEqual(["pdf"]);
    expect(removeGroupTabs(current, new Set(tabKeysToClose(current, "all"))))
      .toEqual(group("source", [pdf], pdf));
    expect(removeGroupTabs(current, new Set([tabKey(results)])).active).toBe(tabKey(methods));
  });

  it("restores a stable pinned section and drops missing documents without losing available views", () => {
    const initial = [group("source", [intro, results, pdf, { ...methods, pinned: true }], results)];
    const restored = pruneUnavailableSources(initial, new Set(["intro.tex", "methods.tex"]));
    expect(restored[0]).toEqual(group("source", [pdf, { ...methods, pinned: true }, intro], pdf));
  });
});
