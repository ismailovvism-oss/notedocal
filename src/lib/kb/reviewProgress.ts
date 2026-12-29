// Сколько правок Claude осталось решить (окно «База», вычитка; 23.11.2026). Хозяин: «могу
// пропустить случайно подсвеченное и не принять решение, может где-то счётчик или пометка, что
// осталось необработанное». Решённая правка гаснет сама: «✓ Принять» правит снимок «до»
// (blocks.ts, acceptChange), «↩ Вернуть как было» / «Убрать» / «Вернуть» делают текст прежним —
// и сравнение её больше не видит. Значит, осталось = подсвечено сейчас; всего за круг — запомненное
// на первом показе круга (снимок «после» тот же). Плашка и «↓ К следующему» — src/desktop/NotePane.tsx.
// Тесты — scripts/kbreviewleft.test.mjs.

import type { BlocksDiff } from './blocks.ts';
import { forAuthor, type Remark } from './remarks.ts';

/** Подсвеченных правок: переписанные и добавленные абзацы и строки «Claude убрал абзац». */
export function fixesLeft(d: BlocksDiff | null): number {
  return d ? d.now.filter((b) => b.kind !== 'same').length + d.removed.length : 0;
}

/** «Сдать автору» (вычитка в браузере, 29.12.2026): что ещё не принято — строки для переспроса
 *  «Ещё не всё принято: …»; пусто — всё принято. `fixes` — непринятые зелёные правки (fixesLeft).
 *  Замечания автору (remarks.ts, forAuthor) сдаче не мешают: их и решает автор. */
export function handInLeft(remarks: Remark[], fixes: number): string[] {
  const ai = remarks.filter((r) => !forAuthor(r));
  const n = (...st: Remark['status'][]) => ai.filter((r) => st.includes(r.status)).length;
  return [
    fixes ? `правок ИИ не принято: ${fixes}` : '',
    n('open') ? `открытых замечаний для ИИ: ${n('open')}` : '',
    n('ask') ? `вопросов ИИ без ответа: ${n('ask')}` : '',
    n('done', 'no') ? `ответов ИИ не принято: ${n('done', 'no')}` : '',
  ].filter(Boolean);
}

/** Метка круга вычитки — по тексту снимка «после» (FNV-1a): новый круг — новая метка. */
export function roundOf(after: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < after.length; i++) {
    h ^= after.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + after.length.toString(36);
}

export type Totals = Record<string, { round: string; n: number; at: number }>;

/** Сколько правок было за круг: запомненное для этого файла и круга или сколько видно сейчас
 *  (больше — значит, запомненное устарело). Отдаёт и новую запись; хранится 40 последних файлов. */
export function roundTotal(saved: Totals, path: string, round: string, left: number, now = Date.now()): { n: number; saved: Totals } {
  const was = saved[path];
  const n = was && was.round === round ? Math.max(was.n, left) : left;
  if (was && was.round === round && was.n === n) return { n, saved };
  const next: Totals = { ...saved, [path]: { round, n, at: now } };
  const keys = Object.keys(next).sort((a, b) => next[b].at - next[a].at);
  for (const k of keys.slice(40)) delete next[k];
  return { n, saved: next };
}

/** Куда «↓ К следующему»: `items` — неразобранные сверху вниз (их верх и низ на экране), `view` —
 *  видимая часть текста, `last` — куда переходили в прошлый раз (-1 — некуда). Прошлая ещё на
 *  экране — следующая за ней (за последней — снова первая); иначе ближайшая, которая видна или ниже. */
export function nextTarget(items: { top: number; bottom: number }[], view: { top: number; bottom: number }, last = -1): number {
  if (!items.length) return -1;
  const seen = (x: { top: number; bottom: number }) => x.bottom > view.top && x.top < view.bottom;
  if (last >= 0 && last < items.length && seen(items[last])) return (last + 1) % items.length;
  const i = items.findIndex((x) => x.bottom > view.top + 1);
  return i < 0 ? 0 : i;
}
