// Тесты «📱 на телефон»: какие заметки хранилища в облаке и что с ними при сверке. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { INBOX_QUIET, dirKey, embeddedFiles, folderKey, inboxOf, isMirror, phoneMode, planPhoneSync, staleFolders, vaultDirFor } from '../src/lib/kb/phone.ts';

const v = (path, extra = {}, at = 10) => ({ id: 'v:' + path, title: path, body: '', date: null, createdAt: at, updatedAt: at, vault: { path }, ...extra });
const copy = (id, sync, at = 10, extra = {}) => ({ id, title: 'x', body: '', date: null, createdAt: 1, updatedAt: at, vaultSync: { vault: 'Заметки', path: 'a.md', at: 10, cloudAt: 10, mode: 'text', ...sync }, ...extra });
let n = 0;
const mk = () => `id${++n}`;

test('режим: своя отметка, ближайшая папка, «не надо» сильнее папки', () => {
  const folders = { Ислам: 'text', 'Ислам/Книги': 'files', Личное: 'off' };
  assert.equal(phoneMode(v('Ислам/Маджлис.md'), folders), 'text');
  assert.equal(phoneMode(v('Ислам/Книги/Тафсир.md'), folders), 'files');
  assert.equal(phoneMode(v('Ислам/Маджлис.md', { toPhone: 'off' }), folders), null);
  assert.equal(phoneMode(v('Личное/Дневник.md', { toPhone: 'text' }), folders), 'text');
  assert.equal(phoneMode(v('Корень.md'), folders), null);
  assert.equal(phoneMode(v('Корень.md'), { '': 'text' }), 'text'); // всё хранилище
});

test('без постоянного id — выдать; с id и без копии — отправить', () => {
  const p = planPhoneSync('Заметки', [v('a.md', { toPhone: 'text' }), v('b.md', { toPhone: 'files', cloud: 'B' }), v('c.md')], [], {}, mk);
  assert.deepEqual(p.assign.map((x) => x.id), ['v:a.md']);
  assert.deepEqual(p.push.map((x) => [x.cloud, x.mode]), [['B', 'files']]);
});

test('правили файл — в облако; правили на телефоне — в файл; обе — позднее', () => {
  const file = v('a.md', { toPhone: 'text', cloud: 'A' }, 20);
  assert.equal(planPhoneSync('Заметки', [file], [copy('A', {}, 10)], {}, mk).push.length, 1);
  const phone = v('a.md', { toPhone: 'text', cloud: 'A' }, 10);
  assert.equal(planPhoneSync('Заметки', [phone], [copy('A', {}, 30)], {}, mk).pull.length, 1);
  const both = planPhoneSync('Заметки', [v('a.md', { toPhone: 'text', cloud: 'A' }, 20)], [copy('A', {}, 30)], {}, mk);
  assert.equal(both.pull.length, 1);
  assert.equal(both.push.length, 0);
  const same = planPhoneSync('Заметки', [v('a.md', { toPhone: 'text', cloud: 'A' }, 10)], [copy('A', {}, 10)], {}, mk);
  assert.deepEqual([same.push.length, same.pull.length, same.drop.length], [0, 0, 0]);
});

test('сменили режим или переименовали файл — отправить заново; сняли отметку — убрать копию', () => {
  assert.equal(planPhoneSync('Заметки', [v('a.md', { toPhone: 'files', cloud: 'A' }, 10)], [copy('A', {}, 10)], {}, mk).push.length, 1);
  assert.equal(planPhoneSync('Заметки', [v('b.md', { toPhone: 'text', cloud: 'A' }, 10)], [copy('A', {}, 10)], {}, mk).push.length, 1);
  const off = planPhoneSync('Заметки', [v('a.md', { cloud: 'A' }, 10)], [copy('A', {}, 10)], {}, mk);
  assert.deepEqual(off.drop.map((c) => c.id), ['A']);
  // копии другого хранилища не трогаем
  assert.equal(planPhoneSync('Другое', [], [copy('A', {}, 10)], {}, mk).drop.length, 0);
});

