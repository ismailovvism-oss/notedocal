// Отличия по словам внутри абзаца, переписанного Claude (окно «База», вычитка; 23.11.2026).
// Хозяин: «бывает тяжело сразу увидеть различие, если бы подсвечивалось отличие было бы хорошо».
// Зелёным красится весь абзац, и в длинной цитате, где поменялись два-три слова, их искали
// глазами. Здесь — какие слова новые и какие убраны; показ — src/desktop/wordMarks.ts (в самом
// абзаце и в «как было»), текст файла не меняется. Слово берётся целиком: буквы с огласовками
// (арабское слово не режется), цифры; знак препинания — отдельно. Тесты — scripts/kbwords.test.mjs.

/** Слово и его место в тексте. */
export interface Word {
  t: string;
  from: number;
  to: number;
}

const WORD = /[\p{L}\p{M}\p{N}]+(?:[-'’][\p{L}\p{M}\p{N}]+)*|[^\s\p{L}\p{M}\p{N}]/gu;

/** Слова текста; `base` прибавляется к местам (кусок длинного текста). */
export function wordsOf(text: string, base = 0): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(WORD)) out.push({ t: m[0], from: base + m.index, to: base + m.index + m[0].length });
  return out;
}

/** Кусок сравнения: слова прежнего текста `a` [от, до) и нынешнего `b`. same — те же слова;
 *  иначе прежние `a` заменены нынешними `b` (одна сторона может быть пустой: убрано, добавлено). */
export interface WordRun {
  same: boolean;
  a: [number, number];
  b: [number, number];
}

const punct = (t: string) => !/[\p{L}\p{N}]/u.test(t);
/** Общий кусок между двумя правками, который читать отдельно незачем: знаки и короткие слова
 *  («и», «в», «не») — иначе замена дробится на «~~а~~ б и ~~в~~ г». */
const glue = (ws: string[]) => ws.length <= 2 && ws.every((t) => punct(t) || t.length <= 2 || (ws.length === 1 && t.length <= 3));

/** Сравнение слов. null — переписано почти целиком (общих слов меньше 40%) или слишком длинно:
 *  тогда пометки по словам только мешают, абзац и так подсвечен весь. */
export function wordDiff(a: string[], b: string[], limit = 6_000_000): WordRun[] | null {
  // общее начало и конец — сразу; середина — наибольшая общая подпоследовательность
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const n = a.length - p - s;
  const m = b.length - p - s;
  if (n * m > limit) return null;
  const W = m + 1;
  const L = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i * W + j] = a[p + i] === b[p + j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
  // шаги по словам: = общее, - убрано, + добавлено (убранное — раньше добавленного)
  const steps: string[] = [];
  for (let k = 0; k < p; k++) steps.push('=');
  for (let i = 0, j = 0; i < n || j < m; ) {
    if (i < n && j < m && a[p + i] === b[p + j]) {
      steps.push('=');
      i++;
      j++;
    } else if (i < n && (j >= m || L[(i + 1) * W + j] >= L[i * W + j + 1])) {
      steps.push('-');
      i++;
    } else {
      steps.push('+');
      j++;
    }
  }
  for (let k = 0; k < s; k++) steps.push('=');
  // куски: подряд общие — один, подряд правки — один
  let runs: WordRun[] = [];
  let i = 0;
  let j = 0;
  for (const st of steps) {
    const same = st === '=';
    let r = runs[runs.length - 1];
    if (!r || r.same !== same) runs.push((r = { same, a: [i, i], b: [j, j] }));
    if (st !== '+') r.a[1] = ++i;
    if (st !== '-') r.b[1] = ++j;
  }
  // мелкий общий кусок между двумя правками — внутрь правки
  for (let k = 1; k < runs.length - 1; k++) {
    const r = runs[k];
    if (!r.same || runs[k - 1].same || runs[k + 1].same || !glue(a.slice(r.a[0], r.a[1]))) continue;
    const x = runs[k - 1];
    const y = runs[k + 1];
    runs = [...runs.slice(0, k - 1), { same: false, a: [x.a[0], y.a[1]], b: [x.b[0], y.b[1]] }, ...runs.slice(k + 2)];
    k--;
  }
  const kept = runs.filter((r) => r.same).reduce((sum, r) => sum + r.a[1] - r.a[0], 0);
  if (kept < 0.4 * Math.max(a.length, b.length)) return null;
  return runs;
}
