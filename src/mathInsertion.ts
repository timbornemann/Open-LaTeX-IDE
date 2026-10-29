export function wrapMathInsertion(
  formula: string,
  selected: string,
  before: string,
): string {
  const trimmed = selected.trim();
  if (trimmed.startsWith("$$") && trimmed.endsWith("$$"))
    return `$$${formula}$$`;
  if (trimmed.startsWith("$") && trimmed.endsWith("$")) return `$${formula}$`;
  if (trimmed.startsWith("\\(") && trimmed.endsWith("\\)"))
    return `\\(${formula}\\)`;
  if (trimmed.startsWith("\\[") && trimmed.endsWith("\\]"))
    return `\\[${formula}\\]`;

  const dollarMarkers = [...before.matchAll(/(?<!\\)\$\$?/g)];
  let inline = false;
  let display = false;
  for (const marker of dollarMarkers) {
    if (marker[0] === "$$") display = !display;
    else if (!display) inline = !inline;
  }
  const parenOpen = before.lastIndexOf("\\(") > before.lastIndexOf("\\)");
  const bracketOpen = before.lastIndexOf("\\[") > before.lastIndexOf("\\]");
  const begins = [
    ...before.matchAll(
      /\\begin\{(?:math|displaymath|equation\*?|align\*?|gather\*?)\}/g,
    ),
  ];
  const ends = [
    ...before.matchAll(
      /\\end\{(?:math|displaymath|equation\*?|align\*?|gather\*?)\}/g,
    ),
  ];
  const environmentOpen = begins.length > ends.length;
  return inline || display || parenOpen || bracketOpen || environmentOpen
    ? formula
    : `$${formula}$`;
}
