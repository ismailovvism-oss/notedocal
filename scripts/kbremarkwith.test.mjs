// Тесты remarkWith (remarks.ts): замечание с готовым нутром — туда же, куда его ставит страница
// по ✎; на этом стоит `вычитка причина`. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, buildInner, parseRemarks, remarkAt, remarkWith } from '../src/lib/kb/remarks.ts';

const INNER = buildInner({ text: 'Правка слоя · норализатор', thread: [{ by: 'claude', mark: '✓', text: 'заменил «данный» на «этот»' }] });
const at = (doc, word) => apply(doc, remarkWith(doc, doc.indexOf(word), INNER));

test('абзац: отдельным абзацем следом, в состоянии «учтено»', () => {
  const out = at('Первый абзац.\n\nВторой абзац.\n', 'Первый');
  assert.equal(out, 'Первый абзац.\n\n{>>Правка слоя · норализатор\n✓ заменил «данный» на «этот»<<}\n\nВторой абзац.\n');
  const [r] = parseRemarks(out);
  assert.equal(r.status, 'done');
  assert.equal(r.anchor, 'Первый абзац.');
});

test('пункт списка и цитата — строкой прямо под своим местом', () => {
  assert.equal(at('- раз\n- два\n', 'два'), '- раз\n- два\n  {>>Правка слоя · норализатор\n  ✓ заменил «данный» на «этот»<<}\n');
  assert.equal(at('> выноска\n\nКонец.\n', 'выноска'), '> выноска\n> {>>Правка слоя · норализатор\n> ✓ заменил «данный» на «этот»<<}\n\nКонец.\n');
});

test('таблица и блок кода — за ними, а не внутри', () => {
  const t = at('| а | б |\n|---|---|\n| 1 | 2 |\n\nКонец.\n', '| 1');
  assert.ok(t.startsWith('| а | б |\n|---|---|\n| 1 | 2 |\n\n{>>Правка слоя'));
  const c = at('```\nкод\n\nещё\n```\n\nКонец.\n', 'код');
  assert.ok(c.startsWith('```\nкод\n\nещё\n```\n\n{>>Правка слоя'));
});

test('рядом уже стоит замечание автора: оба остаются, у нового своё состояние', () => {
  const doc = 'Абзац.\n\n{>>слабо<<}\n';
  const out = at(doc, 'Абзац');
  assert.deepEqual(parseRemarks(out).map((r) => [r.text, r.status]), [['Правка слоя · норализатор', 'done'], ['слабо', 'open']]);
});

test('remarkAt без нового параметра ведёт себя как раньше', () => {
  const r = remarkAt('Абзац.\n', 2);
  assert.ok('change' in r);
  assert.equal(r.change.insert, '\n\n{>><<}');
});

test('на самом замечании — ошибка, а не молчаливая вставка', () => {
  const doc = 'Абзац.\n\n{>>слабо<<}\n';
  assert.throws(() => remarkWith(doc, doc.indexOf('слабо'), INNER), /замечание/);
});