test('встроенные файлы — не .md, без повторов, с подписью', () => {
  assert.deepEqual(embeddedFiles('![[Ибн Касир, т.1.pdf]] и ![[Заметка]] ![[x.md]] ![[фото.jpg|200]] ![[Ибн Касир, т.1.pdf]]'), ['Ибн Касир, т.1.pdf', 'фото.jpg']);
});

test('после записи правки с телефона — только запомнить новое время файла, не отправлять назад', () => {
  const p = planPhoneSync('Заметки', [v('a.md', { toPhone: 'text', cloud: 'A' }, 50)], [copy('A', { at: -1, cloudAt: 30 }, 30)], {}, mk);
  assert.deepEqual(p.baseline.map((b) => b.at), [50]);
  assert.deepEqual([p.push.length, p.pull.length], [0, 0]);
});

test('правка с телефона пришла, пока ждали записи прошлой, — тоже в файл, а не «сверено»', () => {
  const p = planPhoneSync('Заметки', [v('a.md', { toPhone: 'text', cloud: 'A' }, 50)], [copy('A', { at: -1, cloudAt: 30 }, 40)], {}, mk);
  assert.equal(p.pull.length, 1);
  assert.equal(p.baseline.length, 0);
});

test('один id у двух файлов — хозяин тот, с чьего пути копия; второму новый id, без метаний', () => {
  const a = v('a.md', { toPhone: 'text', cloud: 'A' }, 10);
  const b = v('Копия a.md', { toPhone: 'text', cloud: 'A' }, 10);
  const p = planPhoneSync('Заметки', [b, a], [copy('A', {}, 10)], {}, mk);
  assert.deepEqual(p.assign.map((x) => x.id), ['v:Копия a.md']);
  assert.deepEqual([p.push.length, p.pull.length, p.drop.length], [0, 0, 0]);
});

test('файл из другого хранилища со своим id — не перехватывает чужую копию', () => {
  const p = planPhoneSync('Второе', [v('a.md', { toPhone: 'text', cloud: 'A' }, 99)], [copy('A', {}, 10)], {}, mk);
  assert.deepEqual(p.assign.map((x) => x.id), ['v:a.md']);
  assert.equal(p.push.length, 0);
});

test('не влезет в облако — пропустить с причиной, копию не трогать', () => {
  const big = v('книга.md', { toPhone: 'text', cloud: 'K', body: 'ب'.repeat(500_000) }, 20);
  const nested = v('n.md', { toPhone: 'text', cloud: 'N', props: { x: [[1, 2]] } }, 20);
  const p = planPhoneSync('Заметки', [big, nested], [copy('K', {}, 10)], {}, mk);
  assert.equal(p.skip.length, 2);
  assert.deepEqual([p.push.length, p.drop.length], [0, 0]);
});

// --- зеркало: отмечено всё хранилище, папки телефона = папки хранилища ---
const MIRROR = { '': 'text' };
const folder = (id, title, extra = {}) => ({ id, title, body: '', type: 'folder', date: null, createdAt: 1, updatedAt: 1, ...extra });
const child = (from, to, extra = {}) => ({ id: `r:${from}>${to}`, from, to, type: 'child', createdAt: 1, updatedAt: 1, ...extra });
const mirror = (files, cloud, rel = [], flags = MIRROR) => planPhoneSync('Заметки', files, cloud, flags, mk, rel);

test('зеркало: отметка по файлу и по папке «только на компьютере»; служебные папки не идут', () => {
  assert.equal(isMirror(MIRROR), true);
  assert.equal(isMirror({ Ислам: 'text' }), false);
  const flags = { '': 'text', 'Журнал.md': 'off', Черновики: 'off' };
  assert.equal(phoneMode(v('Журнал.md'), flags), null);
  assert.equal(phoneMode(v('Черновики/набросок.md'), flags), null);
  assert.equal(phoneMode(v('Идеи/Бот.md'), flags), 'text');
  const p = mirror([v('_файлы/заметка.md', { cloud: 'F' }), v('Идеи/Бот.md', { cloud: 'B' })], []);
  assert.deepEqual(p.push.map((x) => x.cloud), ['B']);
});

