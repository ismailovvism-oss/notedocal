// Окна рядом (21.11.2026): первое окно — статья как есть («было»), дальше сколько угодно окон с
// ролью 🤖 «вариант ИИ» (читается) или ✍ «своё» (тот же редактор, что у заметки). Каждое окно —
// целый текст со своей прокруткой: вариант может быть переработан как угодно — сокращён,
// переставлен, слит, — раскладки по строкам нет. Щёлкнули абзац (или стоит курсор) — в других
// окнах подсвечивается самый похожий абзац, где бы он ни стоял, и окно к нему прокручивается
// (src/lib/kb/compare.ts, bestMatch).
//
// Откуда окно: Claude в окне по заданию (из «было» или из любого окна — переработать ещё раз),
// Claude из терминала (`zametki сравнение добавить …` — окно появляется за несколько секунд),
// вставить текст целиком (готовое исправление из чата — откуда угодно), из файла, пустое, копия.
// → у абзаца (или «→ в моё» у выделенного) вставляет его в окно ★ у курсора; «✓ Сделать
// основным» — окно становится текстом статьи, замечания автора едут за своими абзацами (asMain).
//
// Где лежит: `.zametki/сравнение/<путь статьи без .md>/` в хранилище — `столбцы.json`, по файлу на
// окно, `архив/`. Папка с точкой: ни в дереве, ни на телефоне её нет.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import LiveEditor from '../components/LiveEditor';
import type { LiveEditorHandle } from '../components/liveEditorTypes';
import { renderMarkdown } from '../lib/markdown';
import type { KbIndex } from '../lib/kb/index';
import {
  arabicChanged,
  asMain,
  bestMatch,
  compareDir,
  parseManifest,
  piecesOf,
  plainForClaude,
  similarity,
  spansOf,
  upsertColumn,
  type Column,
  type Manifest,
  type Piece,
  type Role,
} from '../lib/kb/compare';
import { extApi, native, vaultApi } from './native';
import { arabicRuns } from './Preview';
import { useMenu } from './Menu';

const POLL = 3000;
const FRONT = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const BASE = '';

