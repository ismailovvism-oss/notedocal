// Дерево папок окна «База»: папки (роль «папка», связи child) с подпапками и заметками, как
// проводник Obsidian. Заметку и папку можно перетащить мышью в другую папку или в корень.
// Несколько сразу (21.11.2026): Ctrl+щелчок добавляет пункт к выбранным, Shift+щелчок — всё
// подряд от прошлого щелчка; выбранные перетаскиваются вместе, правая кнопка — общее меню,
// Esc снимает выбор. Новая вкладка — средней кнопкой мыши или из меню.
// Служебное (src/lib/kb/scope.ts) не видно: папка хозяйства показывается, только если в ней
// есть видимая заметка.
// Страница вычитки в браузере: папка слоёв ИИ (native.layers()) — не среди статей, а отдельно под
// ними, с подсказкой, что это правила для ИИ и правка уйдёт автору. Так же, выше слоёв, — статьи других
// читателей (native.others()): только читать.

import { useEffect, useMemo, useState } from 'react';
import type { Note, Relation } from '../types';
import { TYPE_BADGE } from '../lib/noteTypes';
import { vid } from '../lib/kb/vault';
import { native } from './native';

const ru = (a: Note, b: Note) => (a.title || '').localeCompare(b.title || '', 'ru');
/** Порядок заметок в папке (папки — всегда по названию). */
const order = (by: TreeProps['sortBy'], files?: Map<string, number>) =>
  by === 'updated'
    ? (a: Note, b: Note) => b.updatedAt - a.updatedAt || ru(a, b)
    : by === 'files'
      ? (a: Note, b: Note) => (files?.get(b.id) ?? 0) - (files?.get(a.id) ?? 0) || ru(a, b)
      : ru;
const PER_FOLDER = 300;

export interface TreeProps {
  notes: Note[];
  relations: Relation[];
  /** Видимые заметки; null — показывать всё. */
  visible: Set<string> | null;
  /** Служебная ли папка (по названию её и папок над ней). */
  isService: (folderId: string) => boolean;
  activeId?: string;
  onOpen: (id: string, inNew: boolean) => void;
  /** Новая заметка или папка в папке (null — в корне). */
  onCreate: (parent: string | null, kind: 'note' | 'folder') => void;
  /** Перенести из папки from в папку to (null — корень). */
  onMove: (id: string, from: string | null, to: string | null) => void;
  /** Раскрытые папки (хранит окно: туда же раскрывает папку, куда создали заметку). */
  open: string[];
  setOpen: React.Dispatch<React.SetStateAction<string[]>>;
  /** Значок заметки: на телефоне («📱», режим) или — когда на телефоне всё — «только на
   *  компьютере» (`off`, «💻»); null — без значка. */
  phoneOf?: (n: Note) => 'text' | 'files' | 'off' | null;
  /** Сколько файлов у заметки (📎 в строке) и порядок пунктов в папке. */
  filesOf?: Map<string, number>;
  sortBy?: 'title' | 'updated' | 'files';
  /** Иконка пункта (своя у заметки, у PDF — по виду файла); пусто — без иконки. */
  iconOf?: (n: Note) => string;
  /** Правая кнопка: по заметке или папке (parent — в какой папке она здесь показана), по пустому месту — null. */
  onMenu: (e: React.MouseEvent, node: { id: string; folder: boolean; parent: string | null } | null) => void;
  /** Выбранные пункты: id → папка, в которой пункт показан. */
  selected?: Map<string, string | null>;
  onSelect?: (next: Map<string, string | null>) => void;
  /** Перетащили несколько выбранных разом (уже без тех, что едут внутри выбранной папки). */
  onMoveMany?: (items: Picked[], to: string | null) => void;
  /** Кнопка «Что сделать» у полосы выбранных. */
  onSelMenu?: (e: React.MouseEvent) => void;
}

export interface Picked {
  id: string;
  from: string | null;
}

/** Без пунктов, которые лежат (на любой глубине) внутри другого выбранного: они едут вместе с ним. */
export function topPicked(items: Picked[], kids: Map<string, string[]>): Picked[] {
  const ids = new Set(items.map((x) => x.id));
  const up = new Map<string, string[]>();
  for (const [from, list] of kids) for (const to of list) up.set(to, [...(up.get(to) ?? []), from]);
  const inside = (id: string) => {
    const seen = new Set<string>();
    const stack = [...(up.get(id) ?? [])];
    while (stack.length) {
      const x = stack.pop()!;
      if (ids.has(x)) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...(up.get(x) ?? []));
    }
    return false;
  };
  return items.filter((x) => !inside(x.id));
}

