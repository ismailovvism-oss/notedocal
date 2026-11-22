// «↓ К следующему» в вычитке (23.11.2026): прокрутить просмотр к ближайшему абзацу, по которому
// ещё нет решения, — зелёному или строке «Claude убрал абзац». Выбор — src/lib/kb/reviewProgress.ts
// (nextTarget), кнопка и счётчик «осталось решить» — ./NotePane.tsx.

import { nextTarget } from '../lib/kb/reviewProgress';

/** `work` — блок заметки с просмотром внутри (.dk-work), `last` — куда переходили в прошлый раз.
 *  Отдаёт, куда перешли (null — неразобранных в просмотре нет). */
export function goNextFix(work: HTMLElement | null, last: HTMLElement | null): HTMLElement | null {
  const list = [...(work?.querySelectorAll<HTMLElement>('.dk-preview .pv-block.fixed, .dk-preview .pv-gone') ?? [])];
  if (!work || !list.length) return null;
  // видимая часть текста — страница заметки без закреплённой шапки
  const page = work.closest('.dk-page');
  const pr = page?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
  const head = page?.querySelector('.dk-note-head')?.getBoundingClientRect().height ?? 0;
  const i = nextTarget(
    list.map((e) => e.getBoundingClientRect()),
    { top: pr.top + head, bottom: pr.bottom },
    last ? list.indexOf(last) : -1,
  );
  const el = list[i];
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // вспышка — куда перешли (класс снимается и ставится заново: повторный переход тоже виден)
  el.classList.remove('pv-next');
  void el.offsetWidth;
  el.classList.add('pv-next');
  setTimeout(() => el.classList.remove('pv-next'), 1600);
  return el;
}
