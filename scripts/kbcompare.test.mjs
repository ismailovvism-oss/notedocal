// Тесты сравнения рядом: «было», вариант Claude, «моё». npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { arabicChanged, asMain, bestMatch, parseManifest, piecesOf, plainForClaude, similarity, spansOf, upsertColumn } from '../src/lib/kb/compare.ts';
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

// переработан кардинально: сокращён, переставлен, слит, один абзац убран
const REWORK = `# Заголовок

Третий абзац: вывод статьи[^1] — теперь в начале.

${AR}

Первый абзац о доводе, переписанный и усиленный.

Совсем новый абзац от Claude.
`;

test('похожий абзац — где бы он ни стоял: переставлен, переписан, нет такого', () => {
  const others = piecesOf(REWORK).map((p) => p.raw);
  const base = piecesOf(BASE).map((p) => p.raw);
  assert.equal(others[bestMatch(base[1], others)], 'Первый абзац о доводе, переписанный и усиленный.'); // переехал вниз и переписан
  assert.equal(others[bestMatch(base[3], others)], 'Третий абзац: вывод статьи[^1] — теперь в начале.'); // переехал наверх
  assert.equal(others[bestMatch(base[2], others)], AR); // арабский — тот же
  assert.equal(bestMatch(base[4], others), -1); // «лишний» убран — похожего нет
  assert.equal(bestMatch('Совсем другие слова здесь', base), -1);
  // места абзацев — для окна правки
  const sp = spansOf(BASE);
  assert.equal(BASE.slice(sp[1].from, sp[1].from + 12), 'Первый абзац');
  assert.equal(sp.length, 5);
});

test('сделать основным: замечание едет за своим абзацем туда, куда он переехал; у убранного — в общие', () => {
  const base2 = BASE.replace('Лишний абзац, который Claude уберёт совсем.', 'Лишний абзац, который Claude уберёт совсем.\n\n{>>К лишнему<<}');
  const out = asMain(base2, REWORK, []);
  assert.ok(out.startsWith('# Заголовок\n\nТретий абзац: вывод статьи[^1] — теперь в начале.\n\n' + AR + '\n\nПервый абзац о доводе, переписанный и усиленный.\n\n{>>Довод слабый<<}\n\nСовсем новый абзац от Claude.'));
  // сноска: ссылка есть, определения в варианте нет — из «было»
  assert.ok(out.includes('\n\n[^1]: Бухари, 1.'));
  const gen = parseRemarks(out).filter((r) => r.kind === 'gen');
  assert.deepEqual(gen.map((r) => [r.text, r.gone]), [['Общее про порядок.', undefined], ['К лишнему', 'Лишний абзац, который Claude уберёт совсем.']]);
  assert.ok(out.includes(AR));
  // свои замечания и определения сносок в тексте окна — остаются
  const own = asMain('Абзац.', 'Абзац со сноской[^2].\n\n{>>моё замечание<<}\n\n[^2]: Муслим, 5.');
  assert.equal(own, 'Абзац со сноской[^2].\n\n{>>моё замечание<<}\n\n[^2]: Муслим, 5.\n');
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

test('похожий абзац в большой статье ищется быстро', () => {
  const words = (k) => Array.from({ length: 40 }, (_, i) => `слово${(k * 7 + i) % 300}`).join(' ');
  const base = Array.from({ length: 700 }, (_, k) => `Абзац ${k}: ${words(k)}.`);
  const other = Array.from({ length: 650 }, (_, k) => `Переписано ${k}: ${words(k + 1)} и ещё.`).reverse();
  const sim = similarity();
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) bestMatch(base[i * 10], other, sim);
  assert.ok(Date.now() - t0 < 1500, `долго: ${Date.now() - t0} мс`);
});
