import { useRef, useState, type ReactNode } from 'react';
import { FileText, Image, Table2 } from 'lucide-react';
import type { ProjectOutlineNode } from './bridge';
import { t, type Language } from './i18n';
import type { OutlineSymbol } from './lspActions';
import { TreeRow } from './ui';

type Node = OutlineSymbol & { kind?: ProjectOutlineNode['kind']; children: Node[] };
const icons = { heading: null, file: FileText, figure: Image, table: Table2 };

export function OutlineTree({ nodes, language, onNavigate, showSource = false }: {
  nodes: Node[];
  language: Language;
  showSource?: boolean;
  onNavigate: (path: string, line: number, column: number, title: string) => void;
}) {
  return <OutlineTreeView nodes={nodes} label={t(language, 'outline')}
    describe={(node) => {
      const Icon = node.kind && icons[node.kind];
      return {
        id: JSON.stringify([node.path, node.line, node.column]),
        title: node.name,
        description: showSource ? `${node.path}:${node.line}` : undefined,
        icon: Icon ? <Icon size={14} /> : undefined,
      };
    }}
    onActivate={(node) => onNavigate(node.path, node.line, node.column, node.name)}/>;
}

type RowDescription = { id: string; title: string; description?: string; icon?: ReactNode; navigable?: boolean };

export function OutlineTreeView<T extends { children: readonly T[] }>({ nodes, label, describe, onActivate, selectedId }: {
  nodes: readonly T[];
  label: string;
  describe: (node: T) => RowDescription;
  onActivate: (node: T) => void;
  selectedId?: string | null;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [focused, setFocused] = useState('');
  const [selected, setSelected] = useState('');
  const rows: { id: string; node: T; item: RowDescription; depth: number }[] = [];
  const add = (items: readonly T[], depth: number, parent: string) => {
    const occurrences = new Map<string, number>();
    for (const node of items) {
      const item = describe(node);
      const count = occurrences.get(item.id) ?? 0;
      occurrences.set(item.id, count + 1);
      const id = `${parent}/${item.id}:${count}`;
      rows.push({ id, node, item, depth });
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
  const toggle = (id: string) => setCollapsed((before) => {
    const next = new Set(before);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <div className="outline-tree" role="tree" aria-label={label} ref={host}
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
    {rows.map(({ id, node, item, depth }, index) => {
      const directory = node.children.length > 0;
      const toggleBranch = () => {
        if (!collapsed.has(id) && focused.startsWith(`${id}/`) && host.current?.contains(document.activeElement)) focus(index);
        toggle(id);
      };
      return <div key={id} data-outline-index={index}>
        <TreeRow label={item.title} depth={depth}
          selected={selectedId === undefined ? selected === id : selectedId === item.id}
          description={item.description} icon={item.icon}
          directory={directory} expanded={!collapsed.has(id)} focused={index === focusedIndex}
          onFocus={() => setFocused(id)}
          onClick={() => {
            if (item.navigable === false) {
              if (directory) toggleBranch();
            } else {
              if (selectedId === undefined) setSelected(id);
              onActivate(node);
            }
          }}
          onExpand={toggleBranch}/>
      </div>;
    })}
  </div>;
}
