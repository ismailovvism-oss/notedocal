// Тесты сравнения рядом: «было», вариант Claude, «моё». npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { arabicChanged, joinCol, layout, parseManifest, plainForClaude, takeInto, upsertColumn } from '../src/lib/kb/compare.ts';
import { parseRemarks } from '../src/lib/kb/remarks.ts';

const AR = 'إِنَّمَا الْأَعْمَالُ بِالنِّيَّاتِ';
const BASE = `# Заголовок

Первый абзац о доводе и его слабости.

{>>Довод слабый<<}

${AR}

Третий абзац: вывод статьи[^1].

Лишний абзац, который Claude уберёт совсем.

[^1]: Бухари, 1.

%%замечания
1. Общее про порядок.
%%
`;
const VARIANT = `# Заголовок

Первый абзац о доводе, переписанный и усиленный.

${AR}

Новый абзац от Claude про совсем другое.

Третий абзац: вывод статьи[^1].

[^1]: Бухари, 1.
`;

const MIX = `# Заголовок\n\nПервый абзац о доводе, переписанный и усиленный.\n\n${AR}\n\nМой собственный абзац, ни на что не похожий.\n\nТретий абзац: вывод статьи[^1].`;

test('раскладка: колонки против «было» — тот же, переписан, добавлен, убран; пустая колонка', () => {
  const { rows, cells } = layout(BASE, [VARIANT, MIX, '']);
  const a = (r) => (r.a?.raw ?? '').slice(0, 12);
  assert.deepEqual(
    rows.map((r, i) => [a(r), r.kinds.join(','), cells[0][i].slice(0, 12), cells[1][i].slice(0, 12)]),
    [
      ['# Заголовок', 'same,same,none', '# Заголовок', '# Заголовок'],
      ['Первый абзац', 'changed,changed,none', 'Первый абзац', 'Первый абзац'],
      [AR.slice(0, 12), 'same,same,none', AR.slice(0, 12), AR.slice(0, 12)],
      ['', 'added,added,none', 'Новый абзац ', 'Мой собствен'],
      ['Третий абзац', 'same,same,none', 'Третий абзац', 'Третий абзац'],
      ['Лишний абзац', 'removed,removed,none', '', ''],
    ],
  );
  assert.deepEqual(rows[1].a.notes.map((n) => n.text), ['Довод слабый']);
  assert.ok(cells[2].every((c) => c === ''));
  // без колонок — только «было»
  assert.equal(layout(BASE, []).rows.length, 5);
});

test('→ в колонку: заменяет абзац этой строки, своё автора не трогает', () => {
  const { rows, cells } = layout(BASE, [VARIANT, MIX]);
  // ключи строки — «было» и другие колонки (не та, куда собирают)
  const keys = (i) => [rows[i].a?.raw ?? '', ...cells.filter((_, k) => k !== 1).map((c) => c[i])];
  // в строке добавленных: у Claude — свой, у меня — свой; абзац Claude встаёт перед моим
  assert.equal(takeInto(keys(3), cells[1][3], cells[0][3]), 'Новый абзац от Claude про совсем другое.\n\nМой собственный абзац, ни на что не похожий.');
  // у переписанного: «было» вместо варианта — замена на месте
  assert.equal(takeInto(keys(1), cells[1][1], rows[1].a.raw), 'Первый абзац о доводе и его слабости.');
  assert.equal(takeInto(keys(1), '', cells[0][1]), cells[0][1]);
});

