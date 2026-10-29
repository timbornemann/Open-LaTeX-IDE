export function replaceSearchMatches(
  content: string,
  query: string,
  replacement: string,
  caseSensitive = false,
): string {
  if (!query) return content;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return content.replace(
    new RegExp(escaped, caseSensitive ? "g" : "gi"),
    replacement,
  );
}
