import { useRef, useState } from 'react';
import { FileText, Image, Table2 } from 'lucide-react';
import type { ProjectOutlineNode } from './bridge';
import { t, type Language } from './i18n';
import type { OutlineSymbol } from './lspActions';
import { TreeRow } from './ui';

type Node = OutlineSymbol & { kind?: ProjectOutlineNode['kind']; children: Node[] };
type Row = { id: string; node: Node; depth: number };
const icons = { heading: null, file: FileText, figure: Image, table: Table2 };

export function OutlineTree({ nodes, language, onNavigate, showSource = false }: {
  nodes: Node[];
  language: Language;
  showSource?: boolean;
  onNavigate: (path: string, line: number, column: number, title: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [focused, setFocused] = useState('');
  const [selected, setSelected] = useState('');
  const rows: Row[] = [];
  const add = (items: Node[], depth: number, parent: string) => {
    const occurrences = new Map<string, number>();
    for (const node of items) {
      const position = JSON.stringify([node.path, node.line, node.column]);
      const occurrence = occurrences.get(position) ?? 0;
      occurrences.set(position, occurrence + 1);
      const id = `${parent}/${position}:${occurrence}`;
      rows.push({ id, node, depth });
      if (!collapsed.has(id)) add(node.children, depth + 1, id);
    }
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
    {rows.map(({ id, node, depth }, index) => {
      const Icon = node.kind && icons[node.kind];
      return <div key={id} data-outline-index={index}>
        <TreeRow label={node.name} depth={depth} selected={selected === id}
          description={showSource ? `${node.path}:${node.line}` : undefined}
          icon={Icon ? <Icon size={14} /> : undefined}
          directory={node.children.length > 0} expanded={!collapsed.has(id)} focused={index === focusedIndex}
          onFocus={() => setFocused(id)}
          onClick={() => { setSelected(id); onNavigate(node.path, node.line, node.column, node.name); }}
          onExpand={() => setCollapsed((before) => {
            const next = new Set(before);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
          })}/>
      </div>;
    })}
  </div>;
}