test('зеркало: названия папок сравниваются без знаков и регистра', () => {
  assert.equal(folderKey('ИИ: приёмы и инструменты'), folderKey('ИИ — приёмы и инструменты'));
  assert.equal(dirKey('Ислам/Надиктованное'), 'ислам/надиктованное');
  assert.equal(dirKey(''), '');
});

test('зеркало: новая копия — сразу в папку файла; старая копия не в той папке — переложить на телефоне', () => {
  const fresh = mirror([v('Идеи/Бот.md', { cloud: 'B' })], []);
  assert.deepEqual(fresh.place, [{ cloud: 'B', dir: 'Идеи' }]);
  // копию ещё не раскладывали (нет dir): телефон идёт за файлом, файл с места не трогается
  const old = mirror([v('Памятки/Фрукты.md', { cloud: 'A' })], [copy('A', { path: 'Памятки/Фрукты.md' })]);
  assert.deepEqual(old.place, [{ cloud: 'A', dir: 'Памятки' }]);
  assert.equal(old.move.length, 0);
  // уже лежит в папке с тем же названием (знаки не в счёт) — только запомнить
  const same = mirror(
    [v('ИИ — приёмы/Скиллы.md', { cloud: 'A' })],
    [copy('A', { path: 'ИИ — приёмы/Скиллы.md' }), folder('F', 'ИИ: приёмы')],
    [child('F', 'A')],
  );
  assert.deepEqual(same.settle, [{ cloud: 'A', dir: 'ии приёмы' }]);
  assert.equal(same.place.length, 0);
});

test('зеркало: переложили на телефоне — переезжает файл; на компьютере — копия; спор — за компьютером', () => {
  const cloud = [copy('A', { path: 'Идеи/Бот.md', dir: 'идеи' }), folder('I', 'Идеи'), folder('P', 'Проекты')];
  const calm = mirror([v('Идеи/Бот.md', { cloud: 'A' })], cloud, [child('I', 'A')]);
  assert.deepEqual([calm.place.length, calm.settle.length, calm.move.length], [0, 0, 0]);
  const phone = mirror([v('Идеи/Бот.md', { cloud: 'A' })], cloud, [child('I', 'A', { deleted: true }), child('P', 'A')]);
  assert.deepEqual(phone.move.map((m) => m.titles), [['Проекты']]);
  // с телефона вынули из всех папок — файл в корень хранилища
  const out = mirror([v('Идеи/Бот.md', { cloud: 'A' })], cloud, []);
  assert.deepEqual(out.move.map((m) => m.titles), [[]]);
  const comp = mirror([v('Проекты/Бот.md', { cloud: 'A' })], cloud, [child('I', 'A')]);
  assert.deepEqual(comp.place, [{ cloud: 'A', dir: 'Проекты' }]);
  assert.equal(comp.move.length, 0);
  // правка с телефона ещё не в файле — сначала текст, раскладка на следующем круге
  const busy = mirror([v('Идеи/Бот.md', { cloud: 'A' })], [copy('A', { path: 'Идеи/Бот.md', dir: 'идеи' }, 30), folder('P', 'Проекты')], [child('P', 'A')]);
  assert.deepEqual([busy.pull.length, busy.move.length], [1, 0]);
});

test('зеркало: дочерняя заметка — под копией родителя, а не под папкой', () => {
  const cloud = [copy('Q', { path: 'Спроси.md', dir: '' }, 10, { title: 'Спроси' }), copy('A', { path: 'Спроси/Стакан.md', dir: 'спроси' })];
  const p = mirror([v('Спроси.md', { cloud: 'Q' }), v('Спроси/Стакан.md', { cloud: 'A' })], cloud, [child('Q', 'A')]);
  assert.deepEqual([p.place.length, p.move.length, p.settle.length], [0, 0, 0]);
});

