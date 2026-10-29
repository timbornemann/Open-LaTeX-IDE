export const colorNames = [
  "canvas",
  "surface",
  "surfaceRaised",
  "text",
  "textMuted",
  "border",
  "accent",
  "onAccent",
  "error",
  "warning",
  "success",
  "selection",
  "searchMatch",
  "errorSurface",
  "warningSurface",
  "successSurface",
] as const;
export const syntaxNames = [
  "command",
  "environment",
  "math",
  "comment",
  "path",
] as const;
export type ColorName = (typeof colorNames)[number];
export type SyntaxName = (typeof syntaxNames)[number];
export type ThemeVariant = {
  colors: Record<ColorName, string>;
  syntax: Record<SyntaxName, string>;
};
export type Theme = {
  schemaVersion: 1;
  id: string;
  name: string;
  variants: { light: ThemeVariant; dark: ThemeVariant };
};

export const graphite: Theme = {
  schemaVersion: 1,
  id: "builtin.graphite",
  name: "Graphite",
  variants: {
    light: {
      colors: {
        canvas: "#F7F7F5",
        surface: "#FFFFFF",
        surfaceRaised: "#EFEFEC",
        text: "#1C2125",
        textMuted: "#59636B",
        border: "#D5D9DC",
        accent: "#4E5B66",
        onAccent: "#FFFFFF",
        error: "#A92828",
        warning: "#805400",
        success: "#16623D",
        selection: "#DDE3E6",
        searchMatch: "#F3E6BD",
        errorSurface: "#F8E9E8",
        warningSurface: "#F8F2DF",
        successSurface: "#E6F2EA",
      },
      syntax: {
        command: "#385D73",
        environment: "#6A4B7C",
        math: "#8B4B23",
        comment: "#6A737B",
        path: "#356653",
      },
    },
    dark: {
      colors: {
        canvas: "#121416",
        surface: "#1B1E21",
        surfaceRaised: "#252A2E",
        text: "#F4F5F6",
        textMuted: "#B7BEC4",
        border: "#3D444A",
        accent: "#C8D0D7",
        onAccent: "#182027",
        error: "#FF9691",
        warning: "#F2CB75",
        success: "#8ED9A8",
        selection: "#38444C",
        searchMatch: "#665329",
        errorSurface: "#3D2525",
        warningSurface: "#3F3522",
        successSurface: "#23392E",
      },
      syntax: {
        command: "#A9C8D7",
        environment: "#C9ADD9",
        math: "#E7B991",
        comment: "#A7B0B8",
        path: "#A9D4BB",
      },
    },
  },
};

function luminance(hex: string): number {
  const values = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    );
  return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
}
export function contrast(a: string, b: string): number {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

export function validateTheme(
  value: unknown,
  existingIds: string[] = [],
): Theme {
  if (!value || typeof value !== "object") throw new Error("theme.structure");
  const theme = value as Record<string, unknown>;
  if (theme.schemaVersion !== 1) throw new Error("theme.version");
  if (
    typeof theme.id !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(theme.id) ||
    existingIds.includes(theme.id)
  )
    throw new Error("theme.id");
  if (
    typeof theme.name !== "string" ||
    !theme.name.trim() ||
    theme.name.length > 80
  )
    throw new Error("theme.name");
  const variants = theme.variants as Record<string, unknown> | undefined;
  for (const mode of ["light", "dark"]) {
    const variant = variants?.[mode] as Record<string, unknown> | undefined;
    const colors = variant?.colors as Record<string, unknown> | undefined;
    const syntax = variant?.syntax as Record<string, unknown> | undefined;
    for (const key of colorNames)
      if (
        typeof colors?.[key] !== "string" ||
        !/^#[0-9a-f]{6}$/i.test(colors[key])
      )
        throw new Error(`theme.color.${mode}.${key}`);
    for (const key of syntaxNames)
      if (
        typeof syntax?.[key] !== "string" ||
        !/^#[0-9a-f]{6}$/i.test(syntax[key])
      )
        throw new Error(`theme.syntax.${mode}.${key}`);
    const c = colors as Record<ColorName, string>;
    for (const key of [
      "text",
      "textMuted",
      "error",
      "warning",
      "success",
    ] as const)
      if (contrast(c[key], c.surface) < 4.5)
        throw new Error(`theme.contrast.${mode}.${key}`);
    for (const background of [
      "canvas",
      "surfaceRaised",
      "selection",
      "searchMatch",
      "errorSurface",
      "warningSurface",
      "successSurface",
    ] as const)
      if (contrast(c.text, c[background]) < 4.5)
        throw new Error(`theme.contrast.${mode}.text.${background}`);
    for (const background of ["canvas", "surfaceRaised"] as const)
      if (contrast(c.textMuted, c[background]) < 4.5)
        throw new Error(`theme.contrast.${mode}.textMuted.${background}`);
    for (const [foreground, background] of [
      ["error", "errorSurface"],
      ["warning", "warningSurface"],
      ["success", "successSurface"],
    ] as const)
      if (contrast(c[foreground], c[background]) < 4.5)
        throw new Error(`theme.contrast.${mode}.${foreground}.${background}`);
    for (const key of syntaxNames)
      if (contrast(syntax![key] as string, c.surface) < 4.5)
        throw new Error(`theme.contrast.${mode}.${key}`);
    if (
      contrast(c.onAccent, c.accent) < 4.5 ||
      contrast(c.accent, c.surface) < 3
    )
      throw new Error(`theme.contrast.${mode}.ui`);
  }
  return value as Theme;
}

export function applyTheme(theme: Theme, mode: "light" | "dark"): void {
  const root = document.documentElement;
  const variant = theme.variants[mode];
  root.dataset.theme = mode;
  for (const key of colorNames)
    root.style.setProperty(`--${key}`, variant.colors[key]);
  for (const key of syntaxNames)
    root.style.setProperty(`--syntax-${key}`, variant.syntax[key]);
}
