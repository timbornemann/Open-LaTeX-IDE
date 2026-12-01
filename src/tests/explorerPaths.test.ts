import { describe, expect, it } from "vitest";
import type { TreeEntry } from "../bridge";
import { copiedEntryName, displayEntryPath, flattenExplorerTree } from "../explorerPaths";

const entry = (path: string, kind: TreeEntry["kind"] = "file"): TreeEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind,
});

describe("Explorer paths", () => {
  it("copies normal absolute paths for Windows drives, UNC shares, and the Linux root", () => {
    expect(displayEntryPath(String.raw`\\?\D:\Paper`, "sections/main.tex")).toBe(
      String.raw`D:\Paper\sections\main.tex`,
    );
    expect(displayEntryPath(String.raw`\\?\UNC\files\share`, "main.tex")).toBe(
      String.raw`\\files\share\main.tex`,
    );
    expect(displayEntryPath("/", "main.tex")).toBe("/main.tex");
    expect(displayEntryPath("/home/paper/", "main.tex")).toBe("/home/paper/main.tex");
  });

  it("keeps siblings ordered locally and includes only expanded branches", () => {
    const items = [
      entry("intro.tex"),
      entry("chapters/part10.tex"),
      entry("chapters/images", "directory"),
      entry("assets/figure.svg"),
      entry("chapters/part2.tex"),
      entry("chapters", "directory"),
      entry("assets", "directory"),
    ];
    expect(flattenExplorerTree(items, { chapters: true }, "de").map(({ path }) => path)).toEqual([
      "assets", "chapters", "chapters/images", "chapters/part2.tex", "chapters/part10.tex", "intro.tex",
    ]);
  });

  it("orders pinned files ahead of other files within each folder", () => {
    const items = [
      entry("a.tex"),
      entry("z.tex"),
      entry("chapters", "directory"),
      entry("chapters/figures", "directory"),
      entry("chapters/a.tex"),
      entry("chapters/part10.tex"),
      entry("chapters/part2.tex"),
      entry("chapters/figures/chart.png"),
      entry("other", "directory"),
      entry("other/z.tex"),
    ];
    const pins = new Set(["z.tex", "chapters/part10.tex", "chapters/part2.tex", "chapters/figures/chart.png", "other/z.tex"]);
    expect(flattenExplorerTree(items, { chapters: true }, "de", pins).map(({ path }) => path)).toEqual([
      "chapters", "chapters/figures", "chapters/part2.tex", "chapters/part10.tex", "chapters/a.tex",
      "other", "z.tex", "a.tex",
    ]);
  });

  it("numbers duplicate names before file extensions without splitting folder or dotfile names", () => {
    expect(copiedEntryName(entry("ch/intro.tex"), "Kopie", 2)).toBe("intro - Kopie (2).tex");
    expect(copiedEntryName(entry(".gitignore"), "Copy", 1)).toBe(".gitignore - Copy");
    expect(copiedEntryName(entry("example.org", "directory"), "Copy", 1)).toBe("example.org - Copy");
  });
});
