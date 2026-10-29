export const defaultKeybindings = {
  newFile: "",
  newProject: "",
  openFile: "Ctrl+O",
  openProject: "Ctrl+Shift+O",
  openProjectNewWindow: "",
  saveAll: "",
  closeFile: "Ctrl+W",
  closeProject: "",
  closeWindow: "",
  save: "Ctrl+S",
  palette: "Ctrl+Shift+P",
  buildPdf: "Ctrl+Alt+B",
  buildHtml: "Ctrl+Alt+H",
  search: "Ctrl+Shift+F",
  settings: "Ctrl+,",
  definition: "F12",
  forward: "Ctrl+Enter",
} as const;

export type KeybindingAction = keyof typeof defaultKeybindings;

export function shortcutFromEvent(
  event: Pick<
    KeyboardEvent,
    "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key"
  >,
): string | null {
  const key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
  if (["Control", "Meta", "Alt", "Shift"].includes(key)) return null;
  const modifiers = [
    event.ctrlKey || event.metaKey ? "Ctrl" : null,
    event.altKey ? "Alt" : null,
    event.shiftKey ? "Shift" : null,
  ].filter(Boolean);
  return [...modifiers, key].join("+");
}

export function matchesShortcut(event: KeyboardEvent, value: string): boolean {
  return shortcutFromEvent(event)?.toLowerCase() === value.toLowerCase();
}

export function codeMirrorShortcut(value: string): string {
  return value.replace(/^Ctrl\+/, "Mod-").replace(/\+/g, "-");
}
