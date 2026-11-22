// Пометки по словам в абзаце, переписанном Claude (вычитка; 23.11.2026, src/lib/kb/wordDiff.ts).
// В самом абзаце новые слова подчёркнуты (`ins.pv-ins`), убранные стоят на своём месте бледно
// и зачёркнуто (`del.pv-del`, не выделяются мышью — их нет в тексте); в «как было» зачёркнуто
// то, что убрано. Работает по отрисованному блоку: слова — по кускам текста, так что разметка
// (жирный, ссылка, номер сноски, арабский кусок) их не склеивает и не режет. Текст файла не меняется.

import { wordDiff, wordsOf, type Word } from '../lib/kb/wordDiff';

/** Слова отрисованного блока с местами в его общем тексте (textContent). */
function domWords(root: Node): { words: Word[]; text: string } {
  const words: Word[] = [];
  let text = '';
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const t = n.textContent ?? '';
    words.push(...wordsOf(t, text.length));
    text += t;
  }
  return { words, text };
}

function texts(root: Node): Text[] {
  const out: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n as Text);
  return out;
}

/** Кусок общего текста [from, to) — в элемент, по каждому текстовому куску отдельно (пробелы между
 *  ячейками и абзацами не трогаются). Отдаёт первый элемент. */
function wrap(root: Node, from: number, to: number, make: () => HTMLElement): HTMLElement | null {
  const segs: { node: Text; a: number; b: number }[] = [];
  let at = 0;
  for (const n of texts(root)) {
    const len = n.data.length;
    const a = Math.max(from, at) - at;
    const b = Math.min(to, at + len) - at;
    if (a < b && n.data.slice(a, b).trim()) segs.push({ node: n, a, b });
    at += len;
    if (at >= to) break;
  }
  let first: HTMLElement | null = null;
  for (const s of segs.reverse()) {
    let node = s.node;
    if (s.b < node.data.length) node.splitText(s.b);
    if (s.a > 0) node = node.splitText(s.a);
    const el = make();
    node.parentNode!.insertBefore(el, node);
    el.appendChild(node);
    first = el;
  }
  return first;
}

/** Вставить узлы в место `g` общего текста: в начало слова (`end` — сразу за концом слова). */
function insertAt(root: Node, g: number, end: boolean, ...nodes: (Node | string)[]) {
  let at = 0;
  for (const n of texts(root)) {
    const len = n.data.length;
    if (end ? g > at && g <= at + len : g >= at && g < at + len) {
      const off = g - at;
      if (off === len) n.after(...nodes);
      else if (off === 0) n.before(...nodes);
      else n.splitText(off).before(...nodes);
      return;
    }
    at += len;
  }
}

const el = (tag: string, cls: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const wordy = (s: string) => /[\p{L}\p{N}]/u.test(s);
/** Пробел при убранном — как и оно само, не выделяется: фраза для замечания берётся из текста файла. */
const gap = () => el('span', 'pv-gap', ' ');

/** Сравнить отрисованный блок `root` с другой стороной (`otherHtml`): side 'new' — root нынешний
 *  абзац, 'old' — прежний («как было»). Слова сверяются сразу, по нетронутому блоку; пометки
 *  ставит возвращённая функция — её зовут после подсветки фраз замечаний (та не меняет текст,
 *  а пометки дробят его на куски). null — пометок не будет (переписан почти целиком). */
export function wordMarks(root: HTMLElement, otherHtml: string, side: 'old' | 'new'): (() => void) | null {
  const box = document.createElement('div');
  box.innerHTML = otherHtml;
  const mine = domWords(root);
  const other = domWords(box);
  const [A, B] = side === 'new' ? [other, mine] : [mine, other];
  const runs = wordDiff(
    A.words.map((w) => w.t),
    B.words.map((w) => w.t),
  );
  const edits = runs?.filter((r) => !r.same) ?? [];
  if (!edits.length) return null;
  return () => {
    // от конца к началу: вставки не сдвигают места ещё не помеченного
    if (side === 'old') {
      for (const r of [...edits].reverse()) if (r.a[1] > r.a[0]) wrap(root, A.words[r.a[0]].from, A.words[r.a[1] - 1].to, () => el('del', 'pv-del'));
      return;
    }
    const ins = new Map<(typeof edits)[number], HTMLElement | null>();
    for (const r of [...edits].reverse()) if (r.b[1] > r.b[0]) ins.set(r, wrap(root, B.words[r.b[0]].from, B.words[r.b[1] - 1].to, () => el('ins', 'pv-ins')));
    for (const r of [...edits].reverse()) {
      if (r.a[1] === r.a[0]) continue;
      const from = A.words[r.a[0]].from;
      const to = A.words[r.a[1] - 1].to;
      const gone = A.text.slice(from, to).replace(/\s+/g, ' ');
      const del = el('del', 'pv-del', gone);
      del.title = 'Убрано Claude';
      const next = ins.get(r);
      if (next) {
        next.before(del, wordy(gone) && wordy(next.textContent ?? '') ? gap() : '');
        continue;
      }
      // пробелы вокруг — как были в прежнем тексте: «хвост ~~целиком~~.», «а ~~б~~ в»
      const ws = (s: string | undefined) => !!s && /\s/.test(s);
      const tail = r.b[0] < B.words.length;
      const g = tail ? B.words[r.b[0]].from : B.words.length ? B.words[B.words.length - 1].to : -1;
      if (g < 0) {
        root.append(del);
        continue;
      }
      const lead = ws(A.text[from - 1]) && !ws(B.text[g - 1]) ? gap() : '';
      insertAt(root, g, !tail, lead, del, tail && ws(A.text[to]) ? gap() : '');
    }
  };
}
