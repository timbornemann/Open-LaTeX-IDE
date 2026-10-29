import { useRef, useState } from 'react';
import { t, type Language } from './i18n';
import type { OutlineSymbol } from './lspActions';
import { TreeRow } from './ui';

type Row = { id: string; node: OutlineSymbol; depth: number };

export function OutlineTree({ nodes, language, onNavigate }: {
  nodes: OutlineSymbol[];
  language: Language;
  onNavigate: (path: string, line: number, column: number, title: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [focused, setFocused] = useState('');
  const [selected, setSelected] = useState('');
  const rows: Row[] = [];
  const add = (items: OutlineSymbol[], depth: number, parent: string) => {
    items.forEach((node, index) => {
      const id = `${parent}/${index}`;
      rows.push({ id, node, depth });
      if (!collapsed.has(id)) add(node.children, depth + 1, id);
    });
  };
  add(nodes, 0, '');
  const focusedIndex = Math.max(0, rows.findIndex((row) => row.id === focused));
  const focus = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setFocused(row.id);
    host.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[index]?.focus();
  };
  return <div className="outline-tree" role="tree" aria-label={t(language, 'outline')} ref={host}
    onKeyDown={(event) => {
      if (event.defaultPrevented) return;
      const active = document.activeElement?.closest('[data-outline-index]') as HTMLElement | null;
      if (!active || !host.current?.contains(active)) return;
      const index = Number(active.dataset.outlineIndex);
      let next = index;
      if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, index + 1);
      else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = rows.length - 1;
      else if (event.key === 'ArrowRight' && rows[index]?.node.children.length && !collapsed.has(rows[index].id)) next = index + 1;
      else if (event.key === 'ArrowLeft') {
        const depth = rows[index]?.depth ?? 0;
        for (let i = index - 1; i >= 0; i--) if (rows[i].depth < depth) { next = i; break; }
      } else return;
      event.preventDefault();
      focus(next);
    }}>
    {rows.map((row, index) => <div key={row.id} data-outline-index={index}>
      <TreeRow label={row.node.name} depth={row.depth} selected={selected === row.id}
        directory={row.node.children.length > 0} expanded={!collapsed.has(row.id)} focused={index === focusedIndex}
        onFocus={() => setFocused(row.id)}
        onClick={() => { setSelected(row.id); onNavigate(row.node.path, row.node.line, row.node.column, row.node.name); }}
        onExpand={() => setCollapsed((before) => {
          const next = new Set(before);
          if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
          return next;
        })}/>
    </div>)}
  </div>;
}