/** Метка времени для архива: «2026-11-21 17-40-05». */
function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
const safe = (s: string) => s.replace(/[\\/:*?"<>|]/g, ' ').trim();
const none = () => ({}) as Record<string, string>;

/** Окно для чтения («было», вариант ИИ): абзацы, → у каждого, «→ в моё» у выделенного. */
function ReadWin({
  id,
  pieces,
  html,
  hot,
  mark,
  canTake,
  onTake,
  onPick,
}: {
  id: string;
  pieces: Piece[];
  html: (raw: string) => string;
  /** Абзац, по которому щёлкнули здесь. */
  hot: number;
  /** Похожий на щёлкнутый в другом окне — подсветить и показать. */
  mark: number;
  canTake: boolean;
  /** block — абзацы целиком (вставить отдельным абзацем), иначе — слова у курсора. */
  onTake: (text: string, block: boolean) => void;
  onPick: (i: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<{ text: string; top: number; block: boolean } | null>(null);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>(`[data-i="${mark}"]`);
    if (el && box.current) box.current.scrollTo({ top: el.offsetTop - box.current.clientHeight / 3, behavior: 'smooth' });
  }, [mark]);
  /** Выделили в этом окне — кнопка «→ в моё»: внутри одного абзаца — выделенные слова, через
   *  абзацы или абзац целиком — абзацы как есть (с разметкой). */
  const onUp = () => {
    const s = window.getSelection();
    const b = box.current;
    if (!s || s.isCollapsed || !b || !b.contains(s.anchorNode) || !b.contains(s.focusNode)) return setSel(null);
    const blockOf = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>('[data-i]');
    const a = blockOf(s.anchorNode);
    const z = blockOf(s.focusNode);
    if (!a || !z) return setSel(null);
    const [i, j] = [Number(a.dataset.i), Number(z.dataset.i)].sort((x, y) => x - y);
    const words = s.toString().trim();
    const whole = i !== j || words.replace(/\s+/g, ' ') === (a.innerText ?? '').trim().replace(/\s+/g, ' ');
    const text = whole
      ? pieces
          .slice(i, j + 1)
          .map((p) => p.raw)
          .join('\n\n')
      : words;
    const r = s.getRangeAt(0).getBoundingClientRect();
    setSel({ text, block: whole, top: r.bottom - b.getBoundingClientRect().top + b.scrollTop + 4 });
  };
  return (
    <div className="cmp-body" ref={box} onMouseUp={onUp} data-win={id}>
      {pieces.map((p, i) => (
        <div key={i} data-i={i} className={`cmp-blk ${i === hot ? 'hot' : ''} ${i === mark ? 'match' : ''}`} onClick={() => onPick(i)}>
          <div className="cmp-html md" dir="auto" dangerouslySetInnerHTML={{ __html: html(p.raw) }} />
          {p.notes.length > 0 && (
            <span className="cmp-notes" title={p.notes.map((n) => n.text).join('\n')}>
              ✎ {p.notes.length}
            </span>
          )}
          {canTake && (
            <button
              className="cmp-take"
              title="Этот абзац — в окно ★, к курсору"
              onClick={(e) => {
                e.stopPropagation();
                onTake(p.raw, true);
              }}
            >
              →
            </button>
          )}
        </div>
      ))}
      {!pieces.length && <div className="muted small cmp-empty">пусто</div>}
      {sel && canTake && (
        <button
          className="cmp-selbtn"
          style={{ top: sel.top }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onTake(sel.text, sel.block);
            setSel(null);
            window.getSelection()?.removeAllRanges();
          }}
        >
          → в моё
        </button>
      )}
    </div>
  );
}

export function Compare({
  path,
  base,
  index,
  noteId,
  locked,
  onMakeMain,
  onClose,
}: {
  /** Путь статьи в хранилище. */
  path: string;
  /** Текст статьи сейчас (без шапки) — окно «было». */
  base: string;
  index: KbIndex;
  noteId: string;
  /** Claude из терминала сейчас правит статью (вычитка) — «сделать основным» нельзя. */
  locked: boolean;
  onMakeMain: (text: string) => void;
  onClose: () => void;
}) {
  const dir = compareDir(path);
  const LIST = `${dir}/столбцы.json`;
  const menu = useMenu();
  const [man, setMan] = useState<Manifest | null>(null);
  // тексты окон: у своих — как сейчас в редакторе
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [task, setTask] = useState('');
  const [from, setFrom] = useState(BASE); // что переделывать: «было» или id окна
  const [paste, setPaste] = useState<{ col: string | null; text: string } | null>(null);
  // абзац, на котором остановились: в каком окне и его текст
  const [focus, setFocus] = useState<{ win: string; raw: string; i: number } | null>(null);
  const seenList = useRef('');
  const manRef = useRef<Manifest | null>(null);
  manRef.current = man;
  const textsRef = useRef(texts);
  textsRef.current = texts;
  const dirty = useRef(new Set<string>());
  const editors = useRef(new Map<string, React.MutableRefObject<LiveEditorHandle | null>>());
  const handleOf = (id: string) => {
    let h = editors.current.get(id);
    if (!h) editors.current.set(id, (h = { current: null }));
    return h;
  };
  // где курсор в своих окнах (чтобы вставлять туда, где остановились)
  const cursors = useRef(new Map<string, number>());

  const writeList = async (m: Manifest) => {
    const raw = JSON.stringify(m, null, 1);
    seenList.current = raw;
    manRef.current = m;
    setMan(m);
    await vaultApi.write(LIST, raw);
  };

  // открыть: список окон и их тексты
  useEffect(() => {
    let alive = true;
    (async () => {
      const raw = (await vaultApi.read([LIST]).catch(none))[LIST] ?? '';
      const m = parseManifest(raw);
      const files = m.columns.length ? await vaultApi.read(m.columns.map((c) => `${dir}/${c.file}`)).catch(none) : {};
      if (!alive) return;
      seenList.current = raw;
      manRef.current = m;
      setMan(m);
      setTexts(Object.fromEntries(m.columns.map((c) => [c.id, files[`${dir}/${c.file}`] ?? ''])));
    })();
    return () => {
      alive = false;
    };
  }, [LIST, dir]);

  // окно положили снаружи (Claude из терминала) — подхватить
  useEffect(() => {
    const t = setInterval(async () => {
      const m0 = manRef.current;
      if (!m0) return;
      const raw = (await vaultApi.read([LIST]).catch(none))[LIST] ?? '';
      if (!raw || raw === seenList.current) return;
      seenList.current = raw;
      const m = parseManifest(raw);
      const changed = m.columns.filter((c) => !m0.columns.some((o) => o.id === c.id && o.at >= c.at));
      const files = changed.length ? await vaultApi.read(changed.map((c) => `${dir}/${c.file}`)).catch(none) : {};
      manRef.current = m;
      setMan(m);
      if (!changed.length) return;
      for (const c of changed) dirty.current.delete(c.id);
      setTexts((x) => ({ ...x, ...Object.fromEntries(changed.map((c) => [c.id, files[`${dir}/${c.file}`] ?? ''])) }));
      setMsg(`Пришло со стороны: ${changed.map((c) => `«${c.name}»`).join(', ')}`);
    }, POLL);
    return () => clearInterval(t);
  }, [LIST, dir]);

  // своё — в файл через секунду после правки и при закрытии
  const saveDirty = useCallback(async () => {
    const m = manRef.current;
    if (!m || !dirty.current.size) return;
    const ids = [...dirty.current];
    dirty.current.clear();
    const now = Date.now();
    for (const id of ids) {
      const c = m.columns.find((x) => x.id === id);
      if (c) await vaultApi.write(`${dir}/${c.file}`, textsRef.current[id] ?? '').catch((e) => setMsg(`«${c.name}» не сохранилось: ${(e as Error).message}`));
    }
    await writeList({ ...m, columns: m.columns.map((c) => (ids.includes(c.id) ? { ...c, at: now } : c)) }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dir]);
  useEffect(() => {
    if (!dirty.current.size) return;
    const t = setTimeout(() => void saveDirty(), 900);
    return () => clearTimeout(t);
  }, [texts, saveDirty]);
  useEffect(() => () => void saveDirty(), [saveDirty]);
  const edit = (id: string, v: string) => {
    if ((textsRef.current[id] ?? '') === v) return;
    dirty.current.add(id);
    setTexts((x) => ({ ...x, [id]: v }));
  };

  /** Новое окно с текстом (или заменить текст окна `id`). */
  async function putColumn(name: string, role: Role, text: string, opts: { task?: string; id?: string; target?: boolean } = {}) {
    const m = manRef.current ?? { columns: [] };
    const old = opts.id ? m.columns.find((c) => c.id === opts.id) : undefined;
    let next: Manifest;
    let col: Column;
    if (old) {
      col = { ...old, role, at: Date.now(), ...(opts.task !== undefined ? { task: opts.task } : {}) };
      await vaultApi.move(`${dir}/${old.file}`, `${dir}/архив/${stamp()} ${safe(old.name)}.md`).catch(() => {});
      next = { ...m, columns: m.columns.map((c) => (c.id === old.id ? col : c)) };
    } else {
      let nm = name;
      for (let i = 2; m.columns.some((c) => c.name.toLowerCase() === nm.toLowerCase()); i++) nm = `${name} ${i}`;
      const r = upsertColumn(m, nm, role, Date.now(), opts.task);
      next = r.m;
      col = r.col;
    }
    if (opts.target) next = { ...next, target: col.id };
    try {
      await vaultApi.write(`${dir}/${col.file}`, text);
    } catch (e) {
      setMsg(`Окно не записалось: ${(e as Error).message}`);
      return null;
    }
    dirty.current.delete(col.id);
    setTexts((x) => ({ ...x, [col.id]: text }));
    await writeList(next);
    return col;
  }
  async function dropColumn(c: Column) {
    if (!confirm(`Убрать окно «${c.name}»? Его текст останется в архиве рядом со статьёй.`)) return;
    const m = manRef.current!;
    await saveDirty();
    await vaultApi.move(`${dir}/${c.file}`, `${dir}/архив/${stamp()} ${safe(c.name)}.md`).catch(() => {});
    dirty.current.delete(c.id);
    editors.current.delete(c.id);
    await writeList({ ...m, columns: m.columns.filter((x) => x.id !== c.id), target: m.target === c.id ? undefined : m.target });
  }
  async function patchColumn(c: Column, patch: Partial<Column>) {
    const m = manRef.current!;
    await writeList({ ...m, columns: m.columns.map((x) => (x.id === c.id ? { ...x, ...patch } : x)) });
  }
  const baseText = () =>
    piecesOf(base)
      .map((p) => p.raw)
      .join('\n\n');

  /** → и «→ в моё»: текст — в окно ★ у курсора (отдельным абзацем, если это абзацы). Окна ★ нет —
   *  первое своё; своего нет — заводится «моё». */
  async function take(text: string, block: boolean) {
    const m = manRef.current!;
    let c = m.columns.find((x) => x.id === m.target && x.role === 'своё') ?? m.columns.find((x) => x.role === 'своё');
    if (!c) {
      await putColumn('моё', 'своё', text + '\n', { target: true });
      return;
    }
    if (m.target !== c.id) await writeList({ ...m, target: c.id });
    const h = editors.current.get(c.id)?.current;
    const cur = textsRef.current[c.id] ?? '';
    const at = Math.min(cursors.current.get(c.id) ?? cur.length, cur.length);
    const before = cur.slice(0, at);
    const after = cur.slice(at);
    // абзацы — отдельным абзацем; слова — в строку, через пробел
    const pre = !block ? (before && !/\s$/.test(before) ? ' ' : '') : !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const post = !block ? (after && !/^[\s.,;:!?»)]/.test(after) ? ' ' : '') : !after || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
    const insert = pre + text + post;
    if (h) h.apply({ from: at, to: at, insert }, at + insert.length - post.length);
    else edit(c.id, before + insert + after);
    cursors.current.set(c.id, at + insert.length - post.length);
  }

  async function ask() {
    const t = task.trim();
    if (!t) return setMsg('Напишите, что сделать: «упрости для подростка», «сократи вдвое», «перепиши слогом классиков»…');
    const src = from ? manRef.current?.columns.find((c) => c.id === from) : undefined;
    const text = src ? (textsRef.current[src.id] ?? '') : plainForClaude(base);
    if (!text.trim()) return setMsg(`Окно «${src?.name}» пусто — Claude нечего переделывать`);
    const what = src ? `«${src.name}»` : 'статью';
    setMsg('');
    setBusy(`Claude переделывает ${what}…`);
    const res = await native.rework(text, t, (p) => setBusy(`Claude переделывает ${what} — часть ${p.replace('/', ' из ')}…`));
    setBusy('');
    if (!res.trim()) return setMsg('Claude не ответил. Попробуйте ещё раз; если не выходит — перезапустите окно «База» (переделка в нём появилась 21.11.2026).');
    const words = t.split(/\s+/);
    await putColumn(`Claude: ${words.slice(0, 4).join(' ')}${words.length > 4 ? '…' : ''}`, 'ии', res, { task: src ? `${t} (из «${src.name}»)` : t });
  }

  async function makeMain(c: Column) {
    const text0 = textsRef.current[c.id] ?? '';
    if (!text0.trim()) return setMsg(`«${c.name}» пусто.`);
    if (locked) return setMsg('Claude сейчас правит эту статью (вычитка) — подождите, пока закончит.');
    const others = manRef.current!.columns.filter((x) => x.id !== c.id).map((x) => textsRef.current[x.id] ?? '');
    const text = asMain(base, text0, others);
    const ar = arabicChanged(base, text);
    const arNote = ar.length ? `\n\n⚠ Арабский текст в нём не такой, как в статье, в ${ar.length} ${ar.length === 1 ? 'месте' : 'местах'}:\n${ar.slice(0, 5).join('\n')}${ar.length > 5 ? '\n…' : ''}` : '';
    if (!confirm(`Сделать «${c.name}» текстом статьи?\n\nПрежний текст сохранится в архиве рядом со статьёй. Замечания автора поедут за своими абзацами (нет похожего абзаца — в общие), сноски и общие замечания — на месте.${arNote}`)) return;
    try {
      await saveDirty();
      await vaultApi.write(`${dir}/архив/${stamp()} было.md`, base);
    } catch (e) {
      return setMsg(`Архив не записался, статья не тронута: ${(e as Error).message}`);
    }
    onMakeMain(text);
    setMsg(`«${c.name}» — теперь текст статьи. Прежний — в архиве рядом.`);
  }

  async function fromFile(col: Column | null) {
    if (!extApi.canChoose()) return setMsg('Окно выбора файла — только в окне на компьютере');
    const [f] = await extApi.choose();
    if (!f) return;
    try {
      const r = await extApi.read(f.path);
      const name = f.path.split('/').pop()!.replace(/\.md$/i, '');
      await putColumn(col?.name ?? name, col?.role ?? 'ии', r.text.replace(FRONT, ''), { id: col?.id });
    } catch (e) {
      setMsg(`Не прочиталось: ${(e as Error).message}`);
    }
  }
  const rename = (c: Column) => {
    const nm = prompt('Название окна', c.name)?.trim();
    if (nm && nm !== c.name) void patchColumn(c, { name: nm });
  };
  const toTask = () => document.querySelector<HTMLTextAreaElement>('.cmp-task')?.focus();

  function addMenu(e: React.MouseEvent) {
    menu(e, [
      { label: 'Вставить текст целиком… (готовое исправление — откуда угодно)', icon: '📋', run: () => setPaste({ col: null, text: '' }) },
      { label: 'Из файла…', icon: '📂', run: () => void fromFile(null) },
      { label: 'Пустое — собирать своё', icon: '✍', run: () => void putColumn('моё', 'своё', '', { target: true }) },
      { label: 'Копия «было» — править своё', icon: '⧉', run: () => void putColumn('моё', 'своё', baseText(), { target: true }) },
      'sep',
      { label: 'Попросить Claude… (задание — сверху)', icon: '✨', run: toTask },
    ]);
  }
  function colMenu(e: React.MouseEvent, c: Column) {
    menu(e, [
      { label: 'Переименовать…', icon: '✏️', run: () => rename(c) },
      {
        label: c.role === 'ии' ? 'Сделать своим — править в окне' : 'Пометить вариантом ИИ — только читать',
        icon: c.role === 'ии' ? '✍' : '🤖',
        run: () => void patchColumn(c, { role: c.role === 'ии' ? 'своё' : 'ии' }),
      },
      { label: 'Собирать сюда (→ и «→ в моё» вставляют в это окно)', icon: '★', disabled: c.role !== 'своё', run: () => void writeList({ ...manRef.current!, target: c.id }) },
      'sep',
      {
        label: 'Переработать его с Claude… (задание — сверху)',
        icon: '✨',
        run: () => {
          setFrom(c.id);
          toTask();
        },
      },
      { label: 'Заменить текстом целиком…', icon: '📋', run: () => setPaste({ col: c.id, text: '' }) },
      { label: 'Заменить из файла…', icon: '📂', run: () => void fromFile(c) },
      { label: 'Копия — своим окном', icon: '⧉', run: () => void putColumn(`${c.name} — копия`, 'своё', textsRef.current[c.id] ?? '', { target: true }) },
      'sep',
      { label: 'Сделать основным — текстом статьи', icon: '✓', run: () => void makeMain(c) },
      { label: 'Убрать окно', icon: '🗑', danger: true, run: () => void dropColumn(c) },
    ]);
  }

  // отрисованные абзацы запоминаются по тексту
  const cache = useRef(new Map<string, string>());
  const html = useCallback(
    (raw: string) => {
      let h = cache.current.get(raw);
      if (h === undefined) {
        // номер сноски — значком, как в просмотре
        h = arabicRuns(renderMarkdown(raw.replace(/\[\^([^\]\s]+)\](?!:)/g, '<sup class="kb-fn">$1</sup>'), { index, noteId }));
        if (cache.current.size > 3000) cache.current.clear();
        cache.current.set(raw, h);
      }
      return h;
    },
    [index, noteId],
  );

  // абзацы окон для чтения и похожий на тот, где остановились
  const basePieces = useMemo(() => piecesOf(base), [base]);
  const pieces = useMemo(() => Object.fromEntries((man?.columns ?? []).filter((c) => c.role === 'ии').map((c) => [c.id, piecesOf(texts[c.id] ?? '')])), [man, texts]);
  const sim = useMemo(() => similarity(), []);
  const matches = useMemo(() => {
    const out: Record<string, number> = {};
    if (!focus || !man) return out;
    if (focus.win !== BASE) out[BASE] = bestMatch(focus.raw, basePieces.map((p) => p.raw), sim);
    for (const c of man.columns) {
      if (c.id === focus.win) continue;
      if (c.role === 'ии') out[c.id] = bestMatch(focus.raw, (pieces[c.id] ?? []).map((p) => p.raw), sim);
      else {
        const sp = spansOf(textsRef.current[c.id] ?? '');
        const j = bestMatch(focus.raw, sp.map((x) => x.raw), sim);
        out[c.id] = j >= 0 ? sp[j].from : -1;
      }
    }
    return out;
    // свои окна пересчитываются, только когда меняется абзац, на котором остановились
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, man, basePieces, pieces, sim]);
  // своё окно — прокрутить к похожему абзацу, курсор не трогая
  useEffect(() => {
    for (const c of man?.columns ?? []) if (c.role === 'своё' && (matches[c.id] ?? -1) >= 0) editors.current.get(c.id)?.current?.reveal(matches[c.id]);
  }, [matches, man]);
  /** Курсор в своём окне встал в абзац — показать похожие в других окнах. */
  const cursorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onCursor = (id: string, pos: number) => {
    cursors.current.set(id, pos);
    clearTimeout(cursorTimer.current);
    cursorTimer.current = setTimeout(() => {
      const sp = spansOf(textsRef.current[id] ?? '');
      let i = -1;
      for (let k = 0; k < sp.length && sp[k].from <= pos; k++) i = k;
      if (i < 0) return;
      setFocus((f) => (f && f.win === id && f.i === i && f.raw === sp[i].raw ? f : { win: id, raw: sp[i].raw, i }));
    }, 250);
  };

  // арабский в окне ИИ, которого нет больше нигде — ни в статье, ни в других окнах: Claude мог
  // его изменить (или это новая цитата) — сверить
  const arabic = useMemo(() => {
    if (!man) return [] as { name: string; list: string[] }[];
    const all = man.columns.map((c) => texts[c.id] ?? '');
    return man.columns
      .map((c, k) => (c.role === 'ии' ? { name: c.name, list: arabicChanged([base, ...all.filter((_, x) => x !== k)].join('\n\n'), all[k]) } : null))
      .filter((x): x is { name: string; list: string[] } => !!x && x.list.length > 0);
  }, [man, texts, base]);

  if (!man) return <div className="cmp muted">Открываю сравнение…</div>;
  const cols = man.columns;
  const target = cols.find((c) => c.id === man.target && c.role === 'своё') ?? cols.find((c) => c.role === 'своё');

  return (
    <div className="cmp">
      <div className="cmp-bar">
        <textarea
          className="cmp-task"
          dir="auto"
          rows={2}
          value={task}
          placeholder="Задание Claude: «упрости для подростка», «сократи вдвое», «перепиши живее, доводы оставь»… Результат — новым окном"
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        <div className="cmp-acts">
          <label className="small">
            переделать{' '}
            <select value={from} onChange={(e) => setFrom(e.target.value)}>
              <option value={BASE}>«было»</option>
              {cols.map((c) => (
                <option key={c.id} value={c.id}>
                  «{c.name}»
                </option>
              ))}
            </select>
          </label>
          <button className="btn-primary" disabled={!!busy} onClick={() => void ask()} title="Claude в этом окне (claude -p, по подписке, как терминальный). Ctrl+Enter">
            ✨ Claude → новое окно
          </button>
          <button onClick={addMenu} title="Вставить готовый текст, из файла, пустое, копия «было»">
            ＋ окно ▾
          </button>
          <span className="dk-spacer" />
          <button onClick={onClose} title="Вернуться к статье. Окна останутся до следующего раза">
            ✕ Закрыть
          </button>
        </div>
      </div>
      {busy && <div className="cmp-msg busy">{busy} Длинная статья — несколько минут; работать можно дальше.</div>}
      {msg && (
        <div className="cmp-msg" onClick={() => setMsg('')} title="Щёлкните, чтобы убрать">
          {msg}
        </div>
      )}
      {arabic.map((a) => (
        <div key={a.name} className="cmp-msg warn" title={a.list.join('\n')}>
          ⚠ В «{a.name}» арабский текст изменён или добавлен в {a.list.length} {a.list.length === 1 ? 'месте' : 'местах'} — сверьте (наведите мышь — какие).
        </div>
      ))}
      {paste && (
        <div className="cmp-paste">
          <div className="small">
            {paste.col ? `Заменить «${cols.find((c) => c.id === paste.col)?.name}» этим текстом` : 'Новое окно из текста'} — вставьте (Ctrl+V) готовый вариант: исправление Claude из чата, из
            письма, откуда угодно.
          </div>
          <textarea autoFocus dir="auto" value={paste.text} onChange={(e) => setPaste({ ...paste, text: e.target.value })} placeholder="Вставьте текст сюда…" />
          <div className="cmp-acts">
            <button
              className="btn-primary"
              disabled={!paste.text.trim()}
              onClick={() => {
                const c = paste.col ? cols.find((x) => x.id === paste.col) : undefined;
                const nm = c?.name ?? (prompt('Название окна', 'вставлено')?.trim() || 'вставлено');
                void putColumn(nm, c?.role ?? 'ии', paste.text.replace(FRONT, ''), { id: c?.id });
                setPaste(null);
              }}
            >
              Готово
            </button>
            <button onClick={() => setPaste(null)}>Отмена</button>
          </div>
        </div>
      )}
      <div className="cmp-wins">
        <div className="cmp-win">
          <div className="cmp-head">
            <span className="cmp-role">📄</span>
            <span className="cmp-name">Было — статья</span>
          </div>
          <ReadWin
            id={BASE}
            pieces={basePieces}
            html={html}
            hot={focus?.win === BASE ? focus.i : -1}
            mark={matches[BASE] ?? -1}
            canTake
            onTake={(t, b) => void take(t, b)}
            onPick={(i) => setFocus({ win: BASE, raw: basePieces[i].raw, i })}
          />
        </div>
        {cols.map((c) => (
          <div key={c.id} className={`cmp-win ${target?.id === c.id ? 'target' : ''}`}>
            <div className="cmp-head" title={c.task ? `Задание: ${c.task}` : undefined}>
              <span className="cmp-role" title={c.role === 'ии' ? 'Вариант ИИ — только читать' : 'Своё — правится прямо здесь'}>
                {c.role === 'ии' ? '🤖' : '✍'}
              </span>
              <span className="cmp-name" onDoubleClick={() => rename(c)} title="Двойной щелчок — переименовать">
                {c.name}
              </span>
              {c.role === 'своё' && (
                <button
                  className={`cmp-star ${target?.id === c.id ? 'on' : ''}`}
                  title={target?.id === c.id ? 'Сюда вставляют → и «→ в моё»' : 'Собирать сюда: → и «→ в моё» будут вставлять в это окно'}
                  onClick={() => void writeList({ ...man, target: c.id })}
                >
                  ★
                </button>
              )}
              <button className="cmp-main" disabled={locked} title="Это окно станет текстом статьи; прежний — в архив рядом" onClick={() => void makeMain(c)}>
                ✓ основным
              </button>
              <button className="cmp-colmenu" title="Что сделать с окном" onClick={(e) => colMenu(e, c)}>
                ▾
              </button>
            </div>
            {c.role === 'ии' ? (
              <ReadWin
                id={c.id}
                pieces={pieces[c.id] ?? []}
                html={html}
                hot={focus?.win === c.id ? focus.i : -1}
                mark={matches[c.id] ?? -1}
                canTake
                onTake={(t, b) => void take(t, b)}
                onPick={(i) => setFocus({ win: c.id, raw: pieces[c.id][i].raw, i })}
              />
            ) : (
              <div className="cmp-body cmp-edit">
                <LiveEditor
                  key={c.id}
                  value={texts[c.id] ?? ''}
                  onChange={(v) => edit(c.id, v)}
                  noteId={noteId}
                  placeholder="Пусто. Нажмите → у абзаца в другом окне (или выделите и «→ в моё») — вставится сюда, где курсор. Или пишите своё."
                  voice={false}
                  actions={false}
                  handle={handleOf(c.id)}
                  onCursor={(pos) => onCursor(c.id, pos)}
                  className="dk-editor cmp-editor"
                />
              </div>
            )}
          </div>
        ))}
        <button className="cmp-addwin" title="Добавить окно" onClick={addMenu}>
          ＋
        </button>
      </div>
      {!cols.length && (
        <div className="cmp-msg">
          Окон пока нет. Напишите задание сверху и нажмите «✨ Claude → новое окно» или «＋ окно» — вставить готовый вариант, из файла, пустое для своего. Claude из терминала кладёт
          свой вариант командой <code>zametki сравнение добавить …</code>.
        </div>
      )}
    </div>
  );
}
