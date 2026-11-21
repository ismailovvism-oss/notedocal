// Сравнение рядом (окно «База», src/desktop/Compare.tsx; 21.11.2026). Хозяин: «хочу поручить ИИ
// переделать статью, но видеть одновременно старый вариант и новый, и открыть пустое окно для
// своего, который буду миксить»; потом: «гибче — сколько угодно окон с какой угодно ролью (своё
// или для ИИ), вставить откуда угодно, терминальный Claude кладёт свой вариант в колонку».
//
// Первая колонка — статья как есть («было»), дальше сколько угодно колонок-вариантов: от Claude в
// окне, от Claude из терминала (`zametki сравнение добавить …`, scripts/sravnenie.mjs), вставленные
// руками, своя смесь. Абзацы всех колонок стоят строками против абзацев «было» (`layout`).
// Здесь — без React: раскладка по строкам, перенос абзаца в колонку, сборка итога, список колонок
// (`столбцы.json`). Тесты — scripts/kbcompare.test.mjs.

import { bare, blocksOf, norm } from './blocks.ts';
import { buildInner, generalItems, parseRemarks, writeGeneral, apply, type Remark } from './remarks.ts';
import { parseFootnotes } from './footnotes.ts';

/** Абзац (блок) без строк замечаний — и его замечания. */
export interface Piece {
  raw: string;
  notes: Remark[];
}

/** Что с абзацем «было» в колонке: тот же, переписан, добавлен (новый), убран; колонка пуста — none. */
export type CellKind = 'same' | 'changed' | 'added' | 'removed' | 'none';
/** Строка сравнения: абзац «было» (нет — строка с абзацами, которых в «было» нет) и что с ним в колонках. */
export interface LRow {
  a?: Piece;
  kinds: CellKind[];
}
export interface Layout {
  rows: LRow[];
  /** cells[колонка][строка] — текст колонки в этой строке. */
  cells: string[][];
}

/** Абзацы текста без строк замечаний; блок общих замечаний и определения сносок — не абзацы. */
export function piecesOf(text: string): Piece[] {
  const blocks = blocksOf(text, parseRemarks(text));
  if (!blocks) {
    // разбор не сошёлся — по пустым строкам
    return text
      .split(/\n[ \t]*\n/)
      .map((raw) => raw.trimEnd())
      .filter((raw) => raw.trim())
      .map((raw) => ({ raw, notes: [] }));
  }
  return blocks.filter((b) => b.raw.trim()).map((b) => ({ raw: bare(b, b.inner).trimEnd(), notes: [...b.inner, ...b.notes] }));
}

/** Насколько два абзаца — один и тот же, переписанный (0…1): доля общих слов. Слова каждого
 *  абзаца считаются один раз — статья в сотни абзацев сравнивается быстро. */
function similarity() {
  const bags = new Map<string, { n: number; w: Map<string, number> }>();
  const bag = (s: string) => {
    let b = bags.get(s);
    if (!b) {
      const list = norm(s).toLowerCase().split(' ');
      const w = new Map<string, number>();
      for (const x of list) w.set(x, (w.get(x) ?? 0) + 1);
      bags.set(s, (b = { n: list.length, w }));
    }
    return b;
  };
  return (a: string, b: string) => {
    const x = bag(a);
    const y = bag(b);
    let common = 0;
    for (const [k, c] of y.w) common += Math.min(c, x.w.get(k) ?? 0);
    return (2 * common) / (x.n + y.n || 1);
  };
}

/** Пары одинаковых или похожих абзацев двух списков — по порядку, без пересечений. */
export function align(A: string[], B: string[], same?: (i: number, j: number) => boolean, like?: (i: number, j: number) => number): [number | null, number | null][] {
  const nA = A.map(norm);
  const nB = B.map(norm);
  const alike = similarity();
  const eq = same ?? ((i: number, j: number) => nA[i] === nB[j]);
  const sim = like ?? ((i: number, j: number) => alike(A[i], B[j]));
  const n = A.length;
  const m = B.length;
  // 1) самая длинная общая цепочка одинаковых абзацев
  const L = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[at(i, j)] = eq(i, j) ? L[at(i + 1, j + 1)] + 1 : Math.max(L[at(i + 1, j)], L[at(i, j + 1)]);
  const out: [number | null, number | null][] = [];
  let gapA: number[] = [];
  let gapB: number[] = [];
  const flush = () => {
    out.push(...pairGap(gapA, gapB, sim));
    gapA = [];
    gapB = [];
  };
  for (let i = 0, j = 0; i < n || j < m; ) {
    if (i < n && j < m && eq(i, j)) {
      flush();
      out.push([i++, j++]);
    } else if (j < m && (i >= n || L[at(i, j + 1)] >= L[at(i + 1, j)])) gapB.push(j++);
    else gapA.push(i++);
  }
  flush();
  return out;
}

