// Окно «База» — база знаний на компьютере (docs/ЗАМЕТКИ.md, раздел 10). Живёт внутри настольной
// программы ~/projects/apps/zametki (baza.py), данные — через мост секретаря (./bridge.ts).
//
// Раскладка как в Obsidian, без всплывающих окон: слева поиск и дерево папок (./Tree.tsx); в середине
// вкладки с открытыми заметками (у каждой — история «назад/вперёд»), заметка сразу правится;
// справа две вкладки — «Заметка» (оглавление, комментарии, кто ссылается сюда) и «Теги» (отбор). Ядро (src/lib/kb) и редактор — те же,
// что у приложения на телефоне.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, Note, Relation } from '../types';
import { uid, useListActions, useLocalStorage, visible } from '../lib/storage';
import { persistParse, useNotesStore } from '../lib/notesStore';
import { buildIndex, planRename } from '../lib/kb/index';
import { KbContext, useKb, type KbApi, type KbFragment, type KbPicked } from '../lib/kb/ui';
import { OTHER, planTagRename, computeFacets, searchTags, selectedTags, tagCards, toggleTag, type Facets, type Selection } from '../lib/kb/tags';
import { findLinks, normTag } from '../lib/kb/syntax';
import { linkText, marksWithoutComment } from '../lib/kb/edit';
import { searchNotes } from '../lib/kb/search';
import { SERVICE_FOLDERS, folderTitles, scopeOf, type ScopeWhy } from '../lib/kb/scope';
import { TYPE_BADGE } from '../lib/noteTypes';
import { TagTree } from '../components/Facets';
import { FolderTree, topPicked, type Picked } from './Tree';
import { CommentComposer, LinkPicker, SetPicker } from '../components/KbDialogs';
import { PropsView } from '../components/Props';
import { NotePane, type PaneFocus, type Variants } from './NotePane';
import { ReadNote } from './ReadNote';
import { arabicChanged, asMain, plainForClaude } from '../lib/kb/compare';
import { sendBridge, useBridgeSync, type BridgeStatus } from './bridge';
import { Guard } from './Guard';
import { extApi, native, vaultApi, type ExtOpen } from './native';
import { MenuHost, useMenu, type MenuItem } from './Menu';
import { FileView, fileIcon } from './FileView';
import { useVault, type Vault } from './useVault';
import { usePhoneSync } from './usePhoneSync';
import { inboxOf, pathKey, phoneMode, vaultDirFor, type PhoneMode, type VaultSync } from '../lib/kb/phone';
import { dirName, inVault, pathOfId } from '../lib/kb/vault';
import { extPath, isExt, useExternal } from './useExternal';
import { parseRemarks } from '../lib/kb/remarks';
import { parseFootnotes } from '../lib/kb/footnotes';
import { useTester } from './Tester';
import { EditorView } from '@codemirror/view';

interface Target extends PaneFocus {
  id: string;
  /** Открыто вложение этой заметки (id файла) — во вкладке просмотр файла (./FileView.tsx). */
  file?: string;
  /** Номер перехода: тот же адрес второй раз — снова к фрагменту. */
  n: number;
}
interface Tab {
  key: string;
  hist: Target[];
  pos: number;
}

const PAGE = 200;
/** Облачные заметки (notedocal) при открытом хранилище — отдельной папкой дерева. */
const CLOUD = 'c:облако';
/** Зеркало: сюда ложится записанное на телефоне без папки. */
const INBOX = 'Входящие';
/** Папка дерева «📄 Открытые файлы» — .md вне хранилища (./useExternal.ts). */
const EXTDIR = 'x:';
// ключ вкладки — неповторимый и после перезапуска: вкладки сохраняются (dk.tabs), а счётчик с нуля
// давал новой вкладке ключ сохранённой — открывалась и закрывалась не та
let seq = 0;
const newTab = (t: Target): Tab => ({ key: `t${Date.now().toString(36)}-${++seq}`, hist: [t], pos: 0 });

export default function DesktopApp() {
  return (
    <MenuHost>
      <Desktop />
    </MenuHost>
  );
}

