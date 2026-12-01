import { useState } from "react";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EditorGroup, GroupTab } from "../bridge";

vi.mock("../Editor", () => ({
  Editor: ({ path }: { path: string }) => <button>{`Editor ${path}`}</button>,
}));
vi.mock("../Preview", () => ({
  Preview: ({ target, outlineOpen, outlineDivider, onOutlineOpenChange, onOutlineDividerChange }: {
    target: string;
    outlineOpen?: boolean;
    outlineDivider?: number;
    onOutlineOpenChange?: (open: boolean) => void;
    onOutlineDividerChange?: (divider: number) => void;
  }) => (
    <div>Preview content{target === "pdf" && <>
      <button aria-pressed={outlineOpen} onClick={() => onOutlineOpenChange?.(!outlineOpen)}>Toggle outline</button>
      <button onClick={() => onOutlineDividerChange?.(61)}>Resize outline: {outlineDivider ?? "default"}</button>
    </>}</div>
  ),
}));
import { WorkspaceGroups, moveTab, tabKey } from "../WorkspaceGroups";

const source = { kind: "source" as const, path: "main.tex" };

describe("editor group interactions", () => {
  it("keeps each PDF tab's outline visibility and width when switching tabs", async () => {
    const pdf = { kind: "pdf" } as const;
    const html = { kind: "html" } as const;
    const groupView = (active: "pdf" | "html") => <WorkspaceGroups
      workspaceId="one"
      language="en"
      groups={[{ id: "left", tabs: [pdf, html], active }, { id: "right", tabs: [pdf], active: "pdf" }]}
      activeGroup="left"
      groupSizes={[50, 50]}
      onLayout={() => {}}
      documents={{}}
      diagnostics={[]}
      artifacts={{}}
      builds={{}}
      assetPreviews={{}}
      assetErrors={{}}
      onRetryAsset={() => {}}
      jump={null}
      navigation={null}
      onSourceSelect={() => {}}
      onCloseTabs={() => {}}
      onSourceChange={() => {}}
      onSourceSave={() => {}}
      onCursor={() => {}}
      onForward={() => {}}
      onDefinition={() => {}}
      onInverse={() => {}}
      onTargetSelect={() => {}}
      onBuild={() => {}}
      onCancelBuild={() => {}}
      onError={() => {}}
    />;
    const view = render(groupView("pdf"));
    const pane = (index: number) => within(view.container.querySelectorAll<HTMLElement>(".workspace-group")[index]);
    const toggle = { name: "Toggle outline" };
    fireEvent.click(await pane(0).findByRole("button", toggle));
    fireEvent.click(pane(0).getByRole("button", { name: "Resize outline: default" }));
    expect(pane(0).getByRole("button", toggle)).toHaveAttribute("aria-pressed", "true");
    expect(pane(1).getByRole("button", toggle)).toHaveAttribute("aria-pressed", "false");
    expect(pane(1).getByRole("button", { name: "Resize outline: default" })).toBeInTheDocument();
    view.rerender(groupView("html"));
    expect(pane(0).queryByRole("button", toggle)).toBeNull();
    view.rerender(groupView("pdf"));
    expect(await pane(0).findByRole("button", toggle)).toHaveAttribute("aria-pressed", "true");
    expect(pane(0).getByRole("button", { name: "Resize outline: 61" })).toBeInTheDocument();
    expect(pane(1).getByRole("button", toggle)).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps two asset tabs independent and moves only the selected asset", () => {
    const first = { kind: "asset" as const, path: "figures/one.png" };
    const second = { kind: "asset" as const, path: "figures/two.png" };
    const groups: EditorGroup[] = [
      { id: "left", tabs: [first], active: tabKey(first) },
      { id: "right", tabs: [second], active: tabKey(second) },
    ];
    expect(tabKey(first)).not.toBe(tabKey(second));
    const moved = moveTab(groups, "left", "right", tabKey(first));
    expect(moved[0].tabs).toEqual([]);
    expect(moved[1].tabs).toEqual([second, first]);
    expect(moved[1].active).toBe(tabKey(first));
    expect(groups[0].tabs).toEqual([first]);
    const asset = (path: string) => ({
      mimeType: "image/png",
      artifact: {
        artifactId: path,
        target: "pdf" as const,
        mimeType: "image/png",
        dataBase64: "AA==",
        stale: false,
        buildId: "",
        workspaceRevision: 1,
      },
    });
    const view = render(
      <WorkspaceGroups
        workspaceId="one"
        language="en"
        groups={groups}
        activeGroup="left"
        groupSizes={[50, 50]}
        onLayout={() => {}}
        documents={{}}
        diagnostics={[]}
        artifacts={{}}
        builds={{}}
        assetPreviews={{
          "figures/one.png": asset("one"),
          "figures/two.png": asset("two"),
        }}
        assetErrors={{}}
        onRetryAsset={() => {}}
        jump={null}
        navigation={null}
        onSourceSelect={() => {}}
        onCloseTabs={() => {}}
        onSourceChange={() => {}}
        onSourceSave={() => {}}
        onCursor={() => {}}
        onForward={() => {}}
        onDefinition={() => {}}
        onInverse={() => {}}
        onTargetSelect={() => {}}
        onBuild={() => {}}
        onCancelBuild={() => {}}
        onError={() => {}}
      />,
    );
    const panes = view.container.querySelectorAll(".workspace-group");
    expect(
      within(panes[0] as HTMLElement).getByRole("img", {
        name: "figures/one.png",
      }),
    ).toBeInTheDocument();
    expect(
      within(panes[1] as HTMLElement).getByRole("img", {
        name: "figures/two.png",
      }),
    ).toBeInTheDocument();
  });
  it("focuses an existing source group, closes a duplicate tab locally, and restores a single group", async () => {
    const onSourceSelect = vi.fn();
    const onCloseTabs = vi.fn<(groupId: string, keys: readonly string[]) => void>();
    function Harness() {
      const [groups, setGroups] = useState<EditorGroup[]>([
        { id: "source", tabs: [source], active: tabKey(source) },
        { id: "preview", tabs: [source, { kind: "pdf" }], active: "pdf" },
      ]);
      const [activeGroup, setActiveGroup] = useState("preview");
      const [sizes, setSizes] = useState([55, 45]);
      return (
        <>
          <div data-testid="session">
            {JSON.stringify({ groups, activeGroup, sizes })}
          </div>
          <WorkspaceGroups
            workspaceId="one"
            language="en"
            groups={groups}
            activeGroup={activeGroup}
            groupSizes={sizes}
            onLayout={(next, selected, nextSizes) => {
              setGroups(next);
              setActiveGroup(selected);
              setSizes(nextSizes);
            }}
            documents={{
              "main.tex": {
                path: "main.tex",
                content: "text",
                revision: "r1",
                workspaceRevision: 1,
                dirty: false,
                editVersion: 0,
              },
            }}
            diagnostics={[]}
            artifacts={{}}
            builds={{}}
            assetPreviews={{}}
            assetErrors={{}}
            onRetryAsset={() => {}}
            jump={null}
            navigation={null}
            onSourceSelect={onSourceSelect}
            onCloseTabs={(groupId, keys) => {
              onCloseTabs(groupId, keys);
              setGroups((current) => current.map((group) => {
                if (group.id !== groupId) return group;
                const tabs = group.tabs.filter((tab) => !keys.includes(tabKey(tab)));
                return { ...group, tabs, active: group.active && keys.includes(group.active) ? tabKey(tabs[0]) : group.active };
              }));
            }}
            onSourceChange={() => {}}
            onSourceSave={() => {}}
            onCursor={() => {}}
            onForward={() => {}}
            onDefinition={() => {}}
            onInverse={() => {}}
            onTargetSelect={() => {}}
            onBuild={() => {}}
            onCancelBuild={() => {}}
            onError={() => {}}
          />
        </>
      );
    }
    const { container, getByTestId } = render(<Harness />);
    const groupElements = container.querySelectorAll(".workspace-group");
    fireEvent.mouseDown(
      within(groupElements[0] as HTMLElement).getByText("Editor main.tex"),
    );
    expect(onSourceSelect).toHaveBeenCalledWith("main.tex");
    expect(JSON.parse(getByTestId("session").textContent!).activeGroup).toBe(
      "source",
    );

    fireEvent.click(
      within(groupElements[1] as HTMLElement).getByRole("button", {
        name: "Close main.tex",
      }),
    );
    expect(onCloseTabs).toHaveBeenCalledExactlyOnceWith("preview", ["source:main.tex"]);
    expect(
      JSON.parse(getByTestId("session").textContent!).groups[0].tabs,
    ).toEqual([source]);

    fireEvent.click(
      within(groupElements[1] as HTMLElement).getByRole("button", {
        name: "Close split",
      }),
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".workspace-group")).toHaveLength(1),
    );
    const session = JSON.parse(getByTestId("session").textContent!);
    expect(session.sizes).toEqual([100]);
    expect(
      session.groups[0].tabs.some((tab: GroupTab) => tab.kind === "pdf"),
    ).toBe(true);
  });
});
