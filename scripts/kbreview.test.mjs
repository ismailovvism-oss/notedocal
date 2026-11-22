// Тесты вычитки: «✓ Принять» одну правку Claude (blocks.ts, acceptChange) — снимок «до» поправлен
// так, что подсветка гаснет только у этого абзаца. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptChange, claudeChanges } from '../src/lib/kb/blocks.ts';
import { parseRemarks } from '../src/lib/kb/remarks.ts';

const BEFORE = [
  'Вступление про довод и его силу.',
  '{>>слабо сказано<<}',
  'Второй абзац остаётся.',
  'Третий про хадис о намерениях.',
  'Лишний абзац, который уйдёт.',
  'Пятый на месте.',
].join('\n\n');
// Claude: переписал первый и третий, добавил абзац между ними, убрал лишний, ответил в замечании
const AFTER = [
  'Вступление про довод и его настоящую силу.',
  '{>>слабо сказано\n✓ усилил<<}',
  'Второй абзац остаётся.',
  'Новый абзац Claude — связка к хадису.',
  'Третий про хадис о намерениях и его иснад.',
  'Пятый на месте.',
].join('\n\n');

/** Что подсвечено: [вид, начало текста] по блокам с правкой и убранные. */
const lit = (before, now = AFTER) => {
  const c = claudeChanges(before, AFTER, now);
  return {
    now: c.now.map((b, k) => [k, b.kind]).filter(([, kind]) => kind !== 'same'),
    removed: c.removed.map((r) => r.raw),
  };
};
const pickOf = (before, kind, now = AFTER) => claudeChanges(before, AFTER, now).now.findIndex((b) => b.kind === kind);

test('до принятия: два переписанных, один добавленный, один убранный', () => {
  assert.deepEqual(lit(BEFORE), { now: [[0, 'changed'], [2, 'added'], [3, 'changed']], removed: ['Лишний абзац, который уйдёт.'] });
});

test('принять переписанный: гаснет только он, соседние правки остаются как были', () => {
  const next = acceptChange(BEFORE, AFTER, { now: 0 });
  assert.ok(next);
  assert.deepEqual(lit(next), { now: [[2, 'added'], [3, 'changed']], removed: ['Лишний абзац, который уйдёт.'] });
  // «как было» у оставшегося — прежний текст
  assert.equal(claudeChanges(next, AFTER, AFTER).now[3].was, 'Третий про хадис о намерениях.');
  // замечание под абзацем в снимке осталось на месте, со своими словами
  assert.deepEqual(parseRemarks(next).map((r) => [r.text, r.anchor]), [['слабо сказано', 'Вступление про довод и его настоящую силу.']]);
});

test('принять добавленный: встаёт на своё место, соседний переписанный не становится «убран и добавлен»', () => {
  const next = acceptChange(BEFORE, AFTER, { now: pickOf(BEFORE, 'added') });
  assert.ok(next);
  assert.ok(next.includes('Второй абзац остаётся.\n\nНовый абзац Claude — связка к хадису.\n\nТретий про хадис'));
  assert.deepEqual(lit(next), { now: [[0, 'changed'], [3, 'changed']], removed: ['Лишний абзац, который уйдёт.'] });
});

test('принять убранный: больше не показывается, остальное на месте', () => {
  const g = claudeChanges(BEFORE, AFTER, AFTER).removed[0];
  const next = acceptChange(BEFORE, AFTER, { old: g.old });
  assert.ok(next);
  assert.ok(!next.includes('Лишний абзац'));
  assert.ok(!/\n{3,}/.test(next), 'без лишних пустых строк');
  assert.deepEqual(lit(next), { now: [[0, 'changed'], [2, 'added'], [3, 'changed']], removed: [] });
});

test('принять все по одной — правок не остаётся (тогда окно ведёт себя как «Принять все правки»)', () => {
  let before = BEFORE;
  for (let guard = 0; guard < 10; guard++) {
    const c = claudeChanges(before, AFTER, AFTER);
    const k = c.now.findIndex((b) => b.kind !== 'same');
    const pick = k >= 0 ? { now: k } : c.removed.length ? { old: c.removed[0].old } : null;
    if (!pick) break;
    before = acceptChange(before, AFTER, pick);
    assert.ok(before);
  }
  assert.deepEqual(lit(before), { now: [], removed: [] });
});

test('добавленный в самом начале и в конце; убранный последний', () => {
  const b = 'Первый.\n\nВторой.\n\nТретий уйдёт.\n';
  const a = 'Вводный Claude.\n\nПервый.\n\nВторой.\n\nИтог Claude.\n';
  const lit2 = (x) => {
    const c = claudeChanges(x, a, a);
    return [c.now.map((y) => y.kind).join(','), c.removed.length];
  };
  assert.deepEqual(lit2(b), ['added,same,same,added', 1]);
  const first = acceptChange(b, a, { now: 0 });
  assert.ok(first.startsWith('Вводный Claude.\n\nПервый.'));
  assert.deepEqual(lit2(first), ['same,same,same,added', 1]);
  const last = acceptChange(first, a, { now: 3 });
  assert.deepEqual(lit2(last), ['same,same,same,same', 1]);
  const gone = acceptChange(last, a, { old: claudeChanges(last, a, a).removed[0].old });
  assert.deepEqual(lit2(gone), ['same,same,same,same', 0]);
  assert.ok(gone.endsWith('\n') && !gone.endsWith('\n\n'), 'перевод строки в конце файла как был');
});

test('автор поправил абзац после круга — он уже не правка Claude, принимать нечего', () => {
  const mine = AFTER.replace('и его настоящую силу', 'и его силу, как я её вижу');
  assert.equal(pickOf(BEFORE, 'changed', mine), 3);
  assert.equal(acceptChange(BEFORE, mine, { now: 2 }) !== null, true); // добавленный Claude — есть
  assert.equal(acceptChange(BEFORE, mine, { now: 1 }), null); // не тронутый — нечего
});

test('переписанный пункт списка с замечанием под пунктом: замечание в снимке остаётся', () => {
  const b = '- пункт один\n  {>>к первому<<}\n- пункт два про довод\n\nКонец.';
  const a = '- пункт один\n  {>>к первому\n✓ да<<}\n- пункт два про хадис\n\nКонец.';
  assert.deepEqual(claudeChanges(b, a, a).now.map((x) => x.kind), ['changed', 'same']);
  const next = acceptChange(b, a, { now: 0 });
  assert.deepEqual(claudeChanges(next, a, a).now.map((x) => x.kind), ['same', 'same']);
  assert.deepEqual(parseRemarks(next).map((r) => r.text), ['к первому']);
});
