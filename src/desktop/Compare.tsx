// Сравнение рядом (21.11.2026): первая колонка — статья как есть («было»), дальше сколько угодно
// колонок-вариантов с ролью «ИИ» (читаются) или «своё» (правятся прямо в колонке). Абзацы всех
// колонок стоят строками против абзацев «было» и листаются вместе (src/lib/kb/compare.ts, layout).
//
// Откуда колонка: Claude в окне по заданию (из «было» или из любой колонки — переработать ещё
// раз), Claude из терминала (`zametki сравнение добавить …` — окно замечает за несколько секунд),
// вставить текст целиком (готовое исправление Claude из чата, из почты — откуда угодно), из файла,
// пустая, копия. Кнопка → у абзаца несёт его в колонку «★ собираю сюда»; «✓ Сделать основным» —
// колонка становится текстом статьи, прежний текст уходит в архив.
//
// Где лежит: `.zametki/сравнение/<путь статьи без .md>/` в хранилище — `столбцы.json`, по файлу на
// колонку, `архив/`. Папка с точкой: ни в дереве, ни на телефоне её нет.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown } from '../lib/markdown';
import type { KbIndex } from '../lib/kb/index';
import {
  arabicChanged,
  compareDir,
  joinCol,
  layout,
  parseManifest,
  piecesOf,
  plainForClaude,
  takeInto,
  upsertColumn,
  type CellKind,
  type Column,
  type Layout,
  type Manifest,
  type Role,
} from '../lib/kb/compare';
import { useLocalStorage } from '../lib/storage';
import { extApi, native, vaultApi } from './native';
import { arabicRuns } from './Preview';
import { useMenu } from './Menu';

const KIND: Record<CellKind, string> = { same: 'как в «было»', changed: 'переписан', added: 'новый абзац', removed: 'этого абзаца здесь нет', none: '' };
const POLL = 3000;
const FRONT = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** Ячейка своей колонки: высота — по тексту, без своей прокрутки. */
const Cell = memo(function Cell({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={ref} className="cmp-mine" dir="auto" value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)} rows={1} />;
});