const SIMILAR = 0.3;
/** В промежутке между одинаковыми: похожие — парами (по порядку), остальные — поодиночке. */
function pairGap(ga: number[], gb: number[], sim: (i: number, j: number) => number): [number | null, number | null][] {
  if (!ga.length || !gb.length) return [...ga.map((i) => [i, null] as [number, null]), ...gb.map((j) => [null, j] as [null, number])];
  const n = ga.length;
  const m = gb.length;
  // большой промежуток (Claude переписал всё) — смотрим только около диагонали
  const band = n * m > 40_000 ? Math.max(40, Math.abs(n - m) + 20) : Infinity;
  const near = (x: number, y: number) => Math.abs(x * (m / n) - y) <= band;
  const S = new Float64Array((n + 1) * (m + 1));
  const at = (x: number, y: number) => x * (m + 1) + y;
  const score = (x: number, y: number) => {
    if (!near(x, y)) return -1;
    const s = sim(ga[x], gb[y]);
    return s >= SIMILAR ? s : -1;
  };
  for (let x = n - 1; x >= 0; x--)
    for (let y = m - 1; y >= 0; y--) {
      const s = score(x, y);
      S[at(x, y)] = Math.max(S[at(x + 1, y)], S[at(x, y + 1)], s >= 0 ? S[at(x + 1, y + 1)] + s : -1);
    }
  const out: [number | null, number | null][] = [];
  let x = 0;
  let y = 0;
  while (x < n && y < m) {
    const s = score(x, y);
    if (s >= 0 && S[at(x, y)] === S[at(x + 1, y + 1)] + s) out.push([ga[x++], gb[y++]]);
    else if (S[at(x, y)] === S[at(x + 1, y)]) out.push([ga[x++], null]);
    else out.push([null, gb[y++]]);
  }
  while (x < n) out.push([ga[x++], null]);
  while (y < m) out.push([null, gb[y++]]);
  return out;
}

/** Раскладка: абзацы каждой колонки — против абзацев «было» (тот же или похожий — в его строке,
 *  новый — отдельной строкой после того абзаца «было», за которым он идёт). */
export function layout(base: string, texts: string[]): Layout {
  const A = piecesOf(base);
  const n = A.length;
  const matched = texts.map(() => new Array<string | undefined>(n));
  const adds = texts.map(() => Array.from({ length: n + 1 }, () => [] as string[]));
  texts.forEach((t, k) => {
    const P = piecesOf(t).map((p) => p.raw);
    let slot = 0; // новый абзац встаёт перед A[slot]
    for (const [i, j] of align(
      A.map((x) => x.raw),
      P,
    )) {
      if (i !== null) {
        slot = i + 1;
        if (j !== null) matched[k][i] = P[j];
      } else if (j !== null) adds[k][slot].push(P[j]);
    }
  });
  const empty = texts.map((t) => !t.trim());
  const rows: LRow[] = [];
  const cells: string[][] = texts.map(() => []);
  for (let s = 0; s <= n; s++) {
    const h = Math.max(0, ...adds.map((x) => x[s].length));
    for (let r = 0; r < h; r++) {
      rows.push({ kinds: texts.map((_, k) => (adds[k][s][r] !== undefined ? 'added' : 'none')) });
      texts.forEach((_, k) => cells[k].push(adds[k][s][r] ?? ''));
    }
    if (s === n) break;
    rows.push({
      a: A[s],
      kinds: texts.map((_, k) => (empty[k] ? 'none' : matched[k][s] === undefined ? 'removed' : norm(matched[k][s]!) === norm(A[s].raw) ? 'same' : 'changed')),
    });
    texts.forEach((_, k) => cells[k].push(matched[k][s] ?? ''));
  }
  return { rows, cells };
}

/** → «в колонку»: абзац в ячейку колонки, куда собирают. Там уже стоит абзац этой строки (тот же
 *  или похожий на любой из `keys` — «было» и других колонок в этой строке) — заменить его; своё
 *  автора не трогается, новое встаёт перед ним. */
export function takeInto(keys: string[], cell: string, raw: string): string {
  const parts = cell.trim() ? cell.split(/\n[ \t]*\n/) : [];
  const nk = keys.filter(Boolean).map(norm);
  const alike = similarity();
  let hit = parts.findIndex((p) => nk.includes(norm(p)));
  if (hit < 0) hit = parts.findIndex((p) => keys.some((k) => k && alike(k, p) >= SIMILAR));
  if (hit >= 0) parts[hit] = raw;
  else parts.unshift(raw);
  return parts.join('\n\n');
}

/** Начало абзаца — для «[к удалённому: …]». */
const startOf = (raw: string) => {
  const t = raw.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
};

