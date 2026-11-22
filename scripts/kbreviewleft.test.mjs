// Тесты «осталось решить K из N» в вычитке (src/lib/kb/reviewProgress.ts): решённая правка любого
// вида гаснет, «всего за круг» не убывает, «↓ К следующему» идёт по порядку. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptChange, claudeChanges } from '../src/lib/kb/blocks.ts';
import { fixesLeft, nextTarget, roundOf, roundTotal } from '../src/lib/kb/reviewProgress.ts';

const BEFORE = ['Вступление про довод.', 'Второй остаётся.', 'Третий про хадис.', 'Лишний уйдёт.', 'Пятый на месте.'].join('\n\n');
// Claude: переписал первый, добавил абзац, убрал «Лишний»
const AFTER = ['Вступление про довод и его силу.', 'Второй остаётся.', 'Новый абзац Claude.', 'Третий про хадис.', 'Пятый на месте.'].join('\n\n');
const left = (before, now) => fixesLeft(claudeChanges(before, AFTER, now));

test('до решения: осталось три (переписан, добавлен, убран)', () => {
  const d = claudeChanges(BEFORE, AFTER, AFTER);
  assert.deepEqual(
    d.now.map((b) => b.kind),
    ['changed', 'same', 'added', 'same', 'same'],
  );
  assert.equal(d.removed.length, 1);
  assert.equal(left(BEFORE, AFTER), 3);
});

test('«✓ Принять» гасит правку любого вида', () => {
  for (const pick of [{ now: 0 }, { now: 2 }, { old: claudeChanges(BEFORE, AFTER, AFTER).removed[0].old }]) {
    const next = acceptChange(BEFORE, AFTER, pick);
    assert.ok(next, JSON.stringify(pick));
    assert.equal(left(next, AFTER), 2, JSON.stringify(pick));
  }
});

test('«↩ Вернуть как было», «Убрать», «Вернуть» тоже гасят — правки больше нет', () => {
  // переписанный — прежний текст
  assert.equal(left(BEFORE, AFTER.replace('Вступление про довод и его силу.', 'Вступление про довод.')), 2);
  // добавленный — убран
  assert.equal(left(BEFORE, AFTER.replace('Новый абзац Claude.\n\n', '')), 2);
  // убранный — возвращён на место
  assert.equal(left(BEFORE, AFTER.replace('Пятый на месте.', 'Лишний уйдёт.\n\nПятый на месте.')), 2);
  // всё вернули — решать нечего
  assert.equal(left(BEFORE, BEFORE), 0);
});

test('автор сам переписал абзац Claude — он уже не правка Claude, в «осталось» не считается', () => {
  assert.equal(left(BEFORE, AFTER.replace('и его силу', 'и его большую силу')), 2);
});

test('всего за круг запоминается на первом показе и не убывает; новый круг — заново', () => {
  const r1 = roundOf(AFTER);
  let { n, saved } = roundTotal({}, '/статья.md', r1, 3, 1);
  assert.equal(n, 3);
  ({ n, saved } = roundTotal(saved, '/статья.md', r1, 1, 2));
  assert.equal(n, 3);
  // ничего не поменялось — та же запись, писать в хранилище нечего
  const same = roundTotal(saved, '/статья.md', r1, 1, 3);
  assert.equal(same.saved, saved);
  // новый круг (другой снимок «после») — счёт с нуля
  const r2 = roundOf(AFTER + '\n\nЕщё абзац.');
  assert.notEqual(r1, r2);
  assert.equal(roundTotal(saved, '/статья.md', r2, 5, 4).n, 5);
  // запомненное без своего файла не путается с другим
  assert.equal(roundTotal(saved, '/другая.md', r1, 2, 5).n, 2);
});

test('хранится не больше 40 файлов — самые давние уходят', () => {
  let saved = {};
  for (let i = 0; i < 45; i++) saved = roundTotal(saved, `/ф${i}.md`, 'к', 1, i).saved;
  assert.equal(Object.keys(saved).length, 40);
  assert.ok(!('/ф0.md' in saved) && '/ф44.md' in saved);
});

test('«↓ К следующему»: ближайший видимый или ниже, потом по порядку, за последним — первый', () => {
  const items = [
    { top: -300, bottom: -200 }, // выше экрана
    { top: 100, bottom: 160 }, // на экране
    { top: 900, bottom: 960 }, // ниже
  ];
  const view = { top: 0, bottom: 800 };
  assert.equal(nextTarget(items, view), 1);
  // прошлый переход ещё на экране — к следующему за ним
  assert.equal(nextTarget(items, view, 1), 2);
  assert.equal(nextTarget(items, { top: 600, bottom: 1400 }, 2), 0);
  // прошлый ушёл с экрана (прокрутили сами) — снова ближайший
  assert.equal(nextTarget(items, { top: 120 + 800, bottom: 1700 }, 0), 2);
  // всё выше экрана — с начала
  assert.equal(nextTarget(items, { top: 2000, bottom: 2800 }), 0);
  assert.equal(nextTarget([], view), -1);
});
