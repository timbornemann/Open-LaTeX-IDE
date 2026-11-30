import { ArrowLeft, ArrowRight, Layers, Pin, PinOff, X } from "lucide-react";
import type { EditorGroup, GroupTab } from "./bridge";
import { tabKey, tabKeysToClose, type TabCloseScope, type TabDropTarget } from "./editorTabs";
import { t, type Key, type Language } from "./i18n";
import { Menu, type MenuAction, type MenuAnchor } from "./Menu";

export function EditorTabMenu({
  anchor, group, tab, language, onDismiss, onClose, onPin, onMove,
}: {
  anchor: MenuAnchor;
  group: EditorGroup;
  tab: GroupTab;
  language: Language;
  onDismiss: () => void;
  onClose: (keys: string[]) => void;
  onPin: (pinned: boolean) => void;
  onMove: (target: TabDropTarget) => void;
}) {
  const key = tabKey(tab);
  const index = group.tabs.findIndex((item) => tabKey(item) === key);
  const left = group.tabs[index - 1];
  const right = group.tabs[index + 1];
  const pinned = !!tab.pinned;
  const PinIcon = pinned ? PinOff : Pin;

  function closeAction(scope: TabCloseScope, label: Key, separatorBefore = false): MenuAction {
    const keys = tabKeysToClose(group, scope, key);
    return {
      id: scope, label: t(language, label), enabled: keys.length > 0,
      icon: scope === "tab" ? <X size={15} /> : <Layers size={15} />,
      description: scope === "all" && group.tabs.some((item) => item.pinned)
        ? t(language, "tabCloseKeepPinned") : undefined,
      separatorBefore, onSelect: () => onClose(keys),
    };
  }

  const actions: MenuAction[] = [
    closeAction("tab", "tabClose"),
    closeAction("others", "tabCloseOthers"),
    closeAction("right", "tabCloseRight"),
    closeAction("left", "tabCloseLeft"),
    closeAction("all", "tabCloseAll"),
    {
      id: "pin", label: t(language, pinned ? "tabUnpin" : "tabPin"), enabled: true,
      icon: <PinIcon size={15} />, separatorBefore: true, onSelect: () => onPin(!pinned),
    },
    {
      id: "move-left", label: t(language, "tabMoveLeft"), enabled: !!left && !!left.pinned === pinned,
      icon: <ArrowLeft size={15} />, onSelect: () => left && onMove({ key: tabKey(left), side: "before" }),
    },
    {
      id: "move-right", label: t(language, "tabMoveRight"), enabled: !!right && !!right.pinned === pinned,
      icon: <ArrowRight size={15} />, onSelect: () => right && onMove({ key: tabKey(right), side: "after" }),
    },
  ];
  return <Menu label={t(language, "tabActions")} actions={actions} context={anchor} onDismiss={onDismiss} />;
}
