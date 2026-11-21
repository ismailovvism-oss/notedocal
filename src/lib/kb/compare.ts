// Сравнение рядом (окно «База», src/desktop/Compare.tsx; 21.11.2026, хозяин: «хочу поручить ИИ
// переделать статью, но видеть одновременно старый вариант и новый, и открыть пустое окно для
// своего, который буду миксить»). Три колонки: «было» (статья как есть), вариант Claude и «моё»;
// абзацы стоят друг против друга строками.
//
// Здесь — без React: разрез на строки сравнения (`rowsOf`), раскладка «моего» по строкам
// (`placeMine`), сборка итога со всем, что было в статье помимо абзацев (`joinMine`): замечания
// автора идут за своим абзацем, сноски, на которые ссылается «моё», и общие замечания — в конец.
// Тесты — scripts/kbcompare.test.mjs.

import { bare, blocksOf, norm } from './blocks.ts';
import { buildInner, generalItems, parseRemarks, writeGeneral, apply, type Remark } from './remarks.ts';
import { parseFootnotes } from './footnotes.ts';

/** Абзац (блок) без строк замечаний — и его замечания. */
export interface Piece {
  raw: string;
  notes: Remark[];
}

export type RowKind = 'same' | 'changed' | 'added' | 'removed' | 'only';
/** Строка сравнения: абзац «было» (a) и абзац варианта (b) — одна и та же мысль. */
export interface Row {
  a?: Piece;
  b?: Piece;
  kind: RowKind;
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

/** Строки сравнения статьи и варианта (варианта нет — только абзацы статьи). */
export function rowsOf(base: string, variant: string | null): Row[] {
  const A = piecesOf(base);
  if (variant === null) return A.map((a) => ({ a, kind: 'only' }));
  const B = piecesOf(variant);
  return align(
    A.map((x) => x.raw),
    B.map((x) => x.raw),
  ).map(([i, j]) => {
    const a = i === null ? undefined : A[i];
    const b = j === null ? undefined : B[j];
    const kind: RowKind = a && b ? (norm(a.raw) === norm(b.raw) ? 'same' : 'changed') : a ? 'removed' : 'added';
    return { a, b, kind };
  });
}

/** «Моё» по строкам: каждый абзац — к строке, где тот же или похожий абзац «было» или варианта;
 *  свой, ни на что не похожий, — к строке предыдущего. */
export function placeMine(rows: Row[], mine: string): string[] {
  const cells = rows.map(() => [] as string[]);
  const M = piecesOf(mine).map((x) => x.raw);
  if (!rows.length || !M.length) return cells.map(() => '');
  const keys = rows.map((r) => [r.a?.raw, r.b?.raw].filter((x): x is string => !!x));
  const nKeys = keys.map((k) => k.map(norm));
  const nM = M.map(norm);
  const alike = similarity();
  const pairs = align(
    keys.map((k) => k[0] ?? ''),
    M,
    (i, j) => nKeys[i].includes(nM[j]),
    (i, j) => Math.max(0, ...keys[i].map((k) => alike(k, M[j]))),
  );
  let last = 0;
  for (const [i, j] of pairs) {
    if (i !== null) last = i;
    if (j === null) continue;
    cells[i ?? last].push(M[j]);
  }
  return cells.map((c) => c.join('\n\n'));
}

/** «→ в моё»: абзац этой строки (из «было» или варианта) — в ячейку «моего». Там уже стоит
 *  абзац этой строки (или похожий на него) — заменить его; своё автора не трогается, новое
 *  встаёт перед ним. */
export function takeInto(row: Row, cell: string, raw: string): string {
  const parts = cell.trim() ? cell.split(/\n[ \t]*\n/) : [];
  const keys = [row.a?.raw, row.b?.raw].filter((x): x is string => !!x).map(norm);
  const alike = similarity();
  let hit = parts.findIndex((p) => keys.includes(norm(p)));
  if (hit < 0) hit = parts.findIndex((p) => [row.a?.raw, row.b?.raw].some((k) => k && alike(k, p) >= SIMILAR));
  if (hit >= 0) parts[hit] = raw;
  else parts.unshift(raw);
  return parts.join('\n\n');
}

/** Начало абзаца — для «[к удалённому: …]». */
const startOf = (raw: string) => {
  const t = raw.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
};

/** Итог «моего»: абзацы по строкам; замечания «было» — за своим абзацем (абзац ушёл — в общие,
 *  с началом его текста); определения сносок, на которые ссылается «моё», — в конец (из «было»
 *  или варианта); общие замечания статьи — на месте. */
export function joinMine(rows: Row[], cells: string[], base: string, variant: string | null = null): string {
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
  for (const src of [variant, base]) {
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
