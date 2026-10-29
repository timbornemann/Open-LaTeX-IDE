import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contrast, graphite, validateTheme } from "../theme";

describe("theme validation", () => {
  it("accepts the built-in Graphite theme as an import/export round trip", () => {
    expect(validateTheme(JSON.parse(JSON.stringify(graphite)))).toEqual(
      graphite,
    );
  });

  it("preserves the active theme by rejecting incomplete and low-contrast imports", () => {
    const incomplete = structuredClone(graphite);
    delete (
      incomplete.variants.dark.colors as Partial<
        typeof incomplete.variants.dark.colors
      >
    ).text;
    expect(() => validateTheme(incomplete)).toThrow("theme.color.dark.text");

    const lowContrast = structuredClone(graphite);
    lowContrast.variants.light.colors.text = "#FEFEFE";
    expect(() => validateTheme(lowContrast)).toThrow(
      "theme.contrast.light.text",
    );
  });

  it("rejects a duplicate theme ID", () => {
    expect(() => validateTheme(graphite, ["builtin.graphite"])).toThrow(
      "theme.id",
    );
  });

  it("checks every semantic text surface and paired status color", () => {
    const pairs = [
      ["canvas", "#1C2125", "text.canvas"],
      ["surfaceRaised", "#1C2125", "text.surfaceRaised"],
      ["selection", "#1C2125", "text.selection"],
      ["searchMatch", "#1C2125", "text.searchMatch"],
      ["errorSurface", "#1C2125", "text.errorSurface"],
      ["warningSurface", "#1C2125", "text.warningSurface"],
      ["successSurface", "#1C2125", "text.successSurface"],
    ] as const;
    for (const [background, value, error] of pairs) {
      const candidate = structuredClone(graphite);
      candidate.variants.light.colors[background] = value;
      expect(() => validateTheme(candidate)).toThrow(
        `theme.contrast.light.${error}`,
      );
    }
    const status = structuredClone(graphite);
    status.variants.light.colors.errorSurface = "#F1ADAD";
    expect(() => validateTheme(status)).toThrow(
      "theme.contrast.light.error.errorSurface",
    );
  });

  it("keeps editable boundaries distinct even when decorative dividers are pale", () => {
    const styles = readFileSync(resolve("src/styles.css"), "utf8");
    expect(styles).toMatch(/--controlBorder:\s*var\(--textMuted\)/);
    expect(styles).toMatch(/\.field input,[\s\S]*?\.field textarea,[\s\S]*?border:\s*1px solid var\(--controlBorder\)/);
    for (const mode of ["light", "dark"] as const) {
      const imported = structuredClone(graphite);
      const colors = imported.variants[mode].colors;
      colors.border = colors.surface;
      expect(validateTheme(imported)).toEqual(imported);
      expect(contrast(colors.textMuted, colors.surface)).toBeGreaterThanOrEqual(3);
      expect(contrast(colors.textMuted, colors.canvas)).toBeGreaterThanOrEqual(3);
    }
    const invalid = structuredClone(graphite);
    invalid.variants.light.colors.textMuted = "#D5D9DC";
    expect(() => validateTheme(invalid)).toThrow("theme.contrast.light.textMuted");
  });
});
