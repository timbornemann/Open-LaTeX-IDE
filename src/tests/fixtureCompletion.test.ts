import { expect, it } from "vitest";
import { fixtureCall } from "../fixture";
import { graphite, validateTheme } from "../theme";

it("provides a valid alternate fixture theme and imported demo command", async () => {
  const imported = await fixtureCall<{ theme: unknown }>("import_theme");
  const theme = validateTheme(imported.theme, [graphite.id]);
  expect(theme.id).toBe("fixture.blue");
  const source = await fixtureCall<{ content: string }>("read_document", { path: "sections/method.tex" });
  expect(source.content).toContain("\\newcommand{\\fixtureexample}");
  const result = await fixtureCall<{ symbols: { name: string; requiredArguments: number }[]; activeVersion: number }>("project_completion_symbols", {
    workspaceId: "browser-fixture", activePath: "main.tex", buffers: [{ path: "main.tex", version: 4, text: "" }], partial: false,
  });
  expect(result.activeVersion).toBe(4);
  expect(result.symbols).toContainEqual(expect.objectContaining({ name: "fixtureexample", requiredArguments: 2 }));
});

it("provides an exact command definition from the unsaved fixture buffer", async () => {
  const preview = "\\newcommand{\\fixtureexample}[1]{edited #1}";
  const result = await fixtureCall<{ definitions: unknown[]; activeVersion: number }>("project_completion_symbols", {
    workspaceId: "browser-fixture", activePath: "main.tex", commandName: "fixtureexample",
    buffers: [
      { path: "main.tex", version: 3, text: "" },
      { path: "sections/method.tex", version: 5, text: `% updated\n  ${preview}\n` },
    ],
  });
  expect(result.activeVersion).toBe(3);
  expect(result.definitions).toEqual([{ path: "sections/method.tex", line: 2, column: 15, preview }]);
});