test('зеркало: удалили на телефоне — файл в корзину; файл правили позже — копия оживает; своё надгробие — не приказ', () => {
  const dead = (sync, at) => copy('A', { path: 'Идеи/Бот.md', ...sync }, at, { deleted: true });
  const gone = mirror([v('Идеи/Бот.md', { cloud: 'A' }, 10)], [dead({ dir: 'идеи' }, 50)]);
  assert.deepEqual([gone.trash.length, gone.push.length], [1, 0]);
  const later = mirror([v('Идеи/Бот.md', { cloud: 'A' }, 90)], [dead({ dir: 'идеи' }, 50)]);
  assert.deepEqual([later.trash.length, later.push.length], [0, 1]);
  // надгробие без dir оставило окно, когда файл пропал: файл вернули из корзины — копия оживает
  const own = mirror([v('Идеи/Бот.md', { cloud: 'A' }, 10)], [dead({}, 50)]);
  assert.deepEqual([own.trash.length, own.push.length], [0, 1]);
  // без зеркала удаление на телефоне файл не трогает
  const plain = planPhoneSync('Заметки', [v('Идеи/Бот.md', { cloud: 'A', toPhone: 'text' }, 10)], [dead({ dir: 'идеи' }, 50)], {}, mk);
  assert.deepEqual([plain.trash.length, plain.push.length], [0, 1]);
});

test('зеркало: папка хранилища для названий с телефона — существующая или новая', () => {
  const dirs = ['Ислам', 'Ислам/Надиктованное', 'ИИ — приёмы и инструменты', 'Проекты'];
  const notes = ['Проекты/Библиотека тафсиров.md', 'Спроси об исламе.md'];
  assert.equal(vaultDirFor(['ИИ: приёмы и инструменты'], dirs, notes), 'ИИ — приёмы и инструменты');
  assert.equal(vaultDirFor(['ислам', 'надиктованное'], dirs, notes), 'Ислам/Надиктованное');
  assert.equal(vaultDirFor(['Проекты', 'Библиотека тафсиров'], dirs, notes), 'Проекты/Библиотека тафсиров');
  assert.equal(vaultDirFor(['Спроси об исламе'], dirs, notes), 'Спроси об исламе');
  assert.equal(vaultDirFor(['Вопросы: что/как?'], dirs, notes), 'Вопросы что как');
  assert.equal(vaultDirFor([], dirs, notes), '');
});

test('зеркало: пустая папка-отражение без папки в хранилище — убрать; чужие и непустые — нет', () => {
  const vd = (path) => ({ vaultDir: { vault: 'Заметки', path } });
  const cloud = [folder('A', 'Старая', vd('Старая')), folder('B', 'Идеи', vd('Идеи')), folder('C', 'Была', vd('Была')), folder('D', 'С телефона'), copy('X', {})];
  const stale = staleFolders('Заметки', cloud, [child('C', 'X')], new Set(['Идеи']));
  assert.deepEqual(stale.map((f) => f.id), ['A']);
});

test('зеркало: новое с телефона — забрать, когда его перестали править; пустое и тяжёлое — нет', () => {
  const c = (id, at, extra = {}) => ({ id, title: 'т', body: '', date: null, createdAt: 1, updatedAt: at, ...extra });
  const now = 1_000_000;
  const r = inboxOf(
    [
      c('готова', now - INBOX_QUIET - 1),
      c('печатают', now - 5_000),
      c('пустая', 1, { title: '', body: ' ' }),
      c('копия', 1, { vaultSync: { vault: 'Заметки', path: 'a.md', at: 1, cloudAt: 1, mode: 'text' } }),
      c('тяжёлая', 1, { attachments: [{ id: 'f', name: 'книга.pdf', size: 99 * 1024 * 1024, path: 'x' }] }),
      c('файл на компьютере', 1, { attachments: [{ id: 'f', name: 'книга.pdf', size: 199 * 1024 * 1024, path: '/home/x.pdf', local: true }] }),
      folder('папка', 'Папка'),
    ],
    now,
  );
  assert.deepEqual(r.take.map((n) => n.id), ['готова', 'файл на компьютере']);
  assert.equal(r.wait, INBOX_QUIET - 5_000);
});
