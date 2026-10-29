import { Menu, type MenuAction } from "./Menu";

export type FileMenuAction = MenuAction;

export function FileMenu({
  language,
  label,
  actions,
}: {
  language: "de" | "en";
  label: string;
  actions: FileMenuAction[];
}) {
  return <Menu mnemonic={language === "de" ? "d" : "f"} label={label} actions={actions} />;
}
