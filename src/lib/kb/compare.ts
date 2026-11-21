// Сравнение рядом (окно «База», src/desktop/Compare.tsx; 21.11.2026). Хозяин: «хочу поручить ИИ
// переделать статью, но видеть одновременно старый вариант и новый, и открыть пустое окно для
// своего, который буду миксить»; потом: «гибче — сколько угодно окон с какой угодно ролью (своё
// или для ИИ), вставить откуда угодно, терминальный Claude кладёт свой вариант в колонку».
//
// Вариации статьи (21.11.2026). Четыре захода «сравнения рядом» хозяин отверг как тяжёлые
// («тяжёлый, непонятный, долгий, глючный»); осталось простое: вариация — дочерняя заметка
// статьи, сравнивают двумя заметками рядом (окно «База»: «◫ рядом», справа или снизу), править и
// ставить замечания можно в обеих. Здесь — без React: текст для Claude без замечаний
// (`plainForClaude`), «сделать основной» — текст вариации становится статьёй, замечания автора
// едут за самым похожим абзацем (`asMain`, `bestMatch`), арабский, изменённый по дороге
// (`arabicChanged`). Тесты — scripts/kbcompare.test.mjs.

import { bare, blocksOf, norm } from './blocks.ts';
import { buildInner, generalItems, parseRemarks, writeGeneral, apply, type Remark } from './remarks.ts';
import { parseFootnotes } from './footnotes.ts';

/** Абзац (блок) без строк замечаний — и его замечания. */
export interface Piece {
  raw: string;
  notes: Remark[];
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
export function similarity() {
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

/** С какой доли общих слов абзацы считаются одним и тем же, переписанным. */
const SIMILAR = 0.3;

/** Самый похожий абзац среди `pieces`: тот же или переписанный — где бы он ни стоял; -1 — похожего нет. */
export function bestMatch(raw: string, pieces: string[], sim: (a: string, b: string) => number = similarity()): number {
  const n = norm(raw);
  const same = pieces.findIndex((p) => norm(p) === n);
  if (same >= 0) return same;
  let best = -1;
  let score = SIMILAR;
  pieces.forEach((p, i) => {
    const s = sim(raw, p);
    if (s >= score) {
      score = s;
      best = i;
    }
  });
  return best;
}

/** Начало абзаца — для «[к удалённому: …]». */
const startOf = (raw: string) => {
  const t = raw.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
};

/** «Сделать основным»: текст окна становится статьёй. Замечания автора из «было» — за самым
 *  похожим абзацем нового текста (абзац мог переехать); похожего нет — в общие, с началом его
 *  текста. Определения сносок текста остаются, недостающие (ссылка есть, определения нет) — из
 *  «было» или других окон; общие замечания статьи — на месте. */
export function asMain(base: string, text: string, others: string[] = []): string {
  const P = piecesOf(text);
  const after = P.map((p) => p.notes.map((n) => `{>>${n.raw}<<}`));
  const orphans: string[] = [];
  const sim = similarity();
  const raws = P.map((p) => p.raw);
  for (const a of piecesOf(base)) {
    if (!a.notes.length) continue;
    const j = bestMatch(a.raw, raws, sim);
    for (const n of a.notes) {
      const line = `{>>${n.raw}<<}`;
      if (j >= 0) {
        if (!after[j].includes(line)) after[j].push(line);
      } else orphans.push(buildInner({ ...n, gone: startOf(a.raw) }));
    }
  }
  let out = P.map((p, i) => [p.raw, ...after[i]].join('\n\n')).join('\n\n');
  // сноски: свои определения текста — на месте; недостающие — из «было» или других окон
  const defs = new Map<string, string>();
  for (const src of [text, base, ...others]) {
    for (const f of parseFootnotes(src)) if (f.defFrom !== undefined && !defs.has(f.id)) defs.set(f.id, src.slice(f.defFrom, f.defTo).trimEnd());
  }
  const want = parseFootnotes(out).filter((f) => f.refs.length).map((f) => defs.get(f.id)).filter((x): x is string => !!x);
  const ownDefs = parseFootnotes(text).filter((f) => f.defFrom !== undefined && !f.refs.length).map((f) => defs.get(f.id)!);
  const all = [...new Set([...want, ...ownDefs])];
  if (all.length) out += '\n\n' + all.join('\n');
  const general = [...new Set([...generalItems(base), ...generalItems(text)]), ...orphans];
  if (general.length) out = apply(out, writeGeneral(out, general));
  return out.endsWith('\n') ? out : out + '\n';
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
