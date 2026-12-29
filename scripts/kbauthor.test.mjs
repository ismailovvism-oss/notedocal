// Тесты «замечания автору» и «Сдать автору» (src/lib/kb/remarks.ts, src/lib/kb/reviewProgress.ts):
// распознавание `Автору · …` с `[к словам: …]` и без, сдача общим замечанием `Автору · Сдано[: приписка]`,
// что ещё не принято перед сдачей. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  authorWords,
  buildInner,
  FOR_AUTHOR,
  forAuthor,
  generalItems,
  handedIn,
  handIn,
  handInNote,
  openForAi,
  parseInner,
  parseRemarks,
  remarkAfter,
  remarkInItem,
  replyRemark,
  toAuthor,
} from '../src/lib/kb/remarks.ts';
import { handInLeft } from '../src/lib/kb/reviewProgress.ts';

test('замечание автору: «Автору · …» — с [к словам] и без; у прочих — нет', () => {
  assert.equal(FOR_AUTHOR, 'Автору ·');
  assert.equal(forAuthor(parseInner('Автору · тут довод непонятен')), true);
  const withPhrase = parseInner('[к словам: довод слабый] Автору · переделайте довод');
  assert.equal(withPhrase.phrase, 'довод слабый');
  assert.equal(forAuthor(withPhrase), true);
  assert.equal(authorWords(withPhrase.text), 'переделайте довод');
  // набрано руками без пробела перед точкой — тоже автору
  assert.equal(forAuthor(parseInner('Автору· учтите вот это')), true);
  // обычные замечания и пояснения слоя — для ИИ
  for (const raw of ['Тяжело читается', '[к словам: автору] проще', 'Правка слоя · антиии\n✓ убрал канцелярит', 'Автор пишет туманно', 'автору бы показать']) {
    assert.equal(forAuthor(parseInner(raw)), false, raw);
  }
  assert.equal(toAuthor('  учтите вот это '), 'Автору · учтите вот это');
  assert.equal(authorWords('обычное'), 'обычное');
});

test('замечание автору ложится в файл так же, как обычное: за абзацем и под пунктом списка', () => {
  const doc = 'Первый абзац.\n\nВторой абзац.\n';
  const out = apply(doc, remarkAfter(doc, 0, 13, toAuthor('довод непонятен'), 'Первый'));
  assert.equal(out, 'Первый абзац.\n\n{>>[к словам: Первый] Автору · довод непонятен<<}\n\nВторой абзац.\n');
  const [r] = parseRemarks(out);
  assert.deepEqual([r.kind, r.status, r.phrase, forAuthor(r), openForAi(r)], ['par', 'open', 'Первый', true, false]);
  const list = '- раз\n- два\n';
  const inItem = apply(list, remarkInItem(list, list.indexOf('два'), toAuthor('учтите')));
  assert.equal(inItem, '- раз\n- два\n  {>>Автору · учтите<<}\n');
  assert.equal(forAuthor(parseRemarks(inItem)[0]), true);
});

test('ответ автора в переписке: замечание остаётся «автору», состояние — по последнему значку', () => {
  const doc = `Абзац.\n\n{>>${buildInner({ text: toAuthor('переделайте довод') })}<<}\n`;
  const answered = apply(doc, replyRemark(doc, parseRemarks(doc)[0], '✓', 'переделал'));
  const r = parseRemarks(answered)[0];
  assert.deepEqual([forAuthor(r), r.status, r.thread.map((m) => m.text)], [true, 'done', ['переделал']]);
  const again = apply(answered, replyRemark(answered, r, '↩', 'а третий абзац?'));
  assert.deepEqual([forAuthor(parseRemarks(again)[0]), parseRemarks(again)[0].status], [true, 'open']);
});

test('openForAi: открытое и не автору', () => {
  const doc = 'А.\n\n{>>слабо<<}\n\nБ.\n\n{>>Автору · учтите<<}\n\nВ.\n\n{>>было\n✓ сделал<<}\n';
  assert.deepEqual(parseRemarks(doc).map(openForAi), [true, false, false]);
});

test('Сдать автору: общее замечание «Автору · Сдано», приписка — одной строкой; повтор — ещё одно', () => {
  const doc = 'Текст статьи.\n';
  const once = apply(doc, handIn(doc));
  assert.equal(once, 'Текст статьи.\n\n%%замечания\n1. Автору · Сдано\n%%\n');
  const r = parseRemarks(once)[0];
  assert.deepEqual([r.kind, handedIn(r), handInNote(r), forAuthor(r)], ['gen', true, '', true]);
  const twice = apply(once, handIn(once, '  третий абзац\nпосмотрите особо '));
  assert.deepEqual(generalItems(twice), ['Автору · Сдано', 'Автору · Сдано: третий абзац посмотрите особо']);
  const list = parseRemarks(twice);
  assert.deepEqual(list.map(handedIn), [true, true]);
  assert.equal(handInNote(list[1]), 'третий абзац посмотрите особо');
  // к прежним общим — в конец, их не трогая
  const withGen = 'Т.\n\n%%замечания\n1. Порядок не тот.\n%%\n';
  assert.deepEqual(generalItems(apply(withGen, handIn(withGen, 'всё'))), ['Порядок не тот.', 'Автору · Сдано: всё']);
});

test('«сдано» — только общее замечание автору со словом «Сдано» в начале', () => {
  const not = [
    '{>>Автору · Сдано<<}', // к абзацу, а не общее
    '%%замечания\n1. Сдано\n%%', // не автору
    '%%замечания\n1. Автору · Сданы не все слои\n%%',
    '%%замечания\n1. Автору · учтите сноски\n%%',
  ];
  for (const tail of not) assert.equal(parseRemarks(`Абзац.\n\n${tail}\n`).some(handedIn), false, tail);
  assert.equal(parseRemarks('Абзац.\n\n%%замечания\n1. Автору · Сдано: всё\n%%\n').some(handedIn), true);
});

test('handInLeft: правки ИИ, открытые, вопросы и непринятые ответы ИИ; замечания автору не мешают', () => {
  const clean = parseRemarks('А.\n\n{>>Автору · учтите<<}\n\n%%замечания\n1. Автору · Сдано\n%%\n');
  assert.deepEqual(handInLeft(clean, 0), []);
  const busy = parseRemarks('А.\n\n{>>слабо<<}\n\nБ.\n\n{>>иснад?\n❓ вынести в сноску?<<}\n\nВ.\n\n{>>канцелярит\n✓ поправил<<}\n\nГ.\n\n{>>Правка слоя · антиии\n✓ убрал<<}\n\nД.\n\n{>>Автору · учтите\n✓ учёл<<}\n');
  assert.deepEqual(handInLeft(busy, 2), ['правок ИИ не принято: 2', 'открытых замечаний для ИИ: 1', 'вопросов ИИ без ответа: 1', 'ответов ИИ не принято: 2']);
});