function Desktop() {
  const [notes, setNotes, loaded] = useNotesStore();
  // страница в браузере живёт на одном адресе с notedocal: связи notedocal она не читает и не пишет
  const [relations, setRelations] = useLocalStorage<Relation[]>(native.web() ? 'vychitka.relations' : 'ndc.relations', []);
  const status = useBridgeSync(notes, setNotes, relations, setRelations, loaded);
  const actions = useListActions(setNotes);
  const relActions = useListActions(setRelations);

  // Хранилище-папка на компьютере (./useVault.ts) — основа; облако notedocal — рядом, папкой ☁.
  // Переименование заметки хранилища меняет её id — вкладки и раскрытые папки идут следом.
  const renamedRef = useRef<(from: string, to: string) => void>(() => {});
  const vault = useVault((a, b) => renamedRef.current(a, b));
  const [vaultErr, setVaultErr] = useState('');
  // ушли со статьи на вычитке, не решив все правки Claude: напоминание внизу (само уходит)
  const [remind, setRemind] = useState<{ id: string; title: string; left: number } | null>(null);
  useEffect(() => {
    if (!remind) return;
    const t = setTimeout(() => setRemind(null), 20000);
    return () => clearTimeout(t);
  }, [remind]);
  const fail = useCallback((e: unknown) => setVaultErr((e as Error).message), []);
  // .md вне хранилища, открытые из системы: правятся на месте
  const ext = useExternal((a, b) => renamedRef.current(a, b), setVaultErr);
  /** Правка по адресу: заметка хранилища — в свой файл, открытый файл — в него же, облачная — в notedocal. */
  const store = useMemo(
    () => ({
      update: (id: string, patch: Partial<Note>) =>
        inVault(id) ? void vault.update(id, patch).catch(fail) : isExt(id) ? void ext.update(id, patch).catch(fail) : actions.update(id, patch),
      // открытый файл «удалить» — только убрать из списка: сам файл лежит, где лежал
      remove: (id: string) => (inVault(id) ? void vault.remove(id).catch(fail) : isExt(id) ? ext.forget(id) : actions.remove(id)),
    }),
    [vault, ext, actions, fail],
  );
  // облачные копии заметок хранилища («📱 на телефон») в «Базе» не показываем: заметка есть файлом
  const cloudLive = useMemo(
    () => visible(notes).filter((n) => !n.vaultSync && !(vault.info && n.type === 'folder' && n.title === `🗄 ${vault.info.name}`)),
    [notes, vault.info],
  );
  const phone = usePhoneSync(vault, notes, setNotes, relations, relActions.add, relActions.remove, status === 'есть');
  /** Режим «📱» заметки хранилища: свой или папки. */
  const phoneOf = useCallback((n: Note) => (n.vault && !n.vault.mime ? phoneMode(n, phone.folders) : null), [phone.folders]);
  /** Значок в дереве. Зеркало: на телефоне всё, отмечать нечего — видно только исключения («💻»). */
  const phoneBadge = useCallback(
    (n: Note) => {
      if (!n.vault || n.vault.mime || n.type === 'folder') return null;
      const m = phoneMode(n, phone.folders);
      return phone.mirror ? (m ? null : ('off' as const)) : m;
    },
    [phone.folders, phone.mirror],
  );
  const live = useMemo(() => {
    const extPart = ext.notes.length
      ? [{ id: EXTDIR, title: '📄 Открытые файлы', body: '', type: 'folder' as const, date: null, createdAt: 0, updatedAt: 0 }, ...ext.notes]
      : [];
    return vault.info
      ? [...vault.notes, ...extPart, ...(native.web() ? [] : [{ id: CLOUD, title: '☁ notedocal', body: '', type: 'folder' as const, date: null, createdAt: 0, updatedAt: 0 }]), ...cloudLive]
      : [...extPart, ...cloudLive];
  }, [vault.info, vault.notes, cloudLive, ext.notes]);
  // Заметка с дочерними в хранилище — как в Obsidian: `А.md` и рядом папка `А/` с дочерними.
  // В дереве это один пункт — заметка, которая раскрывается; папку отдельно не показываем.
  const paired = useMemo(() => {
    const dirs = new Set(vault.notes.filter((n) => n.id.startsWith('d:')).map((n) => n.id));
    const noteOfDir = new Map<string, string>();
    for (const n of vault.notes) {
      if (!n.id.startsWith('v:')) continue;
      const d = 'd:' + pathOfId(n.id).replace(/\.md$/i, '');
      if (dirs.has(d)) noteOfDir.set(d, n.id);
    }
    return noteOfDir;
  }, [vault.notes]);
  const treeHide = useMemo(() => new Set(paired.keys()), [paired]);
  // связи для дерева: папки хранилища по путям, облачное — внутри ☁
  const treeRelations = useMemo(() => {
    const toExt: Relation[] = ext.notes.map((n) => ({ id: `xr:${n.id}`, from: EXTDIR, to: n.id, type: 'child', position: 0, createdAt: 0, updatedAt: 0 }));
    if (!vault.info) return [...toExt, ...relations];
    const hasParent = new Set(relations.filter((r) => !r.deleted && r.type === 'child').map((r) => r.to));
    const toCloud: Relation[] = cloudLive
      .filter((n) => !hasParent.has(n.id))
      .map((n) => ({ id: `cr:${n.id}`, from: CLOUD, to: n.id, type: 'child', position: 0, createdAt: 0, updatedAt: 0 }));
    // дочерние папки `А/` — под заметкой `А.md`
    const vaultRel = vault.relations
      .filter((r) => !paired.has(r.to))
      .map((r) => (paired.has(r.from) ? { ...r, from: paired.get(r.from)! } : r));
    return [...vaultRel, ...toExt, ...toCloud, ...relations];
  }, [vault.info, vault.relations, relations, cloudLive, ext.notes, paired]);
  const index = useMemo(() => buildIndex(live), [live]);
  useEffect(() => {
    const t = setTimeout(() => void persistParse(), 2000);
    return () => clearTimeout(t);
  }, [index]);
  // Рабочее и служебное (src/lib/kb/scope.ts): хозяйство — здоровье, документы, контакты —
  // в списке, поиске и тегах не видно, пока не включено «показать служебное»
  const [hiddenFolders, setHiddenFolders] = useLocalStorage<string[]>('dk.hiddenFolders', SERVICE_FOLDERS);
  const [showAll, setShowAll] = useLocalStorage<boolean>('dk.showAll', false);
  const folders = useMemo(() => folderTitles(treeRelations, index.byId), [treeRelations, index]);
  const scope = useMemo(() => {
    const why = new Map<string, ScopeWhy>();
    for (const n of live) {
      // своё, из хранилища, — всегда рабочее (кроме спрятанного отметкой)
      if (inVault(n.id) || n.id === CLOUD || n.id.startsWith(EXTDIR)) why.set(n.id, { shown: n.inBase !== false, why: n.inBase === false ? 'отметка' : '' });
      else why.set(n.id, scopeOf(n, folders.get(n.id), hiddenFolders));
    }
    return why;
  }, [live, folders, hiddenFolders]);
  const shown = useMemo(() => new Set([...scope].filter(([, w]) => w.shown).map(([id]) => id)), [scope]);
  // папки верхнего уровня — их можно прятать и показывать
  const topFolders = useMemo(() => {
    const hasParent = new Set(relations.filter((r) => !r.deleted && r.type === 'child').map((r) => r.to));
    return cloudLive.filter((n) => n.type === 'folder' && !hasParent.has(n.id)).map((n) => n.title).filter(Boolean).sort();
  }, [cloudLive, relations]);

  const isService = useCallback(
    (fid: string) => {
      if (inVault(fid) || fid === CLOUD || fid === EXTDIR) return false;
      const hidden = new Set(hiddenFolders.map((x) => x.trim().toLowerCase()));
      return [index.byId.get(fid)?.title ?? '', ...(folders.get(fid) ?? [])].some((t) => hidden.has(t.trim().toLowerCase()));
    },
    [index, folders, hiddenFolders],
  );
  /** Для дерева. Зеркало: рабочее лежит файлами, «☁ notedocal» и его папки показываются, только
   *  пока в них есть неразложенная рабочая заметка (или включено «показать служебное»). */
  const treeService = useCallback(
    (fid: string) => (phone.mirror && !inVault(fid) && fid !== EXTDIR ? true : isService(fid)),
    [phone.mirror, isService],
  );
  const [open, setOpen] = useLocalStorage<string[]>('dk.open', []);
  // выбранные в дереве (Ctrl+щелчок, Shift+щелчок): id → папка, где пункт показан
  const [treeSel, setTreeSel] = useState<Map<string, string | null>>(new Map());

  // Отбор по тегам — во вкладке «Теги» справа; отобранное — слева вместо дерева
  const cards = useMemo(() => tagCards(live), [live]);
  const [sel, setSel] = useState<Selection>(new Map());
  const facets = useMemo(() => computeFacets(index, cards, sel, showAll ? undefined : shown), [index, cards, sel, showAll, shown]);
  // правая панель — вкладками (как в «Вычитке»): действия, замечания, сноски — открытой заметки
  // (их рисует NotePane), «заметка» — оглавление и связи, «теги» — отбор по всей базе
  type Rail = 'tools' | 'remarks' | 'foot' | 'comments' | 'links' | 'note' | 'tags';
  const [railSaved, setRightTab] = useLocalStorage<Rail>('dk.rail', 'tools');
  // вычитка в браузере: вкладок комментариев, ссылок и тегов нет — запомненная из личной базы не открывается
  const rightTab: Rail = native.reviewOnly() && (railSaved === 'comments' || railSaved === 'links' || railSaved === 'tags') ? 'tools' : railSaved;
  // панели прячутся: слева дерево, справа инструменты; «Фокус» — обе разом, остаётся текст
  const [sideShut, setSideShut] = useLocalStorage<boolean>('dk.sideShut', false);
  const [railShut, setRailShut] = useLocalStorage<boolean>('dk.railShut', false);
  const focusOn = sideShut && railShut;
  const toggleFocus = () => {
    setSideShut(!focusOn);
    setRailShut(!focusOn);
  };
  const openRail = (tab: Rail) => {
    setRightTab(tab);
    setRailShut(false);
  };

  // --- вкладки ---
  const [tabs, setTabs] = useLocalStorage<Tab[]>('dk.tabs', []);
  const [active, setActive] = useLocalStorage<string>('dk.active', '');
  // сохранённые до 13.11.2026 могли повторять ключ — развести
  useEffect(() => {
    const seen = new Set<string>();
    if (!tabs.some((t) => seen.has(t.key) || !seen.add(t.key))) return;
    const keys = new Set<string>();
    setTabs((l) => l.map((t) => (keys.has(t.key) ? { ...t, key: newTab(t.hist[0]).key } : (keys.add(t.key), t))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // «рядом» (21.11.2026): вторая заметка справа — любая с любой (статья и её вариация). У каждой —
  // своя вкладка; cur — та, где сейчас работают (в ней переходы, к ней правая панель)
  const [split, setSplit] = useLocalStorage<string>('dk.split', '');
  const [sideFocus, setSideFocus] = useState(false);
  // как в Obsidian: вторая заметка справа или снизу
  const [splitDown, setSplitDown] = useLocalStorage<boolean>('dk.splitDown', false);
  // ширина панелей и граница «рядом» — тянутся мышью (21.11.2026), двойной щелчок — как было
  const [leftW, setLeftW] = useLocalStorage<number>('dk.leftW', 300);
  const [rightW, setRightW] = useLocalStorage<number>('dk.rightW', 300);
  const [ratioSide, setRatioSide] = useLocalStorage<number>('dk.splitRatio', 0.5);
  const [ratioDown, setRatioDown] = useLocalStorage<number>('dk.splitRatioDown', 0.5);
  const splitRatio = splitDown ? ratioDown : ratioSide;
  const setSplitRatio = splitDown ? setRatioDown : setRatioSide;
  const pagesRef = useRef<HTMLDivElement>(null);
  const drag = (e: React.PointerEvent, axis: 'x' | 'y', set: (ev: PointerEvent) => void) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const cls = axis === 'x' ? 'dk-dragging' : 'dk-dragging-y';
    const up = () => {
      window.removeEventListener('pointermove', set);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove(cls);
    };
    document.body.classList.add(cls);
    window.addEventListener('pointermove', set);
    window.addEventListener('pointerup', up);
  };
  const clampPanel = (w: number) => Math.round(Math.min(Math.max(w, 160), Math.max(200, window.innerWidth * 0.45)));
  const dragLeft = (e: React.PointerEvent) => drag(e, 'x', (ev) => setLeftW(clampPanel(ev.clientX)));
  const dragRight = (e: React.PointerEvent) => drag(e, 'x', (ev) => setRightW(clampPanel(window.innerWidth - ev.clientX)));
  const dragPages = (e: React.PointerEvent) => {
    const box = pagesRef.current?.getBoundingClientRect();
    if (!box) return;
    const down = splitDown;
    drag(e, down ? 'y' : 'x', (ev) => {
      const r = down ? (ev.clientY - box.top) / box.height : (ev.clientX - box.left) / box.width;
      setSplitRatio(Math.min(0.85, Math.max(0.15, Math.round(r * 200) / 200)));
    });
  };
  const mainTab = tabs.find((t) => t.key === active) ?? tabs[0];
  const sideTab = split && split !== mainTab?.key ? tabs.find((t) => t.key === split) : undefined;
  // статья, о которой напоминание, снова на экране — напоминание ни к чему
  const remindShown = !!remind && [mainTab, sideTab].some((t) => t?.hist[t.pos]?.id === remind.id);
  useEffect(() => {
    if (remindShown) setRemind(null);
  }, [remindShown]);
  const cur = sideFocus && sideTab ? sideTab : mainTab;
  const target = cur?.hist[cur.pos];

  /** Открыть: в текущей вкладке (с историей) или в новой. */
  const go = useCallback(
    (t: Omit<Target, 'n'>, inNew = false) => {
      const tt = { ...t, n: ++seq };
      // новая вкладка — ключ заранее, не внутри обновления списка (оно может выполниться дважды)
      if (inNew || !tabs.length) {
        const tab = newTab(tt);
        setTabs((list) => [...list, tab]);
        if (sideFocus && split) setSplit(tab.key);
        else setActive(tab.key);
        return;
      }
      setTabs((list) => {
        const c = list.find((x) => x.key === cur?.key) ?? list[0];
        if (!c) return [...list, newTab(tt)];
        return list.map((x) => (x.key === c.key ? { ...x, hist: [...x.hist.slice(0, x.pos + 1), tt].slice(-50), pos: Math.min(x.pos + 1, 49) } : x));
      });
    },
    [cur?.key, tabs.length, sideFocus, split, setTabs, setActive, setSplit],
  );
  const stepTab = (key: string | undefined, d: number) =>
    key && setTabs((list) => list.map((x) => (x.key === key ? { ...x, pos: Math.max(0, Math.min(x.hist.length - 1, x.pos + d)) } : x)));
  const step = (d: number) => stepTab(cur?.key, d);
  const closeTab = (key: string) => {
    if (key === sideTab?.key) {
      setSplit('');
      setSideFocus(false);
      setTabs(tabs.filter((t) => t.key !== key));
      return;
    }
    const i = tabs.findIndex((t) => t.key === key);
    const rest = tabs.filter((t) => t.key !== key);
    setTabs(rest);
    if (key === mainTab?.key) setActive(rest.filter((t) => t.key !== split)[Math.max(0, i - 1)]?.key ?? rest.find((t) => t.key !== split)?.key ?? '');
  };
  /** Щелчок по вкладке: показать её там, где работают; уже открыта в другой половине — перейти туда. */
  const showTab = (key: string) => {
    if (sideTab && key === sideTab.key) return setSideFocus(true);
    if (key === mainTab?.key) return setSideFocus(false);
    if (sideFocus && sideTab) setSplit(key);
    else setActive(key);
  };
  /** Открыть заметку рядом (справа). Уже открыта во вкладке — её и поставить рядом. */
  const openBeside = useCallback(
    (id: string) => {
      const have = tabs.find((t) => t.hist[t.pos]?.id === id && t.key !== mainTab?.key);
      if (have) {
        setSplit(have.key);
      } else {
        const tab = newTab({ id, n: ++seq });
        setTabs((list) => [...list, tab]);
        setSplit(tab.key);
      }
      setSideFocus(true);
    },
    [tabs, mainTab?.key, setTabs, setSplit],
  );
  const closeSplit = () => {
    setSplit('');
    setSideFocus(false);
  };
  /** Поменять местами: заметка «рядом» — в основную половину, основная — рядом. */
  const swapSplit = () => {
    if (!sideTab || !mainTab) return;
    setActive(sideTab.key);
    setSplit(mainTab.key);
    setSideFocus(!sideFocus);
  };

  // --- окна: сослаться, комментарий, набор; выбор слов в другой заметке ---
  const [dialog, setDialog] = useState<
    | { kind: 'link'; fromId?: string; resolve: (t: KbPicked | null) => void }
    | { kind: 'comment'; frag: KbFragment }
    | { kind: 'set'; frag: KbFragment }
    | null
  >(null);
  const [picking, setPicking] = useState<{ tab: string; id: string; resolve: (t: KbPicked | null) => void } | null>(null);

  const kb = useMemo<KbApi>(
    () => ({
      index,
      open: (t) => {
        let id = t.id;
        if (!id && t.name) {
          id = index.byName.get(t.name.trim().toLowerCase())?.[0]?.id;
          if (!id) {
            if (native.reviewOnly()) return setVaultErr(`Заметки «${t.name}» нет`); // вычитка в браузере: заметки не создают
            if (!confirm(`Заметки «${t.name}» нет. Создать?`)) return;
            if (vault.info) {
              void vault.create('', { title: t.name.trim() }).then((nid) => go({ id: nid })).catch(fail);
              return;
            }
            const now = Date.now();
            id = uid();
            actions.add({ id, title: t.name.trim(), body: '', type: 'note', date: null, createdAt: now, updatedAt: now });
          }
        }
        if (id) go({ id, anchor: t.anchor, heading: t.heading });
      },
      renamed: (id, oldTitle, newTitle) => {
        const patches = planRename(index, id, oldTitle, newTitle);
        if (!patches.length) return;
        for (const p of patches) store.update(p.id, { ...(p.body !== undefined ? { body: p.body } : {}), ...(p.props ? { props: p.props } : {}) });
      },
      pickLink: (fromId) => new Promise((resolve) => setDialog({ kind: 'link', fromId, resolve })),
      picking: !!picking,
      pickHere: (f) => {
        if (!picking) return;
        picking.resolve({ id: f.noteId, title: f.title, anchor: f.anchor });
        // вкладку, открытую для выбора, закрыть — вернуться туда, где ставили ссылку
        setTabs((list) => list.filter((t) => t.key !== picking.tab));
        setActive((a) => (a === picking.tab ? '' : a));
        setPicking(null);
      },
      comment: (frag) => setDialog({ kind: 'comment', frag }),
      addToSet: (frag) => setDialog({ kind: 'set', frag }),
      renameTag: (oldTag, newTag) => {
        const patches = planTagRename(live, oldTag, newTag);
        if (!patches.length) return 0;
        if (!confirm(`Переписать тег «${oldTag}» → «${newTag}» в заметках: ${patches.length}?`)) return 0;
        for (const p of patches) {
          const { id, ...rest } = p;
          store.update(id, rest);
        }
        return patches.length;
      },
      openTag: (tag) => {
        setSel(toggleTag(new Map(), normTag(tag)));
        setRightTab('tags');
      },
      updateNote: (id, patch) => store.update(id, patch),
      removeNote: (id) => store.remove(id),
    }),
    [index, actions, store, vault, fail, picking, live, go, setTabs, setActive, setRightTab],
  );

  function freeTitle(base: string) {
    let t = base;
    for (let i = 2; index.byName.has(t.toLowerCase()); i++) t = `${base} (${i})`;
    return t;
  }
  /** Окно комментария или набора закрыли, ничего не сохранив: метку, поставленную ради него, снять. */
  function closeEmpty(frag: KbFragment) {
    frag.cancel?.();
    setDialog(null);
  }
  function saveComment(frag: KbFragment, text: string) {
    const now = Date.now();
    // комментарий к заметке хранилища — файлом рядом с ней
    if (vault.info && inVault(frag.noteId)) {
      void vault
        .create(dirName(pathOfId(frag.noteId)), {
          type: 'comment',
          title: freeTitle(`Комментарий — ${frag.excerpt}`.replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80)),
          body: text,
          props: { к: [linkText({ title: frag.title, anchor: frag.anchor })] },
        })
        .catch(fail);
      setDialog(null);
      return;
    }
    actions.add({
      id: uid(),
      type: 'comment',
      title: freeTitle(`Комментарий: ${frag.excerpt}`),
      body: text,
      props: { к: [linkText({ title: frag.title, anchor: frag.anchor })] },
      date: null,
      createdAt: now,
      updatedAt: now,
    });
    setDialog(null);
  }
  function addToSet(frag: KbFragment, setId: string | null, title: string) {
    const embed = '!' + linkText({ title: frag.title, anchor: frag.anchor });
    const now = Date.now();
    if (setId) {
      const b = (index.byId.get(setId)?.body ?? '').trimEnd();
      store.update(setId, { body: (b ? b + '\n\n' : '') + embed });
    } else if (vault.info && inVault(frag.noteId)) {
      void vault.create(dirName(pathOfId(frag.noteId)), { type: 'set', title: freeTitle(title), body: embed }).catch(fail);
    } else {
      actions.add({ id: uid(), type: 'set', title: freeTitle(title), body: embed, date: null, createdAt: now, updatedAt: now });
    }
    setDialog(null);
  }
  /** Положить в папку (null — никуда). */
  function linkTo(parent: string | null, id: string, now: number) {
    if (!parent) return;
    relActions.add({ id: uid(), from: parent, to: id, type: 'child', position: 0, createdAt: now, updatedAt: now });
    setOpenFolder(parent);
  }
  /** Раскрыть папку в дереве (новое в ней должно быть видно). */
  const setOpenFolder = (id: string) => setOpen((o) => (o.includes(id) ? o : [...o, id]));
  function createNote(inNew = false, parent: string | null = null) {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    // в хранилище: в корень или в его папку; в облако — в папку ☁ и её подпапки
    if (vault.info && (parent === null || parent.startsWith('d:') || parent.startsWith('v:'))) {
      void vault
        .create(parent ? dirFor(parent) : '', {})
        .then((id) => {
          madeHere.current.add(id);
          if (parent) setOpenFolder(parent);
          go({ id }, inNew);
          setTimeout(() => document.querySelector<HTMLInputElement>('.dk-title')?.select(), 80);
        })
        .catch(fail);
      return;
    }
    if (parent === CLOUD) parent = null;
    const now = Date.now();
    const id = uid();
    actions.add({ id, title: '', body: '', type: 'note', date: null, createdAt: now, updatedAt: now });
    madeHere.current.add(id);
    linkTo(parent, id, now);
    go({ id }, inNew);
    setTimeout(() => document.querySelector<HTMLInputElement>('.dk-title')?.focus(), 50);
  }
  function createFolder(parent: string | null) {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    const name = prompt('Название папки')?.trim();
    if (!name) return;
    if (vault.info && (parent === null || parent.startsWith('d:'))) {
      void vault.mkdir(parent ? pathOfId(parent) : '', name).catch(fail);
      if (parent) setOpenFolder(parent);
      return;
    }
    if (parent === CLOUD) parent = null;
    const now = Date.now();
    const id = uid();
    actions.add({ id, title: name, body: '', type: 'folder', date: null, createdAt: now, updatedAt: now });
    linkTo(parent, id, now);
  }
  /** Перенести заметку или папку из папки from в to (null — корень). */
  /** Папка хранилища, куда класть «внутрь» пункта: папка — она сама, заметка `А.md` — `А/`. */
  function dirFor(id: string): string {
    if (id.startsWith('d:')) return pathOfId(id);
    if (id.startsWith('v:')) return pathOfId(id).replace(/\.md$/i, '');
    return '';
  }
  /** Дочерние пункта в дереве (у заметки хранилища — содержимое её папки `А/`). */
  function kidsOf(id: string): string[] {
    return treeRelations.filter((r) => !r.deleted && r.type === 'child' && r.from === id).map((r) => r.to);
  }
  /** Удалить заметку. Есть дочерние — спросить: вместе с ними или поднять их на уровень выше.
   *  asked — «удалить саму заметку?» уже спросили. false — передумали. */
  async function removeNote(id: string, asked = false): Promise<boolean> {
    if (native.reviewOnly()) return false; // вычитка в браузере: заметки не удаляют
    const n = index.byId.get(id);
    const title = n?.title || 'Без названия';
    const kids = kidsOf(id);
    if (!kids.length) {
      if (!asked && !confirm(`Удалить «${title}»?${inVault(id) ? ' (в корзину хранилища)' : ''}`)) return false;
      store.remove(id);
      return true;
    }
    const all = confirm(`У «${title}» есть дочерние (${kids.length}). Удалить их вместе с ней?\n\nОК — удалить всё${inVault(id) ? ' (в корзину хранилища)' : ''}.\nОтмена — другой вариант.`);
    const up = !all && confirm(`Тогда поднять дочерние (${kids.length}) на уровень выше, а удалить только «${title}»?`);
    if (!all && !up) return false;
    const parent = parentOf(id);
    if (id.startsWith('v:')) {
      const dir = 'd:' + dirFor(id);
      try {
        if (up) for (const k of kids) await vault.move(k, dirName(pathOfId(id)));
        else await vault.remove(dir);
        await vault.remove(id);
      } catch (e) {
        fail(e);
        return false;
      }
      return true;
    }
    // облако: дочерние — связями
    const live = relations.filter((r) => !r.deleted && r.type === 'child');
    if (up) {
      for (const k of kids) move(k, id, parent && parent !== CLOUD ? parent : null);
    } else {
      const stack = [...kids];
      const seen = new Set<string>([id]);
      while (stack.length) {
        const x = stack.pop()!;
        if (seen.has(x)) continue;
        seen.add(x);
        stack.push(...live.filter((r) => r.from === x).map((r) => r.to));
        actions.remove(x);
      }
    }
    for (const r of live) if (r.from === id || r.to === id) relActions.remove(r.id);
    actions.remove(id);
    return true;
  }
  /** Родитель пункта в дереве (null — корень). */
  function parentOf(id: string): string | null {
    return treeRelations.find((r) => !r.deleted && r.type === 'child' && r.to === id)?.from ?? null;
  }
  function move(id: string, from: string | null, to: string | null): Promise<void> | void {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    if (from === to) return;
    // куда в хранилище: в папку, в корень или под заметку (её папка дочерних)
    const intoVault = to === null || to.startsWith('d:') || to.startsWith('v:');
    if (isExt(id)) {
      if (vault.info && intoVault) void extToVault(id, to ? dirFor(to) : '');
      else setVaultErr('Открытый файл можно переложить только в хранилище');
      return;
    }
    if (inVault(id)) {
      if (intoVault) {
        if (to === id) return;
        if (to) setOpenFolder(to);
        return vault.move(id, to ? dirFor(to) : '').then(() => {}, fail);
      } else setVaultErr(phone.mirror ? 'Заметка уже и на телефоне: там те же папки, что здесь' : 'Из хранилища на телефон — отметкой 📱 в шапке заметки или в меню папки, не перетаскиванием');
      return;
    }
    // облачную — в хранилище (в папку или под заметку): забрать (и оставить на телефоне)
    if (to !== null && (to.startsWith('d:') || to.startsWith('v:'))) {
      const dir = dirFor(to);
      if (to.startsWith('v:')) setOpenFolder(to);
      return takeToVault([id], () => dir, true);
    }
    if (from === CLOUD) from = null;
    if (to === CLOUD) to = null;
    if (from === to || id === CLOUD) return;
    const live = relations.filter((r) => !r.deleted && r.type === 'child');
    // папку нельзя положить в саму себя или в свою подпапку
    if (to) {
      const up = new Map<string, string[]>();
      for (const r of live) up.set(r.to, [...(up.get(r.to) ?? []), r.from]);
      const stack = [to];
      const seen = new Set<string>();
      while (stack.length) {
        const x = stack.pop()!;
        if (x === id) return;
        if (seen.has(x)) continue;
        seen.add(x);
        stack.push(...(up.get(x) ?? []));
      }
    }
    const old = from ? live.find((r) => r.from === from && r.to === id) : undefined;
    if (old) relActions.remove(old.id);
    if (to && !live.some((r) => r.from === to && r.to === id)) linkTo(to, id, Date.now());
  }

  const indexRef = useRef(index);
  indexRef.current = index;
  const storeRef = useRef(store);
  storeRef.current = store;
  // переименовали файл хранилища — id другой: вкладки и раскрытые папки — следом
  renamedRef.current = (from, to) => {
    // открытая заметка сменила id (переименовали, папка стала заметкой) — редактор откроется
    // заново; печатали в нём — вернуть курсор на место, иначе следующие буквы уходят в никуда
    const dom = from === target?.id ? document.querySelector<HTMLElement>('.dk-page .cm-editor') : null;
    const view = dom && dom.contains(document.activeElement) ? EditorView.findFromDOM(dom) : null;
    const head = view?.state.selection.main.head;
    setTabs((list) => list.map((t) => ({ ...t, hist: t.hist.map((h) => (h.id === from ? { ...h, id: to } : h)) })));
    setOpen((o) => o.map((x) => (x === from ? to : x)));
    if (head !== undefined) {
      setTimeout(() => {
        const d = document.querySelector<HTMLElement>('.dk-page .cm-editor');
        const v = d && EditorView.findFromDOM(d);
        if (!v || document.activeElement?.closest('input, textarea')) return;
        v.focus();
        v.dispatch({ selection: { anchor: Math.min(head, v.state.doc.length) } });
      }, 60);
    }
  };

  // --- быстрые заметки: ★ и кнопка на микрофоне (команды окна, ./native.ts) ---
  const [recordNew, setRecordNew] = useState<string | null>(null);
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  /** Новая заметка в папке «Быстрые заметки» (нет такой — завести). */
  function quickNote(record: boolean) {
    // быстрые заметки — в облаке: их видит телефон и обрабатывает окно (заказы)
    const folder = cloudLive.find((n) => n.type === 'folder' && n.title.trim().toLowerCase() === 'быстрые заметки');
    const now = Date.now();
    let fid = folder?.id ?? null;
    if (!fid) {
      fid = uid();
      actions.add({ id: fid, title: 'Быстрые заметки', body: '', type: 'folder', date: null, createdAt: now, updatedAt: now });
    }
    const id = uid();
    actions.add({ id, title: '', body: '', type: 'note', date: null, createdAt: now, updatedAt: now });
    madeHere.current.add(id);
    linkTo(fid, id, now);
    if (record) {
      setRecordNew(id);
      setTimeout(() => setRecordNew(null), 1000); // только при первом открытии
    }
    go({ id });
    if (!record) setTimeout(() => document.querySelector<HTMLElement>('.dk-page .cm-content')?.focus(), 80);
  }
  const quickRef = useRef(quickNote);
  quickRef.current = quickNote;

  // --- .md из системы («Открыть с помощью → База знаний») ---
  const openExtRef = useRef<(files: ExtOpen[]) => void>(() => {});
  openExtRef.current = (files) => {
    for (const f of files) {
      // лежит в хранилище — открыть как обычную заметку
      if (f.vault) go({ id: 'v:' + f.vault }, true);
      else
        void ext
          .open(f.path)
          .then((id) => {
            setOpenFolder(EXTDIR); // «📄 Открытые файлы» в дереве — раскрыть: видно, что открыто
            go({ id }, true);
          })
          .catch(fail);
    }
  };
  useEffect(() => extApi.onOpen((files) => openExtRef.current(files)), []);
  /** «Открыть файл…»: .md с диска — правится на месте, в хранилище не переносится. */
  const openFiles = () => {
    if (native.web()) return; // в браузере файлов с диска нет
    if (!extApi.canChoose()) return setVaultErr('Открыть файл из программы можно после её перезапуска. Пока — правой кнопкой по файлу в проводнике → «Открыть с помощью» → «База знаний»');
    void extApi.choose().then((files) => files.length && openExtRef.current(files));
  };
  const openFilesRef = useRef(openFiles);
  openFilesRef.current = openFiles;
  /** Полный путь файла или папки на диске; null — заметка в облаке, файла нет. */
  const absOf = (id: string): string | null =>
    isExt(id) ? extPath(id) : inVault(id) && vault.info ? `${vault.info.path}/${pathOfId(id)}`.replace(/\/$/, '') : null;
  /** Пункты меню «где этот файл»: показать в проводнике, скопировать путь. */
  const fileItems = (id: string): MenuItem[] => {
    const abs = absOf(id);
    if (!abs || native.web()) return []; // в браузере файлов на диске нет
    return [
      { label: 'Показать в папке', icon: '📂', run: () => extApi.reveal(abs) },
      {
        label: 'Скопировать путь',
        icon: '⧉',
        run: () => {
          copyText(abs);
          setVaultErr(`Путь скопирован: ${abs}`);
        },
      },
    ];
  };
  /** Открытый файл — в хранилище (файл переезжает), дальше это обычная заметка хранилища. */
  async function extToVault(id: string, dir: string) {
    try {
      const { path } = await extApi.move(extPath(id), dir);
      await vault.refresh();
      ext.dropped(id);
      renamedRef.current(id, 'v:' + path);
      setVaultErr(`Переложено в хранилище: ${path}`);
    } catch (e) {
      fail(e);
    }
  }
  const noteRef = useRef<string | undefined>(undefined);
  useEffect(
    () =>
      native.onCommand((op) => {
        if (op === 'quick') quickRef.current(false);
        // запись: открыта заметка — в неё с места курсора, нет — новая быстрая и сразу запись
        else if (op === 'record') {
          if (noteRef.current) window.dispatchEvent(new Event('dk-record'));
          else quickRef.current(true);
        }
      }),
    [],
  );

  // ушли с заметки посреди диктовки: дораспознанное — в её текст, на место метки
  const leftVoice = useRef(new Map<string, string>());
  useEffect(
    () =>
      native.onVoice((e) => {
        if (e.event !== 'text' && e.event !== 'done') return;
        const nid = leftVoice.current.get(e.id);
        if (!nid) return;
        const mark = `%%🎤:${e.id}%%`;
        const n = indexRef.current.byId.get(nid);
        if (n?.body?.includes(mark)) {
          const body =
            e.event === 'text' ? n.body.replace(mark, `${e.text ? e.text + ' ' : ''}${mark}`) : n.body.replace(` ${mark}`, '').replace(mark, '');
          storeRef.current.update(nid, { body });
        }
        if (e.event === 'done') leftVoice.current.delete(e.id);
      }),
    [],
  );

  // пустая новая заметка, с которой ушли, не нужна: ★ без единого слова не оставляет мусора
  const madeHere = useRef(new Set<string>());
  const prevNote = useRef<string | undefined>(undefined);

  // --- забрать облачные заметки в хранилище ---
  /** Папки над облачной заметкой (от верхней к ближайшей) — их названия. */
  function cloudTitles(id: string): string[] {
    const parts: string[] = [];
    const seen = new Set<string>();
    for (let cur = id; ; ) {
      const r = relations.find((x) => !x.deleted && x.type === 'child' && x.to === cur && index.byId.has(x.from));
      if (!r || seen.has(r.from)) break;
      seen.add(r.from);
      parts.unshift(index.byId.get(r.from)?.title || 'Без названия');
      cur = r.from;
    }
    return parts;
  }
  /** Куда в хранилище ляжет облачная заметка. Зеркало: в папку с тем же названием, что на телефоне
   *  (уже есть такая — в неё), без папки — во «Входящие». Иначе — путь по папкам облака как есть. */
  function cloudPath(id: string): string {
    const titles = cloudTitles(id);
    if (!phone.mirror) return titles.map((t) => t.replace(/[\\/:*?"<>|]/g, ' ').trim()).join('/');
    if (!titles.length) return INBOX;
    const dirs = vault.notes.filter((n) => n.id.startsWith('d:')).map((n) => pathOfId(n.id));
    const mds = vault.notes.filter((n) => n.id.startsWith('v:')).map((n) => pathOfId(n.id));
    return vaultDirFor(titles, dirs, mds);
  }
  /** Облачные заметки — файлами в хранилище. Вложения — скачиваются в `_файлы/` и встают
   *  в текст `![[имя]]`. keep: облачная заметка становится «📱» копией (телефон её видит) —
   *  иначе она и её файлы убираются из облака. */
  async function takeToVault(ids: string[], dirOf: (n: Note) => string, keep: boolean, auto = false) {
    if (!vault.info) return setVaultErr('Сначала выберите хранилище (🗄 вверху слева)');
    const list = ids.map((id) => index.byId.get(id)).filter((n): n is Note => !!n && !inVault(n.id) && n.type !== 'folder');
    let done = 0;
    const failed: string[] = [];
    for (const n of list) {
      if (!auto) setVaultErr(`Забираю в хранилище: ${++done} из ${list.length} — ${n.title || 'Без названия'}`);
      const embeds: string[] = [];
      const atts = (n.attachments ?? []).filter((a) => !a.local && a.path);
      const marked: Attachment[] = [];
      for (const a of atts) {
        const r = await vaultApi.download(a.path, a.name);
        const rel = r.paths?.[0];
        if (rel) {
          const name = rel.slice(rel.lastIndexOf('/') + 1);
          embeds.push(`![[${name}]]`);
          marked.push({ ...a, vaultFile: name });
        } else marked.push(a);
      }
      // файл, который лежит на этом компьютере (в облаке от него только название), — строкой с путём
      for (const a of n.attachments ?? []) if (a.local && !a.vaultFile && a.path) embeds.push(`📎 На компьютере: \`${a.path}\``);
      const b = (n.body ?? '').trimEnd();
      const body = embeds.length ? `${b}${b ? '\n\n' : ''}${embeds.join('\n')}\n` : n.body ?? '';
      const mode: PhoneMode = marked.some((a) => a.vaultFile) ? 'files' : 'text';
      const dir = dirOf(n);
      // отметка «на телефон» в заголовке файла — только если папка сама туда не ведёт
      const inherit = phoneMode({ ...n, toPhone: undefined, vault: { path: `${dir ? dir + '/' : ''}x.md` } }, phone.folders);
      try {
        const vid = await vault.create(dir, {
          title: n.title || 'Без названия',
          body,
          tags: n.tags,
          props: n.props,
          aliases: n.aliases,
          type: n.type && n.type !== 'note' ? n.type : undefined,
          versions: n.versions,
          currentVersion: n.currentVersion,
          lang: n.lang,
          ...(keep ? { ...(inherit === mode ? {} : { toPhone: mode }), cloud: n.id } : {}),
        });
        if (keep) {
          // облачная — теперь копия: сверка возьмёт новое время файла за точку отсчёта
          const t = Date.now();
          // зеркало: запомнить, в какой папке телефона она лежит, — от этого считается, кто её переложил
          const sync: VaultSync = { vault: vault.info.path, path: pathOfId(vid), at: -1, cloudAt: t, mode, ...(phone.mirror ? { dir: pathKey(cloudTitles(n.id)) } : {}) };
          setNotes((l) => l.map((x) => (x.id === n.id ? { ...x, attachments: [...marked, ...(x.attachments ?? []).filter((a) => a.local)], vaultSync: sync, updatedAt: t } : x)));
        } else if (marked.every((a) => a.vaultFile)) {
          for (const a of atts) sendBridge({ op: 'rmfile', path: a.path });
          actions.remove(n.id);
        } else {
          // какой-то файл не скачался — облачную заметку с её файлами не трогаем
          failed.push(n.title || 'Без названия');
        }
      } catch (e) {
        setVaultErr(`«${n.title}» не забрана: ${(e as Error).message}`);
        return;
      }
    }
    await vault.refresh().catch(() => {});
    if (failed.length) return setVaultErr(`Не все файлы скачались — в облаке оставлены как были: ${failed.join(', ')}`);
    if (auto) {
      // пришло с телефона — сказать, куда легло, и убрать строку самой
      const text = list.length === 1 ? `📱 С телефона: «${list[0].title || 'Без названия'}» — в папке «${dirOf(list[0]) || 'корень'}»` : `📱 С телефона пришло заметок: ${list.length} — разложены по папкам`;
      if (!list.length) return;
      setVaultErr(text);
      setTimeout(() => setVaultErr((cur) => (cur === text ? '' : cur)), 20_000);
      return;
    }
    setVaultErr(list.length ?`Забрано в хранилище: ${list.length}${keep ? ' — на телефоне остаются (📱)' : ' — из облака убраны'}` : '');
  }
  // --- зеркало: новое с телефона (и от секретаря) само становится файлом в своей папке ---
  const taking = useRef(false);
  const tried = useRef(new Set<string>());
  const [inboxTick, setInboxTick] = useState(0);
  useEffect(() => {
    if (!phone.mirror || !phone.ready || taking.current) return;
    // открытую во вкладке не трогаем: её сейчас читают или правят здесь
    const opened = new Set(tabs.map((t) => t.hist[t.pos]?.id));
    const fresh = cloudLive.filter((n) => scope.get(n.id)?.shown && !tried.current.has(n.id) && !opened.has(n.id));
    const { take, wait } = inboxOf(fresh, Date.now());
    if (take.length) {
      taking.current = true;
      for (const n of take) tried.current.add(n.id);
      void takeToVault(take.map((n) => n.id), (x) => cloudPath(x.id), true, true).finally(() => {
        taking.current = false;
        setInboxTick((x) => x + 1);
      });
      return;
    }
    if (wait === null) return;
    const t = setTimeout(() => setInboxTick((x) => x + 1), wait + 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone.mirror, phone.ready, cloudLive, scope, tabs, inboxTick]);
  /** Все заметки облачной папки (с подпапками) — с путями от неё. */
  function cloudFolderNotes(fid: string): string[] {
    const out: string[] = [];
    const walk = (id: string, seen: Set<string>) => {
      for (const r of relations) {
        if (r.deleted || r.type !== 'child' || r.from !== id || seen.has(r.to)) continue;
        const n = index.byId.get(r.to);
        if (!n) continue;
        if (n.type === 'folder') walk(n.id, new Set([...seen, n.id]));
        else if (scope.get(n.id)?.shown || showAll) out.push(n.id);
      }
    };
    walk(fid, new Set([fid]));
    return out;
  }

  // --- меню по правой кнопке (./Menu.tsx) ---
  const menu = useMenu();
  /** Скопировать текст: буфер обмена, а нет доступа — через выделение. */
  const copyText = (text: string) =>
    void navigator.clipboard?.writeText(text).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    });
  function renameNote(id: string) {
    const n = index.byId.get(id);
    if (!n) return;
    const t = prompt('Новое название', n.title)?.trim();
    if (!t || t === n.title) return;
    if (n.title) kb.renamed(id, n.title, t);
    store.update(id, { title: t });
  }
  /** Куда переложить: все видимые папки с путём. */
  function moveMenu(at: { clientX: number; clientY: number }, id: string, from: string | null) {
    // файлу (из хранилища или открытому с диска) — только папки хранилища; облачной — только облачные
    const onDisk = inVault(id) || isExt(id);
    const list = live
      .filter((n) => n.type === 'folder' && n.id !== id && n.id !== EXTDIR && (showAll || !isService(n.id)))
      .filter((n) => (onDisk ? n.id.startsWith('d:') : !n.id.startsWith('d:')))
      .map((n) => ({ id: n.id, path: [...(folders.get(n.id) ?? [])].reverse().concat(n.title).join(' / ') }))
      .sort((a, b) => a.path.localeCompare(b.path, 'ru'));
    const items: MenuItem[] = [
      ...(from ? [{ label: onDisk ? 'В корень хранилища' : 'В корень (без папки)', icon: '⤒', run: () => move(id, from, null) }, 'sep' as const] : []),
      ...list.map((f) => ({ label: f.path, icon: '📁', run: () => move(id, from, f.id), disabled: f.id === from })),
    ];
    menu({ ...at, preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent, items);
  }
  /** Связи дерева: что в чём лежит (для «вложенное едет с родителем»). */
  const treeKids = useMemo(() => {
    const kids = new Map<string, string[]>();
    for (const r of treeRelations) if (!r.deleted && r.type === 'child') kids.set(r.from, [...(kids.get(r.from) ?? []), r.to]);
    return kids;
  }, [treeRelations]);
  /** Выбранные в дереве, которые ещё есть, — без лежащих внутри другого выбранного. */
  const picked = (): Picked[] =>
    topPicked(
      [...treeSel].filter(([id]) => index.byId.has(id)).map(([id, from]) => ({ id, from })),
      treeKids,
    );
  /** Переложить несколько — по очереди: файлы хранилища переезжают один за другим. */
  async function moveMany(items: Picked[], to: string | null) {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    setTreeSel(new Map());
    for (const x of items) await move(x.id, x.from, to);
  }
  /** Куда переложить выбранные: папки хранилища (если среди выбранных есть файлы) или облачные. */
  function moveManyMenu(at: { clientX: number; clientY: number }, items: Picked[]) {
    const onDisk = items.some((x) => inVault(x.id) || isExt(x.id));
    const ids = new Set(items.map((x) => x.id));
    const list = live
      .filter((n) => n.type === 'folder' && !ids.has(n.id) && n.id !== EXTDIR && (showAll || !isService(n.id)))
      .filter((n) => (onDisk ? n.id.startsWith('d:') : !n.id.startsWith('d:')))
      .map((n) => ({ id: n.id, path: [...(folders.get(n.id) ?? [])].reverse().concat(n.title).join(' / ') }))
      .sort((a, b) => a.path.localeCompare(b.path, 'ru'));
    const items2: MenuItem[] = [
      { label: onDisk ? 'В корень хранилища' : 'В корень (без папки)', icon: '⤒', run: () => void moveMany(items, null) },
      'sep',
      ...list.map((f) => ({ label: f.path, icon: '📁', run: () => void moveMany(items, f.id) })),
    ];
    menu({ ...at, preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent, items2);
  }
  /** Удалить выбранные: один вопрос на всё. */
  async function removeMany(items: Picked[]) {
    const disk = items.some((x) => inVault(x.id));
    if (!confirm(`Удалить выбранные (${items.length})?${disk ? ' Файлы и папки хранилища — в корзину (.trash).' : ''}`)) return;
    setTreeSel(new Map());
    for (const { id } of items) {
      const n = index.byId.get(id);
      if (!n) continue;
      if (isExt(id)) ext.forget(id);
      else if (n.type === 'folder' && !inVault(id)) {
        // облачная папка: заметки из неё не удаляются — окажутся выше
        for (const r of relations) if (!r.deleted && r.type === 'child' && r.from === id) relActions.remove(r.id);
        actions.remove(id);
      } else if (n.type === 'folder') store.remove(id);
      else await removeNote(id, true);
    }
  }
  /** Меню выбранных (правая кнопка по одному из них или «что сделать» у полосы). */
  function selMenu(e: React.MouseEvent) {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    const items = picked();
    const at = { clientX: e.clientX, clientY: e.clientY };
    menu(e, [
      { label: `Переложить в папку… (${items.length})`, icon: '↪', run: () => setTimeout(() => moveManyMenu(at, items), 0), disabled: !items.length },
      { label: `Удалить (${items.length})`, icon: '🗑', danger: true, run: () => void removeMany(items), disabled: !items.length },
      'sep',
      { label: 'Снять выбор', icon: '✕', keys: 'Esc', run: () => setTreeSel(new Map()) },
    ]);
  }
  /** «Сделать дочерней к…»: соседи по папке (там же, где заметка) — выбрать родителя. */
  function childMenu(at: { clientX: number; clientY: number }, id: string, from: string | null) {
    const here = from
      ? treeRelations.filter((r) => !r.deleted && r.type === 'child' && r.from === from).map((r) => r.to)
      : live.filter((n) => !treeRelations.some((r) => !r.deleted && r.type === 'child' && r.to === n.id)).map((n) => n.id);
    const vaultSide = inVault(id);
    const list = here
      .map((x) => index.byId.get(x))
      .filter((n): n is Note => !!n && n.id !== id && n.type !== 'folder' && !treeHide.has(n.id) && (vaultSide ? n.id.startsWith('v:') : !inVault(n.id) && !isExt(n.id)))
      .filter((n) => showAll || shown.has(n.id))
      .sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ru'));
    const items: MenuItem[] = list.length
      ? [
          ...list.slice(0, 40).map((n) => ({ label: n.title || 'Без названия', icon: '📄', run: () => move(id, from, n.id) })),
          ...(list.length > 40 ? [{ label: `ещё ${list.length - 40} — перетащите мышью на нужную`, icon: '…', disabled: true, run: () => {} }] : []),
        ]
      : [{ label: 'Рядом нет заметок — перетащите мышью на нужную', icon: '…', disabled: true, run: () => {} }];
    menu({ ...at, preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent, items);
  }
  function treeMenu(e: React.MouseEvent, node: { id: string; folder: boolean; parent: string | null } | null) {
    if (native.reviewOnly()) return; // вычитка в браузере: заметки не создают, не переносят и не удаляют
    const at = { clientX: e.clientX, clientY: e.clientY };
    // правая кнопка по одному из выбранных — меню на всех; по другому пункту — выбор снимается
    if (node && treeSel.size > 1 && treeSel.has(node.id)) return selMenu(e);
    if (treeSel.size) setTreeSel(new Map());
    if (!node) {
      return menu(e, [
        { label: 'Новая заметка', icon: '✎', keys: 'Ctrl+N', run: () => createNote() },
        { label: 'Новая папка', icon: '📁', run: () => createFolder(null) },
        // в браузере ни файлов с диска, ни телефона
        ...(native.web() ? [] : ['sep' as const, { label: 'Открыть файл .md с диска…', icon: '📂', keys: 'Ctrl+Shift+O', run: openFiles }]),
        ...(vault.info && !native.web()
          ? [
              'sep' as const,
              {
                label: phone.mirror ? 'Все заметки — и на телефоне ✓' : 'Все заметки — и на телефон',
                icon: '📱',
                run: () => {
                  const count = vault.notes.filter((x) => x.id.startsWith('v:')).length;
                  if (phone.mirror) {
                    if (confirm('Убрать с телефона заметки этого хранилища?\n\nНа компьютере всё останется. Заметки и папки, отмеченные отдельно, останутся и на телефоне.')) phone.setFolder('', null);
                  } else if (confirm(`Показывать на телефоне все заметки этого хранилища (${count})?\n\nНа телефоне будут те же папки и заметки. Записанное на телефоне само ляжет сюда файлом.`)) phone.setFolder('', 'text');
                },
              },
            ]
          : []),
      ]);
    }
    const n = index.byId.get(node.id);
    if (!n) return;
    const hidden = !scope.get(n.id)?.shown;
    const common: MenuItem[] = [
      { label: 'Переименовать', icon: '✏️', run: () => renameNote(n.id) },
      { label: 'Переложить в папку…', icon: '↪', run: () => setTimeout(() => moveMenu(at, n.id, node.parent), 0) },
    ];
    const cloud = !inVault(n.id) && n.id !== CLOUD && !n.id.startsWith(EXTDIR) && !!vault.info;
    if (n.id === EXTDIR) return menu(e, [{ label: 'Убрать все из списка (файлы останутся на месте)', icon: '✕', run: () => ext.notes.forEach((x) => ext.forget(x.id)) }]);
    if (isExt(n.id)) {
      return menu(e, [
        { label: 'Открыть', icon: '📄', run: () => go({ id: n.id }) },
        { label: 'Открыть в новой вкладке', icon: '⧉', keys: 'средняя кнопка', run: () => go({ id: n.id }, true) },
        'sep',
        { label: 'Переложить в хранилище', icon: '⬇', run: () => void extToVault(n.id, ''), disabled: !vault.info },
        { label: 'Переложить в папку хранилища…', icon: '↪', run: () => setTimeout(() => moveMenu(at, n.id, node.parent), 0), disabled: !vault.info },
        ...fileItems(n.id),
        { label: 'Скопировать ссылку [[…]]', icon: '🔗', run: () => copyText(`[[${n.title}]]`), disabled: !n.title },
        'sep',
        { label: 'Убрать из списка (файл останется на месте)', icon: '✕', run: () => ext.forget(n.id) },
      ]);
    }
    const take: MenuItem[] = cloud
      ? node.folder
        ? [
            'sep',
            { label: 'Забрать папку в хранилище — оставить на телефоне', icon: '⬇', run: () => void takeToVault(cloudFolderNotes(n.id), (x) => cloudPath(x.id), true) },
            { label: 'Забрать папку в хранилище — убрать из облака', icon: '⬇', run: () => confirm(`Забрать «${n.title}» в хранилище и убрать эти заметки из облака (с телефона они пропадут)?`) && void takeToVault(cloudFolderNotes(n.id), (x) => cloudPath(x.id), false) },
          ]
        : [
            'sep',
            { label: 'Забрать в хранилище — оставить на телефоне', icon: '⬇', run: () => void takeToVault([n.id], (x) => cloudPath(x.id), true) },
            { label: 'Забрать в хранилище — убрать из облака', icon: '⬇', run: () => confirm(`Забрать «${n.title}» в хранилище и убрать из облака?`) && void takeToVault([n.id], (x) => cloudPath(x.id), false) },
          ]
      : [];
    if (n.id === CLOUD) {
      const all = cloudLive.filter((x) => x.type !== 'folder' && scope.get(x.id)?.shown).map((x) => x.id);
      return menu(e, [
        { label: `Забрать все рабочие заметки (${all.length}) — оставить на телефоне`, icon: '⬇', run: () => confirm(`Забрать ${all.length} заметок в хранилище? На телефоне они останутся (📱). Служебное не трогаю.`) && void takeToVault(all, (x) => cloudPath(x.id), true) },
        { label: 'Новая заметка в облаке', icon: '✎', run: () => createNote(false, CLOUD) },
      ]);
    }
    if (node.folder) {
      return menu(e, [
        { label: 'Новая заметка здесь', icon: '✎', run: () => createNote(false, n.id) },
        { label: 'Новая подпапка', icon: '📁', run: () => createFolder(n.id) },
        'sep',
        ...common,
        ...(n.id.startsWith('d:') && native.web()
          ? [] // в браузере телефона нет
          : n.id.startsWith('d:')
          ? (() => {
              const dir = n.id.slice(2);
              const cur = phone.folders[dir];
              const set = (m: PhoneMode | 'off' | null) => () => phone.setFolder(dir, m);
              if (phone.mirror) {
                const inside = vault.notes.filter((x) => x.id.startsWith('v:') && pathOfId(x.id).startsWith(dir + '/')).length;
                return [
                  'sep' as const,
                  { label: `На телефон вместе с файлами${cur === 'files' ? ' ✓' : ''}`, icon: '📎', run: set(cur === 'files' ? null : 'files') },
                  {
                    label: `Только на компьютере${cur === 'off' ? ' ✓' : ''}`,
                    icon: '💻',
                    run: () => {
                      if (cur === 'off') return phone.setFolder(dir, null);
                      if (!inside || confirm(`Папка «${n.title}» останется только на компьютере: с телефона её заметки (${inside}) пропадут. Здесь всё останется.`)) phone.setFolder(dir, 'off');
                    },
                  },
                  'sep' as const,
                ];
              }
              return [
                'sep' as const,
                { label: `📱 Папку на телефон — только текст${cur === 'text' ? ' ✓' : ''}`, icon: '📱', run: set('text') },
                { label: `📱 Папку на телефон — текст и файлы${cur === 'files' ? ' ✓' : ''}`, icon: '📎', run: set('files') },
                { label: `Не на телефон${cur === 'off' ? ' ✓' : ''}`, icon: '🚫', run: set('off') },
                ...(cur ? [{ label: 'Как у папки выше', icon: '↺', run: set(null) }] : []),
                'sep' as const,
              ];
            })()
          : [{ label: 'Открыть папку как заметку', icon: '📄', run: () => go({ id: n.id }) }]),
        ...fileItems(n.id),
        ...take,
        'sep',
        {
          label: 'Удалить папку',
          icon: '🗑',
          danger: true,
          run: () => {
            if (inVault(n.id)) {
              if (confirm(`Убрать папку «${n.title}» со всем содержимым в корзину хранилища (.trash)?`)) store.remove(n.id);
              return;
            }
            if (!confirm(`Удалить папку «${n.title}»? Заметки из неё не удалятся — окажутся выше.`)) return;
            for (const r of relations) if (!r.deleted && r.type === 'child' && r.from === n.id) relActions.remove(r.id);
            actions.remove(n.id);
          },
        },
      ]);
    }
    // родитель и дочерние: у заметки хранилища и облачной (у файла PDF — нет)
    const canKids = n.id.startsWith('v:') || (!inVault(n.id) && n.id !== CLOUD);
    const grand = node.parent && node.parent !== CLOUD ? parentOf(node.parent) : null;
    const family: MenuItem[] = canKids
      ? [
          'sep',
          { label: 'Новая дочерняя заметка', icon: '↳', run: () => createNote(false, n.id) },
          { label: 'Сделать дочерней к…', icon: '⤵', run: () => setTimeout(() => childMenu(at, n.id, node.parent), 0) },
          {
            label: 'Поднять на уровень выше',
            icon: '⤴',
            disabled: !node.parent || node.parent === CLOUD || node.parent === EXTDIR,
            run: () => move(n.id, node.parent, grand),
          },
        ]
      : [];
    menu(e, [
      { label: 'Открыть', icon: '📄', run: () => go({ id: n.id }) },
      { label: 'Открыть в новой вкладке', icon: '⧉', keys: 'средняя кнопка', run: () => go({ id: n.id }, true) },
      { label: 'Открыть рядом — сравнить с открытой', icon: '◫', run: () => openBeside(n.id) },
      ...family,
      'sep',
      ...common,
      { label: 'Скопировать ссылку [[…]]', icon: '🔗', run: () => copyText(`[[${n.title}]]`), disabled: !n.title },
      ...fileItems(n.id),
      ...take,
      // «служебное» — деление notedocal; в браузере его переключателя нет, спрятанное не вернуть
      ...(native.web()
        ? []
        : [
            {
              label: hidden ? 'Показывать в Базе' : 'Спрятать из Базы',
              icon: hidden ? '👁' : '🙈',
              run: () => store.update(n.id, { inBase: hidden }),
            },
          ]),
      'sep',
      {
        label: 'Удалить',
        icon: '🗑',
        danger: true,
        run: () => void removeNote(n.id),
      },
    ]);
  }
  function tabMenu(e: React.MouseEvent, key: string) {
    const t = tabs.find((x) => x.key === key);
    const id = t?.hist[t.pos]?.id;
    menu(e, [
      { label: 'Закрыть', icon: '×', keys: 'Ctrl+W', run: () => closeTab(key) },
      {
        label: 'Закрыть остальные',
        icon: '⊠',
        run: () => {
          setTabs((list) => list.filter((x) => x.key === key));
          setActive(key);
          closeSplit();
        },
        disabled: tabs.length < 2,
      },
      'sep',
      key === sideTab?.key
        ? { label: 'Убрать «рядом» — вкладка останется', icon: '◧', run: closeSplit }
        : { label: 'Открыть рядом — справа', icon: '◫', disabled: key === mainTab?.key, run: () => (setSplit(key), setSideFocus(true)) },
      { label: 'Открыть копию в новой вкладке', icon: '⧉', run: () => id && go({ id }, true), disabled: !id },
      ...(id && absOf(id) ? ['sep' as const, ...fileItems(id)] : []),
    ]);
  }

  // --- клавиши: как в Obsidian ---
  const searchRef = useRef<HTMLInputElement>(null);
  const focusRef = useRef(toggleFocus);
  focusRef.current = toggleFocus;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        createNote(e.shiftKey);
      } else if (mod && e.shiftKey && (e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 'щ')) {
        e.preventDefault();
        openFilesRef.current();
      } else if (mod && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 'p')) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === 'F9') {
        e.preventDefault();
        focusRef.current();
      } else if (mod && e.key.toLowerCase() === 'w' && cur) {
        e.preventDefault();
        closeTab(cur.key);
      } else if (e.altKey && e.key === 'ArrowLeft') step(-1);
      else if (e.altKey && e.key === 'ArrowRight') step(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const byId = index.byId;
  const note = target ? byId.get(target.id) : undefined;
  // режим тестировщика: замечания на месте (./Tester.tsx) — что было открыто в этот момент
  const tester = useTester(
    () => ({
      window: 'База',
      note_id: note?.id ?? '',
      note: note?.title ?? '',
      store: !note ? '' : inVault(note.id) ? 'хранилище' : isExt(note.id) ? 'файл вне хранилища' : 'облако',
      view: (() => {
        try {
          return JSON.parse(localStorage.getItem('dk.view') || '"edit"') as string;
        } catch {
          return 'edit';
        }
      })(),
      rail: railShut ? 'скрыта' : rightTab,
      tree: sideShut ? 'скрыто' : 'видно',
      vault: vault.info?.name ?? '',
      theme: document.documentElement.dataset.theme ?? '',
    }),
    note?.title ?? '',
  );
  // --- вариации: дочерние заметки (21.11.2026, хозяин: «вариации — подзаметками, материнскую
  // сравнивать с дочерними, функции ИИ — к каждой заметке») ---
  /** Новая вариация — дочерняя заметка `src` (в хранилище — файлом в её папке `Статья/`). */
  async function newVariant(src: Note, title: string, body: string): Promise<string | null> {
    if (src.id.startsWith('v:')) return vault.create(dirFor(src.id), { title, body }).catch((e) => (fail(e), null));
    if (inVault(src.id) || isExt(src.id) || src.id === CLOUD) return null;
    const now = Date.now();
    const id = uid();
    actions.add({ id, title, body, type: 'note', date: null, createdAt: now, updatedAt: now });
    linkTo(src.id, id, now);
    return id;
  }
  const when = () => {
    const d = new Date();
    const p = (x: number) => String(x).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}-${p(d.getMinutes())}`;
  };
  function variantsOf(n: Note): Variants | undefined {
    if (n.type === 'folder' || n.vault?.mime || isExt(n.id) || n.id === CLOUD || n.id.startsWith('d:') || n.id.startsWith('f:')) return undefined;
    const kids = kidsOf(n.id)
      .map((id) => byId.get(id))
      .filter((x): x is Note => !!x && x.type !== 'folder' && !x.vault?.mime);
    const pid = parentOf(n.id);
    const p = pid ? byId.get(pid) : undefined;
    const parent = p && p.type !== 'folder' && !p.vault?.mime && p.id !== CLOUD && p.id !== EXTDIR ? p : undefined;
    return {
      list: kids.map((x) => ({ id: x.id, title: x.title || 'Без названия' })),
      beside: openBeside,
      copy: async () => {
        const id = await newVariant(n, 'Вариант', plainForClaude(n.body ?? ''));
        if (id) openBeside(id);
      },
      claude: async (task, onProgress) => {
        const res = await native.rework(plainForClaude(n.body ?? ''), task, onProgress);
        if (!res.trim()) return 'Claude не ответил. Попробуйте ещё раз; если не выходит — перезапустите окно «База».';
        const words = task.split(/\s+/);
        const id = await newVariant(n, `Claude — ${words.slice(0, 5).join(' ')}${words.length > 5 ? '…' : ''}`.replace(/[\\/:*?"<>|#^[\]]/g, ' '), res);
        if (!id) return 'Вариация не записалась';
        openBeside(id);
        return '';
      },
      parent: parent
        ? {
            id: parent.id,
            title: parent.title || 'Без названия',
            makeMain: async () => {
              const was = parent.body ?? '';
              const text = asMain(was, n.body ?? '');
              const ar = arabicChanged(was, text);
              const arNote = ar.length ? `\n\n⚠ Арабский текст здесь не такой, как в «${parent.title}», в ${ar.length} ${ar.length === 1 ? 'месте' : 'местах'}:\n${ar.slice(0, 5).join('\n')}` : '';
              if (!confirm(`Текст этой вариации станет текстом «${parent.title}»?\n\nПрежний текст «${parent.title}» сохранится вариацией «Было ${when()}». Замечания автора поедут за своими абзацами (нет похожего абзаца — в общие).${arNote}`)) return;
              const old = await newVariant(parent, `Было ${when()}`, was);
              if (!old) return;
              store.update(parent.id, { body: text });
              setVaultErr(`«${parent.title}» — теперь текст этой вариации. Прежний — вариацией «Было …».`);
            },
          }
        : undefined,
    };
  }
  /** Заметка (или файл) вкладки — в половине окна; focused — в ней работают: правая панель её. */
  function pane(tab: Tab | undefined, focused: boolean) {
    const tg = tab?.hist[tab.pos];
    const n = tg ? byId.get(tg.id) : undefined;
    if (!tab) return (
              <div className="dk-empty">
                <p>{loaded ? 'Откройте заметку слева или создайте новую.' : 'Поднимаю заметки…'}</p>
                <p className="muted small">Ctrl+K — поиск · Ctrl+N — новая заметка · Alt+← / Alt+→ — назад и вперёд · Ctrl+W — закрыть вкладку</p>
              </div>
            );
    return (
      <>
        {n?.vault?.mime ? (
              <FileView
                meta={<CardBar file={n} card={cardOf.get(n.id)} onPatch={(p) => toCard(n, p)} onOpenCard={() => {
                  const c = cardOf.get(n.id);
                  if (c) go({ id: c.id });
                  else {
                    toCard(n, {});
                    setVaultErr('Карточка заведена — откройте её ещё раз через «📝»');
                  }
                }} />}
                note={n}
                file={{ id: n.id, name: n.title, type: n.vault.mime, url: '/vault/' + n.vault.path.split('/').map(encodeURIComponent).join('/'), size: 0, path: n.vault.path, createdAt: 0 }}
                onBack={() => stepTab(tab.key, -1)}
              />
            ) : n && tg?.file && n.attachments?.some((a) => a.id === tg.file) ? (
              <FileView note={n} file={n.attachments.find((a) => a.id === tg.file)!} onBack={() => stepTab(tab.key, -1)} />
            ) : n && native.isOther(n.vault?.path) ? (
              <Guard key={`${tab.key}-${n.id}-${tg!.n}`}>
                <ReadNote note={n} />
              </Guard>
            ) : n ? (
              <>
              {isExt(n.id) && (
                <div className="dk-ext-bar">
                  <span title={extPath(n.id)}>📄 Файл вне хранилища: {extPath(n.id)} — правки пишутся прямо в него</span>
                  <button className="link-btn" onClick={() => extApi.reveal(extPath(n.id))}>
                    Показать в папке
                  </button>
                  <button
                    className="link-btn"
                    onClick={() => {
                      copyText(extPath(n.id));
                      setVaultErr('Путь скопирован');
                    }}
                  >
                    Скопировать путь
                  </button>
                  {vault.info && (
                    <button className="link-btn" onClick={() => void extToVault(n.id, '')}>
                      Переложить в хранилище
                    </button>
                  )}
                </div>
              )}
              <Guard key={`${tab.key}-${n.id}-${tg!.n}`}>
              <NotePane
                note={n}
                focus={tg}
                allNotes={live}
                scope={scope.get(n.id)}
                autoRecord={recordNew === n.id}
                onVoiceLeft={(vid, nid) => leftVoice.current.set(vid, nid)}
                toolsSlot={focused ? toolsSlot : null}
                active={focused}
                variants={variantsOf(n)}
                onOpenFile={(fid, inNew) => go({ id: n.id, file: fid }, inNew)}
                vaultImport={inVault(n.id) ? { files: vault.importFiles, data: vault.importData } : undefined}
                phone={
                  n.vault && !n.vault.mime
                    ? {
                        mode: phoneOf(n),
                        own: n.toPhone ?? phone.folders[pathOfId(n.id)],
                        mirror: phone.mirror,
                        set: (v) => {
                          // отметка по самому файлу (в .zametki/телефон.json) — снять: дальше решает выбор здесь
                          if (phone.folders[pathOfId(n.id)]) phone.setFolder(pathOfId(n.id), null);
                          store.update(n.id, { toPhone: v ?? undefined });
                        },
                      }
                    : undefined
                }
                picking={!!picking && picking.tab === tab.key}
                rail={rightTab}
                onRail={openRail}
                filePath={
                  n.id.startsWith('v:') && vault.info ? `${vault.info.path}/${pathOfId(n.id)}` : isExt(n.id) ? extPath(n.id) : undefined
                }
                onReviewLeave={(left) => setRemind({ id: n.id, title: n.title || 'Без названия', left })}
                onDelete={() =>
                  void removeNote(n.id, true).then((done) => {
                    if (!done) return;
                    if (tab.pos > 0) stepTab(tab.key, -1);
                    else closeTab(tab.key);
                  })
                }
              />
              </Guard>
              </>
            ) : (
              <div className="dk-empty">
                <p>{loaded ? 'Откройте заметку слева или создайте новую.' : 'Поднимаю заметки…'}</p>
                <p className="muted small">Ctrl+K — поиск · Ctrl+N — новая заметка · Alt+← / Alt+→ — назад и вперёд · Ctrl+W — закрыть вкладку</p>
              </div>
            )}

      </>
    );
  }
  // счётчики на вкладках правой панели
  const railCounts = useMemo(() => {
    const b = note && !note.vault?.mime ? (note.body ?? '') : '';
    return {
      remarks: b ? parseRemarks(b).length : 0,
      foot: b ? parseFootnotes(b).length : 0,
      // вместе с пустыми метками (нажали «Комментарий» и не написали): их тоже надо увидеть и снять
      comments: note ? (index.incoming.get(note.id) ?? []).filter((r) => r.kind === 'comment').length + (b ? marksWithoutComment(b, index.incoming.get(note.id) ?? []).filter((m) => !m.refs).length : 0) : 0,
      links: b ? findLinks(b).length : 0,
    };
  }, [note, index]);

  // Карточка файла хранилища: `X.md` рядом с `X.pdf` — его теги, свойства, иконка и заметки о нём.
  // В дереве пара — один пункт (сам файл), карточка открывается из шапки просмотра.
  const cardOf = useMemo(() => {
    const m = new Map<string, Note>();
    for (const n of vault.notes) {
      if (!n.vault?.mime) continue;
      const p = n.vault.path;
      const c = index.byId.get('v:' + p.slice(0, p.lastIndexOf('.')) + '.md');
      if (c) m.set(n.id, c);
    }
    return m;
  }, [vault.notes, index]);
  // Сколько файлов у заметки — видно в дереве и списке до открытия: облачные вложения или
  // встроенные в текст файлы хранилища (`![[книга.pdf]]` — не .md)
  const filesOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of live) {
      const embeds = (index.parsed.get(n.id)?.links ?? []).filter((l) => l.embed && /\.(?!md$)[a-z0-9]{2,5}$/i.test(l.target)).length;
      const k = (n.attachments?.length ?? 0) + embeds;
      if (k) m.set(n.id, k);
    }
    return m;
  }, [live, index]);
  const treeVisible = useMemo(() => {
    const cards = new Set([...cardOf.values()].map((c) => c.id));
    const ids = showAll ? live.map((n) => n.id) : [...shown];
    return new Set(ids.filter((id) => !cards.has(id)));
  }, [cardOf, showAll, live, shown]);
  const iconOf = useCallback(
    (n: Note) => (n.props?.icon as string) || (cardOf.get(n.id)?.props?.icon as string) || (n.vault?.mime ? fileIcon({ type: n.vault.mime } as never) : ''),
    [cardOf],
  );
  /** Записать в карточку файла; нет её — завести (`X.md` с `![[X.pdf]]`). */
  function toCard(file: Note, patch: Partial<Note>) {
    const c = cardOf.get(file.id);
    if (c) return store.update(c.id, patch);
    const p = file.vault!.path;
    const base = p.slice(p.lastIndexOf('/') + 1, p.lastIndexOf('.'));
    void vault.create(dirName(p), { title: base, body: `![[${file.title}]]\n`, ...patch }).catch(fail);
  }
  noteRef.current = note?.id;
  useEffect(() => {
    const prev = prevNote.current;
    prevNote.current = note?.id;
    if (!prev || prev === note?.id || !madeHere.current.has(prev)) return;
    // ушли — и в ней ни названия, ни текста, ни тегов: убрать (диктовка ещё идёт — оставить).
    // Смотрим свежий указатель: последнее несохранённое уходит в базу как раз при уходе.
    const t = setTimeout(() => {
      const m = indexRef.current.byId.get(prev);
      const blank = !m?.title.trim() || (inVault(prev) && m?.title === 'Без названия');
      if (m && blank && !(m.body ?? '').trim() && !(m.tags ?? []).length) {
        madeHere.current.delete(prev);
        storeRef.current.remove(prev);
      }
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.id]);

  return (
    <KbContext.Provider value={kb}>
      <div
        className={`dk ${sideShut ? 'no-side' : ''} ${railShut ? 'no-rail' : ''}`}
        style={{ '--dk-left': `${leftW}px`, '--dk-right': `${rightW}px` } as React.CSSProperties}
      >
        {!sideShut && (
          <div
            className="dk-resize dk-resize-left"
            title="Потяните, чтобы изменить ширину дерева; двойной щелчок — как было"
            onPointerDown={dragLeft}
            onDoubleClick={() => setLeftW(300)}
          />
        )}
        {!railShut && (
          <div
            className="dk-resize dk-resize-right"
            title="Потяните, чтобы изменить ширину панели; двойной щелчок — как было"
            onPointerDown={dragRight}
            onDoubleClick={() => setRightW(300)}
          />
        )}
        <Sidebar
          notes={live}
          scope={showAll ? null : shown}
          hiddenCount={live.length - shown.size}
          showAll={showAll}
          setShowAll={setShowAll}
          topFolders={topFolders}
          hiddenFolders={hiddenFolders}
          setHiddenFolders={setHiddenFolders}
          status={status}
          activeId={target?.id}
          searchRef={searchRef}
          relations={treeRelations}
          treeVisible={treeVisible}
          treeHide={treeHide}
          iconOf={iconOf}
          filesOf={filesOf}
          phoneOf={phoneBadge}
          phoneBusy={phone.busy}
          vault={vault}
          onOpenFiles={openFiles}
          vaultErr={vaultErr}
          clearVaultErr={() => setVaultErr('')}
          isService={treeService}
          sel={sel}
          setSel={setSel}
          facets={facets}
          onOpen={(id, inNew) => go({ id }, inNew)}
          onCreate={(parent, kind) => (kind === 'folder' ? createFolder(parent) : createNote(false, parent))}
          onMove={move}
          open={open}
          setOpen={setOpen}
          onTreeMenu={treeMenu}
          treeSel={treeSel}
          setTreeSel={setTreeSel}
          onMoveMany={(items, to) => void moveMany(items, to)}
          onSelMenu={selMenu}
        />

        <main className="dk-main">
          <div className="dk-tabs">
            <button
              className={`dk-icon dk-panel-btn ${sideShut ? '' : 'on'}`}
              title={sideShut ? 'Показать дерево заметок' : 'Скрыть дерево заметок — больше места тексту'}
              onClick={() => setSideShut(!sideShut)}
            >
              ◧
            </button>
            <button className="dk-icon" title="Назад (Alt+←)" disabled={!cur || cur.pos === 0} onClick={() => step(-1)}>
              ‹
            </button>
            <button className="dk-icon" title="Вперёд (Alt+→)" disabled={!cur || cur.pos >= cur.hist.length - 1} onClick={() => step(1)}>
              ›
            </button>
            <div className="dk-tablist">
              {tabs.map((t) => {
                const n = byId.get(t.hist[t.pos]?.id);
                const f = t.hist[t.pos]?.file ? n?.attachments?.find((a) => a.id === t.hist[t.pos].file) : undefined;
                return (
                  <div
                    key={t.key}
                    className={`dk-tab ${t.key === cur?.key ? 'on' : ''} ${t.key === sideTab?.key ? 'side' : t.key === mainTab?.key && sideTab ? 'main' : ''}`}
                    onClick={() => showTab(t.key)}
                    onAuxClick={(e) => e.button === 1 && closeTab(t.key)}
                    onContextMenu={(e) => tabMenu(e, t.key)}
                    title={n?.title}
                  >
                    <span className="dk-tab-title">{f ? `${fileIcon(f)} ${f.name}` : `${n && iconOf(n) ? iconOf(n) + ' ' : ''}${n?.title || 'Без названия'}`}</span>
                    <button
                      className="dk-tab-x"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(t.key);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
              {!native.reviewOnly() && (
                <button className="dk-icon dk-tab-new" title="Новая заметка в новой вкладке (Ctrl+Shift+N)" onClick={() => createNote(true)}>
                  ＋
                </button>
              )}
            </div>
            <button
              className={`dk-icon dk-bug ${tester.fresh ? 'hot' : ''}`}
              title={
                tester.fresh
                  ? 'Есть ответы на ваши замечания'
                  : `Замечания тестировщика${tester.open ? ` — открытых: ${tester.open}` : ''}. Alt+щелчок по любому месту — замечание к нему (или F8, потом щелчок)`
              }
              onClick={tester.showList}
            >
              🐞{(tester.fresh || tester.open) > 0 && <span className="dk-bug-n">{tester.fresh || tester.open}</span>}
            </button>
            <button className={`dk-icon dk-panel-btn ${focusOn ? 'on' : ''}`} title={focusOn ? 'Вернуть панели (F9)' : 'Фокус: только текст, без панелей (F9)'} onClick={toggleFocus}>
              ⛶
            </button>
            <button
              className={`dk-icon dk-panel-btn ${railShut ? '' : 'on'}`}
              title={railShut ? 'Показать правую панель' : 'Скрыть правую панель — больше места тексту'}
              onClick={() => setRailShut(!railShut)}
            >
              ◨
            </button>
          </div>
          <div
            ref={pagesRef}
            className={`dk-pages ${sideTab ? 'split' : ''} ${splitDown ? 'down' : ''}`}
            style={sideTab ? ({ '--dk-split': String(splitRatio) } as React.CSSProperties) : undefined}
          >
            <div className={`dk-page ${sideTab && !sideFocus ? 'focused' : ''}`} onMouseDownCapture={() => sideTab && setSideFocus(false)}>
              {mainTab ? pane(mainTab, !sideFocus || !sideTab) : pane(undefined, true)}
            </div>
            {sideTab && (
              <div
                className="dk-pages-divider"
                title={`Потяните, чтобы изменить ${splitDown ? 'высоту' : 'ширину'} заметок; двойной щелчок — поровну`}
                onPointerDown={dragPages}
                onDoubleClick={() => setSplitRatio(0.5)}
              />
            )}
            {sideTab && (
              <div className={`dk-page dk-side ${sideFocus ? 'focused' : ''}`} onMouseDownCapture={() => setSideFocus(true)}>
                <div className="dk-side-bar">
                  <span>{splitDown ? '⬓ снизу' : '◫ рядом'}</span>
                  <span className="dk-spacer" />
                  <button className="dk-icon" title={splitDown ? 'Поставить справа' : 'Поставить снизу'} onClick={() => setSplitDown(!splitDown)}>
                    {splitDown ? '◫' : '⬓'}
                  </button>
                  <button className="dk-icon" title="Поменять местами" onClick={swapSplit}>
                    ⇄
                  </button>
                  <button className="dk-icon" title="Убрать «рядом» (вкладка останется)" onClick={closeSplit}>
                    ✕
                  </button>
                </div>
                {pane(sideTab, sideFocus)}
              </div>
            )}
          </div>
          {remind && !remindShown && (
            <div className="dk-remind" role="status">
              <span>
                В «{remind.title}» осталось решить правок Claude: <b>{remind.left}</b>
              </span>
              <button
                className="link-btn"
                onClick={() => {
                  go({ id: remind.id });
                  setRemind(null);
                }}
              >
                Вернуться
              </button>
              <button className="dk-icon" title="Скрыть" onClick={() => setRemind(null)}>
                ✕
              </button>
            </div>
          )}
        </main>

        <aside className="dk-right">
          <div className="dk-rail-tabs" role="tablist">
            {(
              [
                ['tools', '🎛', 'Действия', 0],
                ['remarks', '✎', 'Замечания', railCounts.remarks],
                ['foot', '¹', 'Сноски', railCounts.foot],
                ['comments', '💬', 'Комментарии', railCounts.comments, true],
                ['links', '🔗', 'Ссылки', railCounts.links, true],
                ['note', '☰', 'Оглавление', 0],
                ['tags', '#', 'Теги', selectedTags(sel).length],
              ] as [Rail, string, string, number, boolean?][]
            )
              // вычитка в браузере: ни комментариев базы, ни ссылок, ни тегов (в личной базе — есть)
              .filter(([id]) => !(native.reviewOnly() && (id === 'comments' || id === 'links' || id === 'tags')))
              .map(([id, icon, label, n, quiet]) => (
              <button key={id} role="tab" aria-selected={rightTab === id} className={rightTab === id ? 'on' : ''} title={n > 0 ? `${label} · ${n}` : label} onClick={() => setRightTab(id)}>
                <span className="dk-rail-ico">{icon}</span>
                <span className="dk-rail-label">{label}</span>
                {n > 0 && <span className={`dk-rail-badge ${quiet ? 'quiet' : ''}`}>{n}</span>}
              </button>
            ))}
          </div>
          <div className="dk-rail-body">
            {/* действия, замечания, сноски, комментарии и ссылки открытой заметки рисует NotePane (createPortal) */}
            <div className="dk-tools-slot" ref={setToolsSlot} hidden={rightTab === 'note' || rightTab === 'tags'} />
            {rightTab !== 'note' && rightTab !== 'tags' && (!note || note.vault?.mime) && (
              <p className="muted small dk-rail-empty">
                Откройте заметку — здесь будут её {{ tools: 'действия', remarks: 'замечания', foot: 'сноски', comments: 'комментарии', links: 'ссылки' }[rightTab]}.
              </p>
            )}
            {rightTab === 'note' && (note ? <Context note={note} /> : <p className="muted small dk-rail-empty">Откройте заметку — здесь будет её оглавление.</p>)}
            {rightTab === 'tags' && (
              <TagsPanel facets={facets} sel={sel} setSel={setSel} cards={cards} onCard={(tag) => {
                const c = cards.get(tag.toLowerCase());
                if (c) return go({ id: c.note.id });
                // карточки тегов живут в облаке notedocal, а его в браузере нет
                if (native.web()) return setVaultErr(`У тега «${tag}» нет карточки; завести её можно только в настольной «Базе»`);
                // карточки тегов — в облаке: название — путь тега с «/», файлом такое не назвать
                const now = Date.now();
                const id = uid();
                actions.add({ id, type: 'tag', title: tag, body: '', date: null, createdAt: now, updatedAt: now });
                go({ id });
              }} />
            )}
          </div>
        </aside>
      </div>
      {tester.overlay}

      {dialog?.kind === 'link' && (
        <LinkPicker
          index={index}
          fromId={dialog.fromId}
          onPick={(t) => {
            dialog.resolve(t);
            setDialog(null);
          }}
          onSelectWords={(id) => {
            const tab = newTab({ id, n: ++seq });
            setTabs((list) => [...list, tab]);
            setActive(tab.key);
            setPicking({ tab: tab.key, id, resolve: dialog.resolve });
            setDialog(null);
          }}
          onClose={() => {
            dialog.resolve(null);
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === 'comment' && (
        <CommentComposer frag={dialog.frag} onSave={(t) => saveComment(dialog.frag, t)} onClose={() => closeEmpty(dialog.frag)} />
      )}
      {dialog?.kind === 'set' && (
        <SetPicker index={index} frag={dialog.frag} onAdd={(id, title) => addToSet(dialog.frag, id, title)} onClose={() => closeEmpty(dialog.frag)} />
      )}
    </KbContext.Provider>
  );
}

const STATUS: Record<BridgeStatus, string> = {
  подключаюсь: '⟳ подключаюсь к notedocal',
  загружаю: '⟳ получаю изменения',
  есть: '☁︎ сверено',
  'нет связи': '⚠︎ нет связи — правки подождут',
};

/** Левая колонка: поиск, отбор по тегам, список. */
function Sidebar({
  notes,
  scope,
  hiddenCount,
  showAll,
  setShowAll,
  topFolders,
  hiddenFolders,
  setHiddenFolders,
  status,
  activeId,
  searchRef,
  relations,
  isService,
  sel,
  setSel,
  facets,
  onOpen,
  onCreate,
  onMove,
  open,
  setOpen,
  onTreeMenu,
  treeSel,
  setTreeSel,
  onMoveMany,
  onSelMenu,
  vault,
  onOpenFiles,
  vaultErr,
  clearVaultErr,
  treeVisible,
  treeHide,
  iconOf,
  filesOf,
  phoneOf,
  phoneBusy,
}: {
  phoneOf: (n: Note) => PhoneMode | 'off' | null;
  phoneBusy: string;
  treeVisible: Set<string>;
  /** Не показывать в дереве: папки дочерних (`А/` рядом с `А.md`) — их содержимое под заметкой. */
  treeHide: Set<string>;
  iconOf: (n: Note) => string;
  filesOf: Map<string, number>;
  vault: Vault;
  /** «Открыть файл…» — .md с диска, править на месте. */
  onOpenFiles: () => void;
  vaultErr: string;
  clearVaultErr: () => void;
  notes: Note[];
  /** Видимые заметки; null — показывать всё. */
  scope: Set<string> | null;
  hiddenCount: number;
  showAll: boolean;
  setShowAll: (v: boolean) => void;
  topFolders: string[];
  hiddenFolders: string[];
  setHiddenFolders: (v: string[]) => void;
  status: BridgeStatus;
  activeId?: string;
  searchRef: React.RefObject<HTMLInputElement | null>;
  relations: Relation[];
  isService: (folderId: string) => boolean;
  sel: Selection;
  setSel: (s: Selection) => void;
  facets: Facets;
  onOpen: (id: string, inNew: boolean) => void;
  onCreate: (parent: string | null, kind: 'note' | 'folder') => void;
  onMove: (id: string, from: string | null, to: string | null) => void;
  open: string[];
  setOpen: React.Dispatch<React.SetStateAction<string[]>>;
  onTreeMenu: (e: React.MouseEvent, node: { id: string; folder: boolean; parent: string | null } | null) => void;
  treeSel: Map<string, string | null>;
  setTreeSel: (next: Map<string, string | null>) => void;
  onMoveMany: (items: Picked[], to: string | null) => void;
  onSelMenu: (e: React.MouseEvent) => void;
}) {
  const kb = useKb()!;
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const isHidden = (f: string) => hiddenFolders.some((x) => x.toLowerCase() === f.toLowerCase());
  const chosen = selectedTags(sel);
  // отбор «с файлами» и порядок — запоминаются
  const [onlyFiles, setOnlyFiles] = useLocalStorage<boolean>('dk.onlyFiles', false);
  const [sortBy, setSortBy] = useLocalStorage<SortBy>('dk.sort', 'title');
  const filtering = chosen.length > 0 || onlyFiles;
  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [query, sel]);

  const pool = useMemo(
    () =>
      (chosen.length
        ? facets.matching.map((id) => kb.index.byId.get(id)).filter((n): n is Note => !!n)
        : scope
          ? notes.filter((n) => scope.has(n.id))
          : notes
      ).filter((n) => !onlyFiles || filesOf.has(n.id) || !!n.vault?.mime),
    [chosen.length, facets, notes, kb.index, scope, onlyFiles, filesOf],
  );
  const found = useMemo(() => (query ? searchNotes(pool, query, shown) : null), [query, pool, shown]);
  // поиск или отбор по тегам — плоский список; иначе дерево папок
  const flat = found || filtering;
  const list = useMemo(
    () => (found ? found.hits.map((h) => h.note) : [...pool].filter((n) => n.type !== 'folder').sort(sorter(sortBy, filesOf))),
    [found, pool, sortBy, filesOf],
  );
  const hit = useMemo(() => new Map((found?.hits ?? []).map((h) => [h.note.id, h])), [found]);
  const total = found ? found.total : list.length;

  const menu = useMenu();
  const vaultMenu = (e: React.MouseEvent) =>
    menu(e, [
      { label: 'Открыть файл .md с диска…', icon: '📄', keys: 'Ctrl+Shift+O', run: onOpenFiles },
      'sep' as const,
      { label: 'Открыть или создать папку-хранилище…', icon: '📂', run: () => void vault.choose().catch((x) => alert((x as Error).message)) },
      ...(vault.info ? [{ label: 'Показать в проводнике', icon: '🗂', run: () => vaultApi.reveal('_') /* папка этого пути — корень хранилища */ }] : []),
      'sep' as const,
      ...(vault.info?.recent ?? [])
        .filter((p) => p !== vault.info?.path)
        .map((p) => ({ label: p.replace(/^\/home\/[^/]+/, '~'), icon: '🗄', run: () => void vault.open(p).catch((x) => alert((x as Error).message)) })),
    ]);
  return (
    <aside className="dk-left">
      {native.web() && (
        // хранилища, в которые входили в этом браузере, запоминает страница (src/vychitka/main.tsx)
        <WebStoresButton />
      )}
      {native.available() && (
        <button className="dk-vault" title={vault.info?.path ?? 'Хранилище не выбрано'} onClick={vaultMenu}>
          🗄 {vault.info ? vault.info.name : 'Выбрать хранилище'} {vault.loading ? '…' : '▾'}
        </button>
      )}
      {(vaultErr || vault.error) && (
        <div className="dk-msg small" onClick={clearVaultErr} title="Скрыть">
          {vaultErr || vault.error}
        </div>
      )}
      <div className="dk-left-head">
        <input
          ref={searchRef}
          className="dk-search"
          type="search"
          dir="auto"
          placeholder="🔍 Поиск (Ctrl+K)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return; // клавиатура телефона ещё набирает слово
            if (e.key === 'Enter' && found && list[0]) onOpen(list[0].id, e.ctrlKey);
            if (e.key === 'Escape') setQ('');
          }}
        />
        {!native.reviewOnly() && (
          <button className="dk-icon" title="Новая заметка (Ctrl+N)" onClick={() => onCreate(null, 'note')}>
            ✎
          </button>
        )}
        {native.available() && (
          <button className="dk-icon" title="Открыть файл .md с диска (Ctrl+Shift+O) — правится на месте, в хранилище не переносится" onClick={onOpenFiles}>
            📂
          </button>
        )}
      </div>
      {filtering && (
        <div className="dk-chosen">
          {chosen.map((t) => (
            <button key={t} className="kb-tag" title="Убрать из отбора" onClick={() => setSel(toggleTag(sel, t))}>
              #{t} ×
            </button>
          ))}
          <button className="link-btn small" onClick={() => setSel(new Map())}>
            сбросить
          </button>
        </div>
      )}
      <div className="dk-filters">
        <button className={`dk-chip ${onlyFiles ? 'on' : ''}`} title="Только заметки с файлами и сами файлы" onClick={() => setOnlyFiles(!onlyFiles)}>
          📎 с файлами
        </button>
        <select className="dk-sort" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortBy)} title="Порядок в дереве и списке">
          <option value="title">↕ по названию</option>
          <option value="updated">↕ сначала свежие</option>
          <option value="files">↕ больше файлов</option>
        </select>
      </div>
      {flat ? (
        <>
          <div className="dk-count muted small">{found ? `найдено: ${total}` : onlyFiles && !chosen.length ? `с файлами: ${total}` : `отобрано: ${total}`}</div>
          <div className="dk-list">
            {list.slice(0, shown).map((n) => {
              const h = hit.get(n.id);
              const t = n.type ?? 'note';
              return (
                <button
                  key={n.id}
                  className={`dk-row ${n.id === activeId ? 'on' : ''}`}
                  onClick={(e) => onOpen(n.id, e.ctrlKey || e.metaKey)}
                  onAuxClick={(e) => e.button === 1 && onOpen(n.id, true)}
                  dir="auto"
                >
                  <span className="dk-row-title">
                    {t !== 'note' && <span className={`type-badge type-${t}`}>{TYPE_BADGE[t]}</span>}
                    {n.title || 'Без названия'}
                    {filesOf.get(n.id) ? <span className="dk-files-badge" title="Файлов в заметке">📎{filesOf.get(n.id)}</span> : null}
                  </span>
                  {h?.snippet && (
                    <span className="dk-snippet">
                      <Marked text={h.snippet} marks={h.marks} />
                    </span>
                  )}
                </button>
              );
            })}
            {total > shown && (
              <button className="btn btn-small dk-more" onClick={() => setShown((x) => x + PAGE)}>
                Ещё {total - shown}
              </button>
            )}
          </div>
        </>
      ) : (
        <FolderTree
          notes={treeHide.size ? notes.filter((n) => !treeHide.has(n.id)) : notes}
          relations={relations}
          visible={treeVisible}
          iconOf={iconOf}
          filesOf={filesOf}
          phoneOf={phoneOf}
          sortBy={sortBy}
          isService={isService}
          activeId={activeId}
          onOpen={onOpen}
          onCreate={onCreate}
          onMove={onMove}
          open={open}
          setOpen={setOpen}
          onMenu={onTreeMenu}
          selected={treeSel}
          onSelect={setTreeSel}
          onMoveMany={onMoveMany}
          onSelMenu={onSelMenu}
        />
      )}
      {!native.web() && (
      <>
      <div className="dk-scope small">
        <label title="Здоровье, документы, контакты, места, пароли — то, что заводит секретарь">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> показать служебное
          {!showAll && hiddenCount > 0 ? <span className="muted"> · скрыто {hiddenCount}</span> : null}
        </label>
        <button className={`dk-icon ${foldersOpen ? 'on' : ''}`} title="Какие папки — служебные" onClick={() => setFoldersOpen((v) => !v)}>
          ⚙
        </button>
      </div>
      {foldersOpen && (
        <div className="dk-folders small">
          <div className="muted">Служебные папки — их заметки не видны в Базе:</div>
          {topFolders.map((f) => (
            <label key={f}>
              <input
                type="checkbox"
                checked={isHidden(f)}
                onChange={(e) =>
                  setHiddenFolders(e.target.checked ? [...hiddenFolders, f] : hiddenFolders.filter((x) => x.toLowerCase() !== f.toLowerCase()))
                }
              />{' '}
              {f}
            </label>
          ))}
          <div className="muted">Отдельную заметку можно показать или спрятать кнопкой 👁 у неё самой.</div>
        </div>
      )}
      </>
      )}
      <div className="dk-status small muted">
        {STATUS[status]}
        {phoneBusy ? ` · 📱 ${phoneBusy}` : ''}
      </div>
    </aside>
  );
}

/** Страница в браузере: какое хранилище открыто и куда ещё входили (их помнит src/vychitka/main.tsx). */
function WebStoresButton() {
  const menu = useMenu();
  const st = native.webStores();
  if (!st) return null;
  return (
    <button
      className="dk-vault"
      title="Хранилище: перейти в другое, где уже входили, или войти в новое"
      onClick={(e) =>
        menu(e, [
          ...st.others.map((o) => ({ label: o.label, icon: '🗄', run: o.open })),
          ...(st.others.length ? ['sep' as const] : []),
          { label: 'Войти в другое хранилище…', icon: '＋', run: st.login },
          ...(st.forget ? [{ label: 'Забыть это хранилище в этом браузере', icon: '✕', danger: true, run: st.forget }] : []),
          ...(st.extra?.length ? ['sep' as const, ...st.extra] : []),
        ])
      }
    >
      🗄 {st.current} ▾
    </button>
  );
}

/** Вкладка «Теги» справа: дерево по фасетам с числами; галочка — в отбор (список — слева). */
function TagsPanel({
  facets,
  sel,
  setSel,
  cards,
  onCard,
}: {
  facets: Facets;
  sel: Selection;
  setSel: (s: Selection) => void;
  cards: ReturnType<typeof tagCards>;
  onCard: (tag: string) => void;
}) {
  const kb = useKb()!;
  const [q, setQ] = useState('');
  const found = q.trim() ? searchTags(kb.index, cards, q) : [];
  const rename = (tag: string) => {
    const next = prompt(`Новое имя тега «${tag}».\nЕсли такой тег уже есть — теги сольются.`, tag);
    if (next && normTag(next).toLowerCase() !== tag.toLowerCase()) kb.renameTag(tag, normTag(next));
  };
  return (
    <div className="dk-tags-panel">
      <input className="dk-search" placeholder="🔍 тег или синоним…" value={q} onChange={(e) => setQ(e.target.value)} dir="auto" />
      {found.length > 0 && (
        <div className="dk-chosen">
          {found.map((t) => (
            <button
              key={t}
              className="kb-tag"
              onClick={() => {
                setSel(toggleTag(sel, t));
                setQ('');
              }}
            >
              #{t}
            </button>
          ))}
        </div>
      )}
      {facets.facets.length === 0 && <p className="muted small">Тегов пока нет. Тег ставится в шапке заметки или в тексте: #тема/фикх</p>}
      {facets.facets.map(({ facet, values }) => (
        <section key={facet || '—'}>
          <h4>{facet === OTHER ? 'прочее' : facet}</h4>
          <TagTree nodes={values} sel={sel} onToggle={(t) => setSel(toggleTag(sel, t))} onCard={onCard} onRename={rename} />
        </section>
      ))}
    </div>
  );
}

function Marked({ text, marks }: { text: string; marks: [number, number][] }) {
  const out: React.ReactNode[] = [];
  let at = 0;
  marks.forEach(([s, e], i) => {
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={i}>{text.slice(s, e)}</mark>);
    at = e;
  });
  out.push(text.slice(at));
  return <>{out}</>;
}

/** Правая колонка: оглавление, кто ссылается сюда, комментарии. */
function Context({ note }: { note: Note }) {
  const kb = useKb()!;
  const headings = kb.index.parsed.get(note.id)?.headings ?? [];
  // комментарии и ссылки — на своих вкладках правой панели (💬 и 🔗, их рисует NotePane)
  return (
    <div className="dk-context">
      <section>
        <h4>Оглавление</h4>
        {/* чего нет — сказать, а не молчать: иначе непонятно, для чего вкладка */}
        {headings.length === 0 && (
          <p className="muted small dk-context-none">Заголовков нет. Строка с # в начале станет заголовком и появится здесь — щелчок переносит к ней.</p>
        )}
        {headings.map((h, i) => (
          <button
            key={i}
            className="dk-outline"
            style={{ paddingInlineStart: (h.level - 1) * 12 + 4 }}
            onClick={() => kb.open({ id: note.id, heading: h.text })}
            dir="auto"
          >
            {h.text}
          </button>
        ))}
      </section>
    </div>
  );
}

const ICONS = ['📕', '📗', '📘', '📙', '📜', '📖', '🕌', '📿', '⭐', '💡', '❗', '❓', '🔖', '🧩', '🗂', '📝'];

/** Шапка файла хранилища: иконка, теги, свойства — в его карточку (`X.md` рядом). */
function CardBar({ file, card, onPatch, onOpenCard }: { file: Note; card?: Note; onPatch: (p: Partial<Note>) => void; onOpenCard: () => void }) {
  const menu = useMenu();
  const [tag, setTag] = useState('');
  const tags = card?.tags ?? [];
  const icon = (card?.props?.icon as string) || '';
  const add = () => {
    const t = tag.trim().replace(/^#/, '').replace(/\s+/g, '-');
    setTag('');
    if (t && !tags.includes(t)) onPatch({ tags: [...tags, t] });
  };
  return (
    <div className="dk-cardbar" dir="auto">
      <button
        className="dk-icon"
        title="Иконка файла"
        onClick={(e) =>
          menu(e, [
            ...ICONS.map((i) => ({ label: i, icon: i, run: () => onPatch({ props: { ...(card?.props ?? {}), icon: i } }) })),
            'sep' as const,
            { label: 'Своя…', icon: '✏️', run: () => { const i = prompt('Иконка (любой значок)', icon)?.trim(); if (i) onPatch({ props: { ...(card?.props ?? {}), icon: i } }); } },
            { label: 'Без своей иконки', icon: '✕', run: () => { const { icon: _i, ...rest } = card?.props ?? {}; void _i; onPatch({ props: rest }); }, disabled: !icon },
          ])
        }
      >
        {icon || '🙂'}
      </button>
      {tags.map((t) => (
        <span key={t} className="kb-tag">
          #{t}
          <button className="tag-x" title="Убрать тег" onClick={() => onPatch({ tags: tags.filter((x) => x !== t) })}>
            ×
          </button>
        </span>
      ))}
      <input className="dk-tag-input" list="dk-tag-names" placeholder="+ тег" value={tag} onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} onBlur={() => tag.trim() && add()} />
      {card && <PropsView note={card} />}
      <span className="dk-spacer" />
      <button className="dk-tool wide" title="Карточка файла: свойства, заметки о нём (обычная заметка рядом с ним)" onClick={onOpenCard}>
        📝 {card ? 'Карточка' : 'Завести карточку'}
      </button>
      <span className="muted small">{file.vault?.path}</span>
    </div>
  );
}

export type SortBy = 'title' | 'updated' | 'files';
/** Порядок заметок: по названию, по свежести, по числу файлов (поровну — по названию). */
export function sorter(by: SortBy, filesOf: Map<string, number>) {
  const t = (a: Note, b: Note) => (a.title || '').localeCompare(b.title || '', 'ru');
  if (by === 'updated') return (a: Note, b: Note) => b.updatedAt - a.updatedAt || t(a, b);
  if (by === 'files') return (a: Note, b: Note) => (filesOf.get(b.id) ?? 0) - (filesOf.get(a.id) ?? 0) || t(a, b);
  return t;
}