export function FolderTree({ notes, relations, visible, isService, activeId, onOpen, onCreate, onMove, open, setOpen, onMenu, iconOf, filesOf, phoneOf, sortBy = 'title', selected, onSelect, onMoveMany, onSelMenu }: TreeProps) {
  const openSet = useMemo(() => new Set(open), [open]);
  const toggle = (id: string) => setOpen((o) => (o.includes(id) ? o.filter((x) => x !== id) : [...o, id]));
  const [over, setOver] = useState<string | null>(null);
  // от какого пункта считать Shift+щелчок
  const [anchor, setAnchor] = useState<string | null>(null);
  const many = !!selected && selected.size > 0;
  useEffect(() => {
    if (!many) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onSelect?.(new Map());
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [many, onSelect]);

  const t = useMemo(() => {
    const byId = new Map(notes.map((n) => [n.id, n]));
    const kids = new Map<string, string[]>();
    const hasParent = new Set<string>();
    for (const r of relations) {
      if (r.deleted || r.type !== 'child' || !byId.has(r.from) || !byId.has(r.to)) continue;
      const list = kids.get(r.from);
      if (list) {
        if (!list.includes(r.to)) list.push(r.to);
      } else kids.set(r.from, [r.to]);
      hasParent.add(r.to);
    }
    const seen = (n: Note) => n.type !== 'folder' && (!visible || visible.has(n.id));
    // папка видна: всё показываем, или она не служебная, или в ней (на любой глубине) есть видимое
    const memo = new Map<string, boolean>();
    const folderShown = (id: string, path: Set<string> = new Set()): boolean => {
      const hit = memo.get(id);
      if (hit !== undefined) return hit;
      if (path.has(id)) return false;
      let res = !visible || !isService(id);
      if (!res) {
        for (const k of kids.get(id) ?? []) {
          const n = byId.get(k)!;
          if (n.type === 'folder' ? folderShown(k, new Set([...path, id])) : seen(n)) {
            res = true;
            break;
          }
        }
      }
      memo.set(id, res);
      return res;
    };
    const split = (ids: string[]) => {
      const list = ids.map((id) => byId.get(id)!).filter(Boolean);
      return {
        folders: list.filter((n) => n.type === 'folder' && folderShown(n.id)).sort(ru),
        items: list.filter(seen).sort(order(sortBy, filesOf)),
      };
    };
    const all = split(notes.filter((n) => !hasParent.has(n.id)).map((n) => n.id));
    // папки слоёв и чужих статей — отдельно, под своими статьями
    const apart = (dir: string | null) => (dir && all.folders.find((f) => f.id === vid.dir(dir))) || null;
    const layers = apart(native.layers());
    const others = apart(native.others());
    const roots = layers || others ? { ...all, folders: all.folders.filter((f) => f !== layers && f !== others) } : all;
    return { kids, split, roots, layers, others };
  }, [notes, relations, visible, isService, sortBy, filesOf]);
  /** Видимые строки сверху вниз — для Shift+щелчка. */
  const rows = useMemo(() => {
    const out: Picked[] = [];
    const walk = (parent: string | null, path: string[]) => {
      const { folders, items } = parent ? t.split(t.kids.get(parent) ?? []) : t.roots;
      for (const f of folders) {
        out.push({ id: f.id, from: parent });
        if (openSet.has(f.id) && !path.includes(f.id)) walk(f.id, [...path, f.id]);
      }
      for (const n of items) {
        out.push({ id: n.id, from: parent });
        if (openSet.has(n.id) && !path.includes(n.id) && (t.kids.get(n.id)?.length ?? 0) > 0) walk(n.id, [...path, n.id]);
      }
    };
    walk(null, []);
    return out;
  }, [t, openSet]);
  /** Щелчок по строке: с Ctrl — выбрать или снять, с Shift — выбрать подряд, иначе — как всегда. */
  const pick = (e: React.MouseEvent, id: string, parent: string | null, plain: () => void) => {
    if (onSelect && !native.reviewOnly() && (e.ctrlKey || e.metaKey)) {
      const next = new Map(selected);
      if (next.has(id)) next.delete(id);
      else next.set(id, parent);
      onSelect(next);
      setAnchor(id);
      return;
    }
    if (onSelect && !native.reviewOnly() && e.shiftKey) {
      const a = anchor ? rows.findIndex((r) => r.id === anchor) : -1;
      const b = rows.findIndex((r) => r.id === id && r.from === parent);
      if (a >= 0 && b >= 0) {
        const next = new Map<string, string | null>();
        for (const r of rows.slice(Math.min(a, b), Math.max(a, b) + 1)) if (!next.has(r.id)) next.set(r.id, r.from);
        onSelect(next);
        return;
      }
    }
    if (many) onSelect?.(new Map());
    setAnchor(id);
    plain();
  };

  const drop = (to: string | null) => (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    try {
      const got = JSON.parse(e.dataTransfer.getData('text/x-note')) as Picked | Picked[];
      if (!Array.isArray(got)) return onMove(got.id, got.from, to);
      // несколько: в саму себя (или на одну из выбранных) не кладём; вложенное едет с родителем
      const list = topPicked(got, t.kids).filter((x) => x.id !== to);
      if (onMoveMany) onMoveMany(list, to);
      else for (const x of list) onMove(x.id, x.from, to);
    } catch {
      /* перетащили не заметку */
    }
  };
  const dragOver = (key: string) => (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('text/x-note')) return;
    e.preventDefault();
    e.stopPropagation();
    setOver(key);
  };
  const drag = (id: string, from: string | null) => (e: React.DragEvent) => {
    // тянут один из выбранных — едут все выбранные
    const all = many && selected!.has(id) && selected!.size > 1 ? [...selected!].map(([x, f]) => ({ id: x, from: f })) : null;
    e.dataTransfer.setData('text/x-note', JSON.stringify(all ?? { id, from }));
    e.dataTransfer.effectAllowed = 'move';
  };

  const ctx: Ctx = { t, openSet, toggle, over, setOver, drag, dragOver, drop, activeId, onOpen, onCreate, onMenu, iconOf, filesOf, phoneOf, pick, selected };
  return (
    <div
      className={`dk-tree ${over === '' ? 'drop' : ''}`}
      onDragOver={dragOver('')}
      onDragLeave={(e) => e.currentTarget === e.target && setOver(null)}
      onDrop={drop(null)}
      onContextMenu={(e) => onMenu(e, null)}
    >
      {many && (
        <div className="dk-tree-sel" onContextMenu={(e) => e.stopPropagation()}>
          <span>Выбрано: {selected!.size}</span>
          <button className="link-btn small" title="Переложить, удалить…" onClick={(e) => onSelMenu?.(e)}>
            что сделать ▾
          </button>
          <button className="link-btn small" title="Снять выбор (Esc)" onClick={() => onSelect?.(new Map())}>
            ✕
          </button>
        </div>
      )}
      <Items parent={null} depth={0} path={[]} ctx={ctx} />
      {t.others && (
        <div className="dk-tree-layers">
          <div className="dk-tree-layers-head muted small">Только читать: их ведут другие.</div>
          <Items parent={null} depth={0} path={[]} ctx={ctx} only={t.others} />
        </div>
      )}
      {t.layers && (
        <div className="dk-tree-layers">
          <div className="dk-tree-layers-head muted small">Правила для ИИ. Поправите — уйдёт автору.</div>
          <Items parent={null} depth={0} path={[]} ctx={ctx} only={t.layers} />
        </div>
      )}
      {!native.reviewOnly() && ( // вычитка в браузере: папок не заводят, ничего не переносят
      <div className="dk-tree-foot">
        <button className="link-btn small" onClick={() => onCreate(null, 'folder')}>
          ＋ папка
        </button>
        <span className="muted small">перетащите заметку на папку — переложить, на другую заметку — сделать дочерней · Ctrl+щелчок — выбрать несколько, Shift — подряд</span>
      </div>
      )}
    </div>
  );
}

