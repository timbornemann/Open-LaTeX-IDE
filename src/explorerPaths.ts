import type { TreeEntry } from "./bridge";

export function parentDirectory(path: string) {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator);
}

export function entryPath(directory: string, name: string) {
  return directory ? directory + "/" + name : name;
}

export function containsEntry(directory: string, path: string) {
  return path === directory || path.startsWith(directory + "/");
}

export function displayEntryPath(root: string, relative: string) {
  const windows = root.startsWith("\\\\") || /^[a-z]:/i.test(root);
  if (!windows) return relative ? root.replace(/\/+$/, "") + "/" + relative : root;
  // The backend may return a canonical Windows path with a verbatim prefix.
  const displayRoot = root.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return relative
    ? displayRoot.replace(/[\\/]+$/, "") + "\\" + relative.replaceAll("/", "\\")
    : displayRoot;
}

export function copiedEntryName(entry: TreeEntry, suffix: string, attempt: number) {
  const dot = entry.kind === "file" ? entry.name.lastIndexOf(".") : -1;
  const extension = dot > 0 ? entry.name.slice(dot) : "";
  const stem = dot > 0 ? entry.name.slice(0, dot) : entry.name;
  return stem + " - " + suffix + (attempt > 1 ? " (" + attempt + ")" : "") + extension;
}

export function flattenExplorerTree(
  entries: TreeEntry[],
  expanded: Record<string, boolean>,
  language: string,
  pinnedPaths?: ReadonlySet<string>,
) {
  const children = new Map<string, TreeEntry[]>();
  const order = new Intl.Collator(language, { numeric: true, sensitivity: "base" });
  for (const entry of entries) {
    const directory = parentDirectory(entry.path);
    const siblings = children.get(directory) ?? [];
    siblings.push(entry);
    children.set(directory, siblings);
  }
  const priority = (entry: TreeEntry) => entry.kind === "directory" ? 0 : pinnedPaths?.has(entry.path) ? 1 : 2;
  const sort = (siblings: TreeEntry[]) => siblings.sort((a, b) =>
    priority(a) - priority(b) ||
    order.compare(a.name, b.name) ||
    a.name.localeCompare(b.name));
  const visible: TreeEntry[] = [];
  const stack = sort(children.get("") ?? []).reverse();
  while (stack.length) {
    const entry = stack.pop()!;
    visible.push(entry);
    const nested = children.get(entry.path);
    if (entry.kind === "directory" && expanded[entry.path] && nested) {
      sort(nested);
      for (let index = nested.length - 1; index >= 0; index--) stack.push(nested[index]);
    }
  }
  return visible;
}
