// Тесты сравнения рядом: «было», вариант Claude, «моё». npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { arabicChanged, joinMine, placeMine, plainForClaude, rowsOf, takeInto } from '../src/lib/kb/compare.ts';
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

test('строки: тот же, переписан, добавлен, убран; замечание — при своём абзаце', () => {
  const rows = rowsOf(BASE, VARIANT);
  assert.deepEqual(
    rows.map((r) => [r.kind, (r.a?.raw ?? '').slice(0, 12), (r.b?.raw ?? '').slice(0, 12)]),
    [
      ['same', '# Заголовок', '# Заголовок'],
      ['changed', 'Первый абзац', 'Первый абзац'],
      ['same', AR.slice(0, 12), AR.slice(0, 12)],
      ['added', '', 'Новый абзац '],
      ['same', 'Третий абзац', 'Третий абзац'],
      ['removed', 'Лишний абзац', ''],
    ],
  );
  assert.deepEqual(rows[1].a.notes.map((n) => n.text), ['Довод слабый']);
  // без варианта — только абзацы статьи
  assert.deepEqual(rowsOf(BASE, null).map((r) => r.kind), ['only', 'only', 'only', 'only', 'only']);
});

test('«моё»: копия «было», смесь, свой абзац, пусто', () => {
  const rows = rowsOf(BASE, VARIANT);
  const copy = placeMine(rows, plainForClaude(BASE));
  assert.equal(copy[1], 'Первый абзац о доводе и его слабости.');
  assert.equal(copy[3], ''); // добавленного Claude в «было» нет
  assert.equal(copy[5], 'Лишний абзац, который Claude уберёт совсем.');
  // смесь: первый — от Claude, свой абзац после арабского, лишнего нет
  const mix = `# Заголовок\n\nПервый абзац о доводе, переписанный и усиленный.\n\n${AR}\n\nМой собственный абзац, ни на что не похожий.\n\nТретий абзац: вывод статьи[^1].`;
  const cells = placeMine(rows, mix);
  assert.equal(cells[1], 'Первый абзац о доводе, переписанный и усиленный.');
  assert.equal(cells[2], AR);
  // свой абзац — в строке, где он стоял (за арабским, рядом с добавленным Claude)
  assert.equal(cells[3], 'Мой собственный абзац, ни на что не похожий.');
  // «→ в моё» с добавленным Claude: своё автора не затирается, абзац Claude встаёт перед ним
  assert.equal(takeInto(rows[3], cells[3], rows[3].b.raw), 'Новый абзац от Claude про совсем другое.\n\nМой собственный абзац, ни на что не похожий.');
  // у переписанного: «было» вместо варианта — замена на месте
  assert.equal(takeInto(rows[1], cells[1], rows[1].a.raw), 'Первый абзац о доводе и его слабости.');
  assert.equal(takeInto(rows[1], '', rows[1].b.raw), rows[1].b.raw);
  assert.equal(cells[4], 'Третий абзац: вывод статьи[^1].');
  assert.equal(cells[5], '');
  assert.deepEqual(placeMine(rows, ''), ['', '', '', '', '', '']);
});

test('итог: замечание — за своим абзацем, у убранного — в общие; сноска и общие на месте; арабский цел', () => {
  const rows = rowsOf(BASE, VARIANT);
  const cells = placeMine(rows, plainForClaude(BASE));
  cells[1] = 'Первый абзац о доводе, переписанный и усиленный.';
  cells[5] = ''; // лишний убран
  const out = joinMine(rows, cells, BASE, VARIANT);
  assert.ok(out.startsWith('# Заголовок\n\nПервый абзац о доводе, переписанный и усиленный.\n\n{>>Довод слабый<<}\n\n' + AR + '\n\nТретий абзац: вывод статьи[^1].\n\n[^1]: Бухари, 1.'));
  assert.ok(out.includes(AR));
  const gen = parseRemarks(out).filter((r) => r.kind === 'gen').map((r) => r.text);
  assert.deepEqual(gen, ['Общее про порядок.']);
  // замечание к абзацу, который убрали, — в общие, с началом его текста
  const base2 = BASE.replace('Лишний абзац, который Claude уберёт совсем.', 'Лишний абзац, который Claude уберёт совсем.\n\n{>>К лишнему<<}');
  const rows2 = rowsOf(base2, VARIANT);
  const cells2 = placeMine(rows2, plainForClaude(base2));
  cells2[5] = '';
  const out2 = joinMine(rows2, cells2, base2, VARIANT);
  const g2 = parseRemarks(out2).filter((r) => r.kind === 'gen');
  assert.deepEqual(g2.map((r) => [r.text, r.gone]), [['Общее про порядок.', undefined], ['К лишнему', 'Лишний абзац, который Claude уберёт совсем.']]);
  // сноска из варианта, если в «было» её нет
  const out3 = joinMine(rowsOf('Абзац.', 'Абзац со сноской[^2].\n\n[^2]: Муслим, 5.'), ['Абзац со сноской[^2].'], 'Абзац.', 'Абзац со сноской[^2].\n\n[^2]: Муслим, 5.');
  assert.equal(out3, 'Абзац со сноской[^2].\n\n[^2]: Муслим, 5.\n');
});

test('текст для Claude — без замечаний, со сносками; изменённый арабский заметен', () => {
  const plain = plainForClaude(BASE);
  assert.ok(!plain.includes('{>>') && !plain.includes('%%'));
  assert.ok(plain.includes('[^1]: Бухари, 1.') && plain.includes(AR));
  assert.deepEqual(arabicChanged(BASE, VARIANT), []);
  const broken = VARIANT.replace('بِالنِّيَّاتِ', 'بالنيات');
  assert.deepEqual(arabicChanged(BASE, broken), ['إِنَّمَا الْأَعْمَالُ بالنيات']);
});

test('большая статья, переписанная целиком, раскладывается быстро', () => {
  const words = (k) => Array.from({ length: 40 }, (_, i) => `слово${(k * 7 + i) % 300}`).join(' ');
  const base = Array.from({ length: 700 }, (_, k) => `Абзац ${k}: ${words(k)}.`).join('\n\n');
  const variant = Array.from({ length: 650 }, (_, k) => `Переписано ${k}: ${words(k + 1)} и ещё.`).join('\n\n');
  const t0 = Date.now();
  const rows = rowsOf(base, variant);
  const cells = placeMine(rows, base);
  assert.ok(Date.now() - t0 < 3000, `долго: ${Date.now() - t0} мс`);
  assert.equal(rows.filter((r) => r.a).length, 700);
  assert.equal(rows.filter((r) => r.b).length, 650);
  assert.equal(cells.filter(Boolean).length, 700);
});