interface Ctx {
  t: {
    kids: Map<string, string[]>;
    split: (ids: string[]) => { folders: Note[]; items: Note[] };
    roots: { folders: Note[]; items: Note[] };
    /** Папка слоёв ИИ (страница вычитки) — рисуется отдельно, под статьями. */
    layers: Note | null;
    /** Папка статей других читателей — тоже отдельно, только читать. */
    others: Note | null;
  };
  openSet: Set<string>;
  toggle: (id: string) => void;
  over: string | null;
  setOver: React.Dispatch<React.SetStateAction<string | null>>;
  drag: (id: string, from: string | null) => (e: React.DragEvent) => void;
  dragOver: (key: string) => (e: React.DragEvent) => void;
  drop: (to: string | null) => (e: React.DragEvent) => void;
  activeId?: string;
  onOpen: TreeProps['onOpen'];
  onCreate: TreeProps['onCreate'];
  onMenu: TreeProps['onMenu'];
  iconOf?: TreeProps['iconOf'];
  filesOf?: TreeProps['filesOf'];
  phoneOf?: TreeProps['phoneOf'];
  pick: (e: React.MouseEvent, id: string, parent: string | null, plain: () => void) => void;
  selected?: Map<string, string | null>;
}

/** Пункты папки (null — корня); only — одна эта папка вместо всего корня (слои, чужие статьи). */
function Items({ parent, depth, path, ctx, only }: { parent: string | null; depth: number; path: string[]; ctx: Ctx; only?: Note }) {
  const { t, openSet, toggle, over, setOver, drag, dragOver, drop, activeId, onOpen, onCreate, onMenu, iconOf, filesOf, phoneOf, pick, selected } = ctx;
  const { folders, items } = only ? { folders: [only], items: [] } : parent ? t.split(t.kids.get(parent) ?? []) : t.roots;
  const [limit, setLimit] = useState(PER_FOLDER);
  const pad = { paddingInlineStart: 6 + depth * 14 };
  return (
    <>
      {folders.map((f) => {
        const isOpen = openSet.has(f.id) && !path.includes(f.id);
        const inner = t.split(t.kids.get(f.id) ?? []);
        return (
          <div key={f.id}>
            <div
              className={`dk-node dk-folder ${over === f.id ? 'drop' : ''} ${f.id === activeId ? 'on' : ''} ${selected?.has(f.id) ? 'sel' : ''}`}
              style={pad}
              draggable={!native.reviewOnly()}
              onDragStart={drag(f.id, parent)}
              onDragOver={dragOver(f.id)}
              onDragLeave={() => setOver((o) => (o === f.id ? null : o))}
              onDrop={drop(f.id)}
              onClick={(e) => pick(e, f.id, parent, () => toggle(f.id))}
              onContextMenu={(e) => onMenu(e, { id: f.id, folder: true, parent })}
              dir="auto"
            >
              <span className="dk-caret">{isOpen ? '▾' : '▸'}</span>
              <span className="dk-node-title">{f.title || 'Без названия'}</span>
              <span className="dk-node-count">{inner.items.length || ''}</span>
              {!native.reviewOnly() && (
              <span className="dk-node-acts" onClick={(e) => e.stopPropagation()}>
                <button title="Новая заметка в этой папке" onClick={() => onCreate(f.id, 'note')}>
                  ＋
                </button>
                <button title="Новая папка внутри" onClick={() => onCreate(f.id, 'folder')}>
                  📁
                </button>
                <button title="Открыть папку: переименовать, описание, удалить" onClick={(e) => onOpen(f.id, e.ctrlKey)}>
                  ✎
                </button>
              </span>
              )}
            </div>
            {isOpen && <Items parent={f.id} depth={depth + 1} path={[...path, f.id]} ctx={ctx} />}
          </div>
        );
      })}
      {items.slice(0, limit).map((n) => {
        const type = n.type ?? 'note';
        // заметка с дочерними раскрывается, как папка; щелчок по названию — открыть её
        const inner = t.split(t.kids.get(n.id) ?? []);
        const kids = inner.folders.length + inner.items.length;
        const isOpen = kids > 0 && openSet.has(n.id) && !path.includes(n.id);
        return (
          <div key={n.id}>
          <div
            className={`dk-node dk-leaf ${n.id === activeId ? 'on' : ''} ${over === n.id ? 'drop' : ''} ${selected?.has(n.id) ? 'sel' : ''}`}
            style={pad}
            draggable={!native.reviewOnly()}
            onDragStart={drag(n.id, parent)}
            onDragOver={dragOver(n.id)}
            onDragLeave={() => setOver((o) => (o === n.id ? null : o))}
            onDrop={drop(n.id)}
            onClick={(e) => pick(e, n.id, parent, () => onOpen(n.id, false))}
            onAuxClick={(e) => e.button === 1 && onOpen(n.id, true)}
            onContextMenu={(e) => onMenu(e, { id: n.id, folder: false, parent })}
            dir="auto"
          >
            {kids ? (
              <span
                className="dk-caret dk-caret-btn"
                title={isOpen ? 'Свернуть дочерние' : 'Показать дочерние'}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(n.id);
                }}
              >
                {isOpen ? '▾' : '▸'}
              </span>
            ) : (
              <span className="dk-caret" />
            )}
            <span className="dk-node-title">
              {iconOf?.(n) ? <span className="dk-node-icon">{iconOf(n)}</span> : type !== 'note' && <span className={`type-badge type-${type}`}>{TYPE_BADGE[type]}</span>}
              {n.title || 'Без названия'}
            </span>
            {filesOf?.get(n.id) ? <span className="dk-files-badge" title="Файлов в заметке">📎{filesOf.get(n.id)}</span> : null}
            {phoneOf?.(n) === 'off' ? (
              <span className="dk-files-badge" title="Только на компьютере — на телефоне её нет">
                💻
              </span>
            ) : phoneOf?.(n) ? (
              <span className="dk-files-badge" title={phoneOf(n) === 'files' ? 'На телефоне — с файлами' : 'На телефоне — только текст'}>
                📱
              </span>
            ) : null}
            {kids ? <span className="dk-node-count" title="Дочерних">{kids}</span> : null}
          </div>
          {isOpen && <Items parent={n.id} depth={depth + 1} path={[...path, n.id]} ctx={ctx} />}
          </div>
        );
      })}
      {items.length > limit && (
        <button className="link-btn small dk-node-more" style={pad} onClick={() => setLimit((x) => x + PER_FOLDER)}>
          ещё {items.length - limit}
        </button>
      )}
    </>
  );
}
