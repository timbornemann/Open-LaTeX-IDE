import type { OutlineSymbol } from './lspActions';

// This is a bounded source scan, not a TeX interpreter. Positions remain offsets
// into the editor buffer, and no project command or macro is executed.
const maxSourceLength = 1_000_000;
const maxNodes = 2000;
const maxNesting = 32;
const maxGroupLength = 16_384;
const verbatimEnvironments = new Set(['verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'lstlisting', 'minted', 'comment']);
const listEnvironments = new Set(['enumerate', 'itemize', 'description']);
const formattingCommands = new Set(['textbf', 'textit', 'textsf', 'texttt', 'textsc', 'emph', 'underline', 'mbox', 'textrm', 'textnormal']);
const invisibleCommands = new Set(['label', 'index', 'glossary', 'footnote']);

type Group = { value: string; end: number };
type Frame = { environment: string; nodes: OutlineSymbol[]; active?: OutlineSymbol };

export function listOutline(content: string, path: string): { nodes: OutlineSymbol[]; truncated: boolean } {
  const source = content.slice(0, maxSourceLength);
  let truncated = content.length > source.length;
  let budget = 4_000_000;
  let count = 0;
  const nodes: OutlineSymbol[] = [];
  const stack: Frame[] = [];
  const wrappers = new Set<string>();
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);

  const consume = () => { if (--budget < 0) { truncated = true; return false; } return true; };
  const lineEnd = (index: number) => { const end = source.indexOf('\n', index); return end < 0 ? source.length : end + 1; };
  const skipTrivia = (index: number) => {
    while (index < source.length && consume()) {
      if (/\s/.test(source[index])) index++;
      else if (source[index] === '%') index = lineEnd(index);
      else break;
    }
    return index;
  };
  const commandAt = (index: number): { name: string; end: number } => {
    let end = index + 1;
    if (/[A-Za-z@]/.test(source[end] ?? '')) {
      while (/[A-Za-z@]/.test(source[end] ?? '') && consume()) end++;
    } else if (end < source.length) end++;
    return { name: source.slice(index + 1, end), end };
  };
  const skipInlineVerb = (index: number) => {
    if (source[index] === '*') index++;
    const delimiter = source[index];
    if (!delimiter || /\s/.test(delimiter)) return lineEnd(index);
    const end = source.indexOf(delimiter, index + 1);
    const newline = source.indexOf('\n', index + 1);
    return end < 0 || (newline >= 0 && newline < end) ? lineEnd(index) : end + 1;
  };
  const groupAt = (index: number, open: string, close: string): Group | undefined => {
    if (source[index] !== open) return undefined;
    let depth = 1;
    let cursor = index + 1;
    while (cursor < source.length && cursor - index <= maxGroupLength && consume()) {
      if (source[cursor] === '%') { cursor = lineEnd(cursor); continue; }
      if (source[cursor] === '\\') {
        const command = commandAt(cursor);
        cursor = command.name === 'verb' ? skipInlineVerb(command.end) : command.end;
        continue;
      }
      if (source[cursor] === open && ++depth > maxNesting) { truncated = true; return undefined; }
      if (source[cursor] === close && --depth === 0) return { value: source.slice(index + 1, cursor), end: cursor + 1 };
      cursor++;
    }
    if (cursor - index > maxGroupLength) truncated = true;
    return undefined;
  };
  const bracketAt = (index: number) => {
    const group = groupAt(index, '[', ']');
    return group && !group.value.includes('\n') ? group : undefined;
  };
  const position = (index: number) => {
    let low = 0, high = lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (lineStarts[middle] <= index) low = middle; else high = middle;
    }
    return { line: low + 1, column: index - lineStarts[low] + 1 };
  };
  const displayTitle = (raw: string) => {
    let title = '';
    for (let i = 0; i < raw.length && title.length < 400; i++) {
      const char = raw[i];
      if (char === '%') { const next = raw.indexOf('\n', i); if (next < 0) break; i = next; title += ' '; continue; }
      if (char === '\\') {
        const match = /^\\([A-Za-z@]+|.)/.exec(raw.slice(i));
        if (!match) break;
        i += match[0].length - 1;
        const name = match[1];
        if (name === 'verb' || name === 'lstinline') {
          let delimiterIndex = i + 1;
          if (raw[delimiterIndex] === '*') delimiterIndex++;
          const delimiter = raw[delimiterIndex];
          const end = delimiter ? raw.indexOf(delimiter, delimiterIndex + 1) : -1;
          if (end >= 0) { title += raw.slice(delimiterIndex + 1, end); i = end; }
        } else if (invisibleCommands.has(name)) {
          const rest = raw.slice(i + 1);
          const hidden = /^\s*\{[^{}]*\}/.exec(rest);
          if (hidden) i += hidden[0].length;
        } else if (formattingCommands.has(name)) {
          // The following braces are rendered below; the formatting command is not.
        } else if (name.length === 1 && !/[A-Za-z@]/.test(name)) title += name;
        else title += `\\${name}`;
      } else if (char === '{' || char === '}') continue;
      else title += char === '~' ? ' ' : char;
    }
    title = title.replace(/\s+/g, ' ').trim();
    return title.length > 180 ? `${title.slice(0, 177).trimEnd()}…` : title;
  };
  const add = (name: string, offset: number) => {
    const frame = stack.at(-1);
    if (!frame) return;
    frame.active = undefined;
    if (!name) return;
    if (count >= maxNodes) { truncated = true; return; }
    const node: OutlineSymbol = { name, path, ...position(offset), children: [] };
    frame.nodes.push(node);
    frame.active = node;
    count++;
  };
  const wrapperBody = (body: string) => {
    // Comments and inline verbatim do not define a real item command.
    let sawItem = false;
    for (let i = 0; i < body.length && consume(); i++) {
      if (body[i] === '%') { const end = body.indexOf('\n', i); if (end < 0) break; i = end; continue; }
      if (body[i] === '\\') {
        const match = /^\\([A-Za-z@]+|.)/.exec(body.slice(i));
        if (!match) break;
        i += match[0].length - 1;
        if (match[1] === 'item') sawItem = true;
        if (match[1] === 'verb') {
          let delimiterIndex = i + 1;
          if (body[delimiterIndex] === '*') delimiterIndex++;
          const delimiter = body[delimiterIndex];
          const end = delimiter ? body.indexOf(delimiter, delimiterIndex + 1) : -1;
          if (end < 0) break;
          i = end;
        }
      } else if (sawItem && body[i] === '#' && body[i + 1] === '1') return true;
    }
    return false;
  };
  const skipVerbatim = (start: number, environment: string) => {
    const marker = `\\end{${environment}}`;
    let cursor = start;
    if (cursor > 0 && source[cursor - 1] !== '\n') cursor = lineEnd(cursor);
    while (cursor < source.length && consume()) {
      const end = lineEnd(cursor);
      let first = cursor;
      while (first < end && (source[first] === ' ' || source[first] === '\t') && consume()) first++;
      if (source.startsWith(marker, first)) return first + marker.length;
      cursor = end;
    }
    return source.length;
  };

  let index = 0;
  while (index < source.length && budget > 0 && count < maxNodes) {
    if (!consume()) break;
    if (source[index] === '%') { index = lineEnd(index); continue; }
    if (source[index] !== '\\') { index++; continue; }
    const offset = index;
    const command = commandAt(index);
    index = command.end;
    if (command.name === 'verb' || command.name === 'lstinline') { index = skipInlineVerb(index); continue; }

    if (['newcommand', 'renewcommand', 'providecommand'].includes(command.name)) {
      let next = skipTrivia(index);
      if (source[next] === '*') next = skipTrivia(next + 1);
      let name = '';
      if (source[next] === '{') {
        const group = groupAt(next, '{', '}');
        if (!group) { index = lineEnd(index); continue; }
        name = /^\s*\\([A-Za-z@]+)\s*$/.exec(group.value)?.[1] ?? '';
        next = group.end;
      } else if (source[next] === '\\') {
        const defined = commandAt(next); name = defined.name; next = defined.end;
      } else { index = lineEnd(index); continue; }
      next = skipTrivia(next);
      let oneArgument = false;
      if (source[next] === '[') {
        const args = bracketAt(next);
        if (!args) { index = lineEnd(index); continue; }
        oneArgument = args.value.trim() === '1';
        next = skipTrivia(args.end);
      }
      if (source[next] === '[') {
        const optional = bracketAt(next);
        if (!optional) { index = lineEnd(index); continue; }
        oneArgument = false;
        next = skipTrivia(optional.end);
      }
      const body = groupAt(next, '{', '}');
      if (!body) { index = lineEnd(index); continue; }
      if (name) {
        if (oneArgument && wrapperBody(body.value)) wrappers.add(name); else wrappers.delete(name);
      }
      index = body.end;
      continue;
    }

    if (['def', 'gdef', 'edef', 'xdef'].includes(command.name)) {
      let next = index;
      while (next < source.length && source[next] !== '{' && source[next] !== '\n' && consume()) next++;
      const body = groupAt(next, '{', '}');
      index = body?.end ?? lineEnd(index);
      continue;
    }

    if (command.name === 'begin' || command.name === 'end') {
      const group = groupAt(skipTrivia(index), '{', '}');
      if (!group) continue;
      index = group.end;
      const environment = group.value.trim();
      if (command.name === 'begin' && verbatimEnvironments.has(environment)) { index = skipVerbatim(index, environment); continue; }
      if (!listEnvironments.has(environment)) continue;
      if (command.name === 'begin') {
        if (stack.length >= maxNesting) { truncated = true; break; }
        const parent = stack.at(-1);
        stack.push({ environment, nodes: parent?.active?.children ?? parent?.nodes ?? nodes });
      } else if (stack.at(-1)?.environment === environment) stack.pop();
      continue;
    }

    if (!stack.length) continue;
    if (wrappers.has(command.name)) {
      const argument = groupAt(skipTrivia(index), '{', '}');
      if (argument) { add(displayTitle(argument.value), offset); index = argument.end; }
      continue;
    }
    if (command.name === 'item') {
      let next = skipTrivia(index);
      if (source[next] === '[') {
        const label = bracketAt(next);
        if (!label) { index = lineEnd(index); continue; }
        const title = displayTitle(label.value);
        if (title) { add(title, offset); index = label.end; continue; }
        next = skipTrivia(label.end);
      }
      const start = next;
      const limit = Math.min(source.length, start + 2048);
      while (next < limit && source[next] !== '\n' && source[next] !== '%' && consume()) {
        if (source[next] === '\\') {
          const part = commandAt(next);
          if (['item', 'begin', 'end', 'par'].includes(part.name)) break;
          next = part.name === 'verb' || part.name === 'lstinline' ? skipInlineVerb(part.end) : part.end;
        } else next++;
      }
      add(displayTitle(source.slice(start, next)), offset);
      index = next;
    }
  }
  if (count >= maxNodes || budget <= 0) truncated = true;
  return { nodes, truncated };
}