/** Итог колонки («сделать основным»): абзацы по строкам; замечания «было» — за своим абзацем (абзац
 *  ушёл — в общие, с началом его текста); определения сносок, на которые колонка ссылается, — в
 *  конец (из «было» или других колонок); общие замечания статьи — на месте. */
export function joinCol(rows: LRow[], cells: string[], base: string, others: string[] = []): string {
  const parts: string[] = [];
  const orphans: string[] = [];
  rows.forEach((r, i) => {
    const c = (cells[i] ?? '').trim();
    if (c) parts.push(c);
    for (const n of r.a?.notes ?? []) {
      if (c) parts.push(`{>>${n.raw}<<}`);
      else orphans.push(buildInner({ ...n, gone: startOf(r.a!.raw) }));
    }
  });
  let text = parts.join('\n\n');
  // сноски: ссылка есть, определения нет — взять из «было» или варианта
  const own = new Set(parseFootnotes(text).filter((f) => f.defFrom !== undefined).map((f) => f.id));
  const want = parseFootnotes(text).filter((f) => f.refs.length && !own.has(f.id));
  const defs = new Map<string, string>();
  for (const src of [base, ...others]) {
    if (!src) continue;
    for (const f of parseFootnotes(src)) if (f.defFrom !== undefined && !defs.has(f.id)) defs.set(f.id, src.slice(f.defFrom, f.defTo).trimEnd());
  }
  const add = want.map((f) => defs.get(f.id)).filter((x): x is string => !!x);
  if (add.length) text += '\n\n' + add.join('\n');
  const general = [...generalItems(base), ...orphans];
  if (general.length) text = apply(text, writeGeneral(text, general));
  return text.endsWith('\n') ? text : text + '\n';
}

/** Текст для Claude: абзацы статьи без замечаний и определения сносок. */
export function plainForClaude(base: string): string {
  const body = piecesOf(base)
    .map((p) => p.raw)
    .join('\n\n');
  const defs = parseFootnotes(base)
    .filter((f) => f.defFrom !== undefined)
    .map((f) => base.slice(f.defFrom, f.defTo).trimEnd());
  return defs.length ? `${body}\n\n${defs.join('\n')}\n` : body + '\n';
}

const AR_RUN = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]+(?:[\s؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]*[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿])?/g;
/** Арабские куски варианта, которых в «было» нет буква в букву (изменены или новые). */
export function arabicChanged(base: string, variant: string): string[] {
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  const had = squash(base);
  return [...new Set((variant.match(AR_RUN) ?? []).map(squash).filter((x) => x.length >= 3 && !had.includes(x)))];
}

// --- список колонок: `.zametki/сравнение/<путь статьи без .md>/столбцы.json` ---

export type Role = 'ии' | 'своё';
export interface Column {
  id: string;
  name: string;
  /** Чья: вариант ИИ (Claude в окне или в терминале) или своя (вставленная, смесь). */
  role: Role;
  /** Файл текста колонки в той же папке. */
  file: string;
  /** Когда текст поменялся (окно перечитывает колонку, если `at` новее). */
  at: number;
  /** Задание, по которому Claude её сделал. */
  task?: string;
}
export interface Manifest {
  columns: Column[];
  /** Куда собирают: туда несут абзацы кнопки →. */
  target?: string;
}

/** Папка сравнения статьи — в хранилище, с точкой: ни в дереве, ни на телефоне её нет. */
export const compareDir = (path: string) => `.zametki/сравнение/${path.replace(/\.md$/i, '')}`;

export function parseManifest(s: string | undefined | null): Manifest {
  try {
    const m = JSON.parse(s ?? '') as Manifest;
    if (m && Array.isArray(m.columns)) return { columns: m.columns.filter((c) => c && c.id && c.file), target: m.target };
  } catch {
    /* нет или испорчен — пустой */
  }
  return { columns: [] };
}

/** Колонка по названию: есть — обновить (время, роль, задание), нет — завести. */
export function upsertColumn(m: Manifest, name: string, role: Role, at: number, task?: string, makeId: () => string = () => Math.random().toString(36).slice(2, 8)): { m: Manifest; col: Column; fresh: boolean } {
  const key = name.trim().toLowerCase();
  const old = m.columns.find((c) => c.name.trim().toLowerCase() === key);
  if (old) {
    const col: Column = { ...old, role, at, ...(task !== undefined ? { task } : {}) };
    return { m: { ...m, columns: m.columns.map((c) => (c.id === old.id ? col : c)) }, col, fresh: false };
  }
  let id = makeId();
  while (m.columns.some((c) => c.id === id)) id = makeId();
  const col: Column = { id, name: name.trim(), role, file: `${id}.md`, at, ...(task ? { task } : {}) };
  return { m: { ...m, columns: [...m.columns, col] }, col, fresh: true };
}