/** Метка времени для архива: «2026-11-21 17-40-05». */
function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}
const safe = (s: string) => s.replace(/[\\/:*?"<>|]/g, ' ').trim();
const joined = (cells: string[]) => cells.filter((c) => c.trim()).join('\n\n');
const none = () => ({}) as Record<string, string>;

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
  /** Текст статьи сейчас (без шапки) — колонка «было». */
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
  const [lay, setLay] = useState<Layout | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [task, setTask] = useState('');
  const [from, setFrom] = useState(''); // что переделывать: '' — «было», иначе id колонки
  const [paste, setPaste] = useState<{ col: string | null; text: string } | null>(null);
  const [onlyDiff, setOnlyDiff] = useLocalStorage<boolean>('dk.cmp.onlyDiff', false);
  // список колонок, как он сейчас в файле: по нему видно, что поменялось снаружи
  const seenList = useRef('');
  const manRef = useRef<Manifest | null>(null);
  manRef.current = man;
  const layRef = useRef<Layout | null>(null);
  layRef.current = lay;
  const baseRef = useRef(base);
  const dirty = useRef(new Set<string>());

  /** Текст колонки сейчас — из её ячеек. */
  const textOf = (id: string) => {
    const k = manRef.current?.columns.findIndex((c) => c.id === id) ?? -1;
    return k >= 0 && layRef.current ? joined(layRef.current.cells[k] ?? []) : '';
  };
  /** Разложить заново: тексты колонок — нынешние, кроме новых из `fresh`. */
  const relayout = (m: Manifest, fresh: Record<string, string> = {}) => {
    const l = layLayout(baseRef.current, m, fresh);
    layRef.current = l;
    setLay(l);
  };
  const layLayout = (b: string, m: Manifest, fresh: Record<string, string>) => layout(b, m.columns.map((c) => fresh[c.id] ?? textOf(c.id)));
  const writeList = async (m: Manifest) => {
    const raw = JSON.stringify(m, null, 1);
    seenList.current = raw;
    manRef.current = m;
    setMan(m);
    await vaultApi.write(LIST, raw);
  };

  // открыть: список колонок и их тексты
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
      const l = layout(baseRef.current, m.columns.map((c) => files[`${dir}/${c.file}`] ?? ''));
      layRef.current = l;
      setLay(l);
    })();
    return () => {
      alive = false;
    };
  }, [LIST, dir]);
  // статья поменялась («сделать основным») — разложить против нового «было»
  useEffect(() => {
    if (baseRef.current === base) return;
    baseRef.current = base;
    if (manRef.current) relayout(manRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  // колонку положили снаружи (Claude из терминала) — подхватить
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
      // тексты прежних колонок — по прежнему списку, пока он ещё в силе
      const fresh: Record<string, string> = Object.fromEntries(m0.columns.map((c) => [c.id, textOf(c.id)]));
      for (const c of changed) {
        fresh[c.id] = files[`${dir}/${c.file}`] ?? '';
        dirty.current.delete(c.id);
      }
      manRef.current = m;
      setMan(m);
      relayout(m, fresh);
      if (changed.length) setMsg(`Пришло со стороны: ${changed.map((c) => `«${c.name}»`).join(', ')}`);
    }, POLL);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      if (c) await vaultApi.write(`${dir}/${c.file}`, textOf(id)).catch((e) => setMsg(`«${c.name}» не сохранилась: ${(e as Error).message}`));
    }
    await writeList({ ...m, columns: m.columns.map((c) => (ids.includes(c.id) ? { ...c, at: now } : c)) }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dir]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!dirty.current.size) return;
    const t = setTimeout(() => void saveDirty(), 900);
    return () => clearTimeout(t);
  }, [tick, saveDirty]);
  useEffect(() => () => void saveDirty(), [saveDirty]);

  const setCell = (k: number, i: number, v: string) => {
    const m = manRef.current;
    const l = layRef.current;
    if (!m || !l) return;
    dirty.current.add(m.columns[k].id);
    const next = { ...l, cells: l.cells.map((col, x) => (x === k ? col.map((c, y) => (y === i ? v : c)) : col)) };
    layRef.current = next;
    setLay(next);
    setTick((x) => x + 1);
  };

  /** Новая колонка с текстом (или заменить текст колонки `id`). */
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
      // название занято — с номером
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
      setMsg(`Колонка не записалась: ${(e as Error).message}`);
      return null;
    }
    dirty.current.delete(col.id);
    // разложить до записи списка: textOf видит прежние колонки по прежнему списку
    const l = layLayout(baseRef.current, next, { [col.id]: text });
    await writeList(next);
    layRef.current = l;
    setLay(l);
    return col;
  }
  async function dropColumn(c: Column) {
    if (!confirm(`Убрать колонку «${c.name}»? Её текст останется в архиве рядом со статьёй.`)) return;
    const m = manRef.current!;
    const keep = Object.fromEntries(m.columns.filter((x) => x.id !== c.id).map((x) => [x.id, textOf(x.id)]));
    await vaultApi.move(`${dir}/${c.file}`, `${dir}/архив/${stamp()} ${safe(c.name)}.md`).catch(() => {});
    const next = { ...m, columns: m.columns.filter((x) => x.id !== c.id), target: m.target === c.id ? undefined : m.target };
    dirty.current.delete(c.id);
    await writeList(next);
    relayout(next, keep);
  }
  async function patchColumn(c: Column, patch: Partial<Column>) {
    const m = manRef.current!;
    await writeList({ ...m, columns: m.columns.map((x) => (x.id === c.id ? { ...x, ...patch } : x)) });
  }
  const baseText = () =>
    piecesOf(base)
      .map((p) => p.raw)
      .join('\n\n');

  /** Куда несёт →: отмеченная ★ колонка, иначе первая своя, иначе — завести «моё». */
  async function targetIndex(): Promise<number> {
    const m = manRef.current!;
    let k = m.columns.findIndex((c) => c.id === m.target);
    if (k < 0) k = m.columns.findIndex((c) => c.role === 'своё');
    if (k >= 0) {
      if (m.target !== m.columns[k].id) await writeList({ ...m, target: m.columns[k].id });
      return k;
    }
    const col = await putColumn('моё', 'своё', '', { target: true });
    return col ? manRef.current!.columns.findIndex((c) => c.id === col.id) : -1;
  }
  async function take(i: number, raw: string, fromK: number | null) {
    const k = await targetIndex();
    const l = layRef.current!;
    if (k < 0 || fromK === k) return;
    const keys = [l.rows[i]?.a?.raw ?? '', ...l.cells.filter((_, x) => x !== k).map((c) => c[i] ?? '')];
    setCell(k, i, takeInto(keys, l.cells[k]?.[i] ?? '', raw));
  }

  async function ask() {
    const t = task.trim();
    if (!t) return setMsg('Напишите, что сделать: «упрости для подростка», «сократи вдвое», «перепиши слогом классиков»…');
    const src = from ? manRef.current?.columns.find((c) => c.id === from) : undefined;
    const text = src ? textOf(src.id) : plainForClaude(base);
    if (!text.trim()) return setMsg(`Колонка «${src?.name}» пуста — Claude нечего переделывать`);
    const what = src ? `«${src.name}»` : 'статью';
    setMsg('');
    setBusy(`Claude переделывает ${what}…`);
    const res = await native.rework(text, t, (p) => setBusy(`Claude переделывает ${what} — часть ${p.replace('/', ' из ')}…`));
    setBusy('');
    if (!res.trim()) return setMsg('Claude не ответил. Попробуйте ещё раз; если не выходит — перезапустите окно «База» (переделка в нём появилась 21.11.2026).');
    const words = t.split(/\s+/);
    await putColumn(`Claude: ${words.slice(0, 4).join(' ')}${words.length > 4 ? '…' : ''}`, 'ии', res, { task: src ? `${t} (из «${src.name}»)` : t });
  }

  async function makeMain(c: Column, k: number) {
    const l = layRef.current!;
    if (!l.cells[k].some((x) => x.trim())) return setMsg(`«${c.name}» пуста.`);
    if (locked) return setMsg('Claude сейчас правит эту статью (вычитка) — подождите, пока закончит.');
    const others = manRef.current!.columns.filter((x) => x.id !== c.id).map((x) => textOf(x.id));
    const text = joinCol(l.rows, l.cells[k], base, others);
    const ar = arabicChanged(base, text);
    const arNote = ar.length ? `\n\n⚠ Арабский текст в ней не такой, как в статье, в ${ar.length} ${ar.length === 1 ? 'месте' : 'местах'}:\n${ar.slice(0, 5).join('\n')}${ar.length > 5 ? '\n…' : ''}` : '';
    if (!confirm(`Сделать «${c.name}» текстом статьи?\n\nПрежний текст сохранится в архиве рядом со статьёй. Замечания автора останутся при своих абзацах, сноски и общие замечания — на месте.${arNote}`)) return;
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
      await putColumn(col?.name ?? name, col?.role ?? 'своё', r.text.replace(FRONT, ''), { id: col?.id });
    } catch (e) {
      setMsg(`Не прочиталось: ${(e as Error).message}`);
    }
  }
  const rename = (c: Column) => {
    const nm = prompt('Название колонки', c.name)?.trim();
    if (nm && nm !== c.name) void patchColumn(c, { name: nm });
  };
  const toTask = () => document.querySelector<HTMLTextAreaElement>('.cmp-task')?.focus();

  function addMenu(e: React.MouseEvent) {
    menu(e, [
      { label: 'Вставить текст целиком… (готовое исправление — откуда угодно)', icon: '📋', run: () => setPaste({ col: null, text: '' }) },
      { label: 'Из файла…', icon: '📂', run: () => void fromFile(null) },
      { label: 'Пустая — собирать своё', icon: '✍', run: () => void putColumn('моё', 'своё', '', { target: true }) },
      { label: 'Копия «было» — править своё', icon: '⧉', run: () => void putColumn('моё', 'своё', baseText(), { target: true }) },
      'sep',
      { label: 'Попросить Claude… (задание — сверху)', icon: '✨', run: toTask },
    ]);
  }
  function colMenu(e: React.MouseEvent, c: Column, k: number) {
    menu(e, [
      { label: 'Переименовать…', icon: '✏️', run: () => rename(c) },
      {
        label: c.role === 'ии' ? 'Сделать своей — править прямо в колонке' : 'Пометить вариантом ИИ — только читать',
        icon: c.role === 'ии' ? '✍' : '🤖',
        run: () => void patchColumn(c, { role: c.role === 'ии' ? 'своё' : 'ии' }),
      },
      { label: 'Собирать сюда (кнопки → несут абзацы в эту колонку)', icon: '★', run: () => void writeList({ ...manRef.current!, target: c.id }) },
      'sep',
      {
        label: 'Переработать её с Claude… (задание — сверху)',
        icon: '✨',
        run: () => {
          setFrom(c.id);
          toTask();
        },
      },
      { label: 'Заменить текстом целиком…', icon: '📋', run: () => setPaste({ col: c.id, text: '' }) },
      { label: 'Заменить из файла…', icon: '📂', run: () => void fromFile(c) },
      { label: 'Копия колонки', icon: '⧉', run: () => void putColumn(`${c.name} — копия`, 'своё', textOf(c.id)) },
      { label: 'Разложить заново по абзацам', icon: '↻', run: () => relayout(manRef.current!) },
      'sep',
      { label: 'Сделать основным — текстом статьи', icon: '✓', run: () => void makeMain(c, k) },
      { label: 'Убрать колонку', icon: '🗑', danger: true, run: () => void dropColumn(c) },
    ]);
  }

  // отрисованные абзацы запоминаются по тексту
  const cache = useRef(new Map<string, string>());
  const html = (raw: string) => {
    let h = cache.current.get(raw);
    if (h === undefined) {
      // номер сноски — значком, как в просмотре
      h = arabicRuns(renderMarkdown(raw.replace(/\[\^([^\]\s]+)\](?!:)/g, '<sup class="kb-fn">$1</sup>'), { index, noteId }));
      if (cache.current.size > 3000) cache.current.clear();
      cache.current.set(raw, h);
    }
    return h;
  };
  // арабский в колонке ИИ, которого нет больше нигде — ни в статье, ни в других колонках: Claude мог
  // его изменить (или это новая цитата) — сверить. Есть ещё где-то буква в букву — значит, перенесён верно
  const arabic = useMemo(() => {
    if (!man || !lay) return [] as { name: string; list: string[] }[];
    const texts = man.columns.map((_, k) => joined(lay.cells[k] ?? []));
    return man.columns
      .map((c, k) => (c.role === 'ии' ? { name: c.name, list: arabicChanged([base, ...texts.filter((_, x) => x !== k)].join('\n\n'), texts[k]) } : null))
      .filter((x): x is { name: string; list: string[] } => !!x && x.list.length > 0);
  }, [man, lay, base]);

  if (!man || !lay) return <div className="cmp muted">Открываю сравнение…</div>;
  const cols = man.columns;
  const tk = cols.findIndex((c) => c.id === man.target);
  const grid = { gridTemplateColumns: `repeat(${cols.length + 1}, minmax(240px, 1fr)) 34px` };
  const shown = lay.rows.map((r, i) => [r, i] as const).filter(([r]) => !onlyDiff || !cols.length || r.kinds.some((x) => x !== 'same' && x !== 'none'));
  const first = shown[0]?.[1];

  return (
    <div className="cmp">
      <div className="cmp-bar">
        <textarea
          className="cmp-task"
          dir="auto"
          rows={2}
          value={task}
          placeholder="Задание Claude: «упрости для подростка», «сократи вдвое», «перепиши живее, доводы оставь»… Результат — новой колонкой"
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
              <option value="">«было»</option>
              {cols.map((c) => (
                <option key={c.id} value={c.id}>
                  «{c.name}»
                </option>
              ))}
            </select>
          </label>
          <button className="btn-primary" disabled={!!busy} onClick={() => void ask()} title="Claude в этом окне (claude -p, по подписке, как терминальный). Ctrl+Enter">
            ✨ Claude → новая колонка
          </button>
          <button onClick={addMenu} title="Вставить готовый текст, из файла, пустая, копия «было»">
            ＋ колонка ▾
          </button>
          <label className="small" title="Скрыть абзацы, которые во всех колонках как в «было»">
            <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> только разница
          </label>
          <span className="dk-spacer" />
          <button onClick={onClose} title="Вернуться к статье. Колонки останутся до следующего раза">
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
            {paste.col ? `Заменить «${cols.find((c) => c.id === paste.col)?.name}» этим текстом` : 'Новая колонка из текста'} — вставьте (Ctrl+V) готовый вариант: исправление Claude из чата,
            из письма, откуда угодно.
          </div>
          <textarea autoFocus dir="auto" value={paste.text} onChange={(e) => setPaste({ ...paste, text: e.target.value })} placeholder="Вставьте текст сюда…" />
          <div className="cmp-acts">
            <button
              className="btn-primary"
              disabled={!paste.text.trim()}
              onClick={() => {
                const c = paste.col ? cols.find((x) => x.id === paste.col) : undefined;
                const nm = c?.name ?? (prompt('Название колонки', 'вставлено')?.trim() || 'вставлено');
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
      <div className="cmp-scroll">
        <div className="cmp-row cmp-headrow" style={grid}>
          <div className="cmp-head">Было</div>
          {cols.map((c, k) => (
            <div key={c.id} className={`cmp-head ${k === tk ? 'target' : ''}`} title={c.task ? `Задание: ${c.task}` : undefined}>
              <span className="cmp-role" title={c.role === 'ии' ? 'Вариант ИИ — только читать' : 'Своё — правится прямо в колонке'}>
                {c.role === 'ии' ? '🤖' : '✍'}
              </span>
              <span className="cmp-name" onDoubleClick={() => rename(c)} title="Двойной щелчок — переименовать">
                {c.name}
              </span>
              <button
                className={`cmp-star ${k === tk ? 'on' : ''}`}
                title={k === tk ? 'Сюда несут абзацы кнопки →' : 'Собирать сюда: кнопки → понесут абзацы в эту колонку'}
                onClick={() => void writeList({ ...man, target: c.id })}
              >
                ★
              </button>
              <button className="cmp-colmenu" title="Что сделать с колонкой" onClick={(e) => colMenu(e, c, k)}>
                ▾
              </button>
            </div>
          ))}
          <div className="cmp-head">
            <button className="cmp-add" title="Добавить колонку" onClick={addMenu}>
              ＋
            </button>
          </div>
        </div>
        {!cols.length && (
          <div className="cmp-msg">
            Колонок пока нет. Напишите задание сверху и нажмите «✨ Claude → новая колонка» или «＋ колонка» — вставить готовый вариант, из файла, пустую для своего. Claude из
            терминала кладёт сюда свой вариант командой <code>zametki сравнение добавить …</code>.
          </div>
        )}
        {shown.map(([r, i]) => (
          <div key={i} className="cmp-row" style={grid}>
            <div className="cmp-cell a">
              {r.a ? (
                <>
                  <div className="cmp-html md" dir="auto" dangerouslySetInnerHTML={{ __html: html(r.a.raw) }} />
                  {r.a.notes.length > 0 && (
                    <span className="cmp-notes" title={r.a.notes.map((n) => n.text).join('\n')}>
                      ✎ {r.a.notes.length}
                    </span>
                  )}
                  {cols.length > 0 && (
                    <button className="cmp-take" title="Этот абзац — в колонку ★" onClick={() => void take(i, r.a!.raw, null)}>
                      →
                    </button>
                  )}
                </>
              ) : (
                <div className="cmp-none muted small">—</div>
              )}
            </div>
            {cols.map((c, k) => {
              const v = lay.cells[k]?.[i] ?? '';
              const kind = r.kinds[k] ?? 'none';
              return (
                <div key={c.id} className={`cmp-cell b ${kind} ${k === tk ? 'target' : ''}`} title={KIND[kind]}>
                  {c.role === 'своё' ? (
                    <Cell value={v} onChange={(x) => setCell(k, i, x)} hint={i === first ? 'Пусто — нажмите → у абзаца в другой колонке или пишите своё' : undefined} />
                  ) : v ? (
                    <div className="cmp-html md" dir="auto" dangerouslySetInnerHTML={{ __html: html(v) }} />
                  ) : (
                    <div className="cmp-none muted small">{kind === 'removed' ? '— убран —' : ''}</div>
                  )}
                  {v && k !== tk && (
                    <button className="cmp-take" title="Этот абзац — в колонку ★" onClick={() => void take(i, v, k)}>
                      →
                    </button>
                  )}
                </div>
              );
            })}
            <div />
          </div>
        ))}
        {cols.length > 0 && (
          <div className="cmp-row cmp-footrow" style={grid}>
            <div />
            {cols.map((c, k) => (
              <div key={c.id}>
                <button className="cmp-main" disabled={locked} onClick={() => void makeMain(c, k)} title="Эта колонка станет текстом статьи; прежний — в архив рядом">
                  ✓ Сделать основным
                </button>
              </div>
            ))}
            <div />
          </div>
        )}
      </div>
    </div>
  );
}