test('итог колонки: замечание — за своим абзацем, у убранного — в общие; сноски и общие на месте; арабский цел', () => {
  const { rows, cells } = layout(BASE, [VARIANT, MIX]);
  const out = joinCol(rows, cells[1], BASE, [VARIANT]);
  assert.ok(out.startsWith('# Заголовок\n\nПервый абзац о доводе, переписанный и усиленный.\n\n{>>Довод слабый<<}\n\n' + AR + '\n\nМой собственный абзац, ни на что не похожий.\n\nТретий абзац: вывод статьи[^1].\n\n[^1]: Бухари, 1.'));
  assert.deepEqual(parseRemarks(out).filter((r) => r.kind === 'gen').map((r) => r.text), ['Общее про порядок.']);
  // замечание к абзацу, которого в колонке нет, — в общие, с началом его текста
  const base2 = BASE.replace('Лишний абзац, который Claude уберёт совсем.', 'Лишний абзац, который Claude уберёт совсем.\n\n{>>К лишнему<<}');
  const l2 = layout(base2, [MIX]);
  const g2 = parseRemarks(joinCol(l2.rows, l2.cells[0], base2)).filter((r) => r.kind === 'gen');
  assert.deepEqual(g2.map((r) => [r.text, r.gone]), [['Общее про порядок.', undefined], ['К лишнему', 'Лишний абзац, который Claude уберёт совсем.']]);
  // определение сноски — из другой колонки, если в «было» его нет
  const l3 = layout('Абзац.', ['Абзац со сноской[^2].\n\n[^2]: Муслим, 5.']);
  assert.equal(joinCol(l3.rows, l3.cells[0], 'Абзац.', ['Абзац со сноской[^2].\n\n[^2]: Муслим, 5.']), 'Абзац со сноской[^2].\n\n[^2]: Муслим, 5.\n');
});

test('текст для Claude — без замечаний, со сносками; изменённый арабский заметен', () => {
  const plain = plainForClaude(BASE);
  assert.ok(!plain.includes('{>>') && !plain.includes('%%'));
  assert.ok(plain.includes('[^1]: Бухари, 1.') && plain.includes(AR));
  assert.deepEqual(arabicChanged(BASE, VARIANT), []);
  assert.deepEqual(arabicChanged(BASE, VARIANT.replace('بِالنِّيَّاتِ', 'بالنيات')), ['إِنَّمَا الْأَعْمَالُ بالنيات']);
});

test('список колонок: завести, обновить по названию, испорченный файл — пустой список', () => {
  let n = 0;
  const id = () => `c${++n}`;
  let r = upsertColumn({ columns: [] }, 'Claude — проще', 'ии', 1, 'упрости', id);
  assert.deepEqual([r.fresh, r.col.id, r.col.file], [true, 'c1', 'c1.md']);
  r = upsertColumn(r.m, 'моё', 'своё', 2, undefined, id);
  r = upsertColumn(r.m, 'claude — ПРОЩЕ', 'ии', 3, 'ещё проще', id);
  assert.deepEqual([r.fresh, r.col.id, r.col.at, r.col.task], [false, 'c1', 3, 'ещё проще']);
  assert.deepEqual(r.m.columns.map((c) => c.name), ['Claude — проще', 'моё']);
  assert.deepEqual(parseManifest('{не json'), { columns: [] });
  assert.deepEqual(parseManifest(JSON.stringify(r.m)).columns.length, 2);
});

test('большая статья в три колонки раскладывается быстро', () => {
  const words = (k) => Array.from({ length: 40 }, (_, i) => `слово${(k * 7 + i) % 300}`).join(' ');
  const base = Array.from({ length: 700 }, (_, k) => `Абзац ${k}: ${words(k)}.`).join('\n\n');
  const v1 = Array.from({ length: 650 }, (_, k) => `Переписано ${k}: ${words(k + 1)} и ещё.`).join('\n\n');
  const t0 = Date.now();
  const { rows, cells } = layout(base, [v1, base, '']);
  assert.ok(Date.now() - t0 < 3000, `долго: ${Date.now() - t0} мс`);
  assert.equal(rows.filter((r) => r.a).length, 700);
  assert.equal(cells[0].filter(Boolean).length, 650);
  assert.equal(cells[1].filter(Boolean).length, 700);
});
