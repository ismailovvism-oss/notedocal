// Тесты веб-замены окна для страницы вычитки (src/vychitka): слоты вроде baza.py поверх MemoryStore.
// npm test (node --test scripts/*.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebLink } from '../src/vychitka/webLink.ts';
import { MemoryStore } from '../src/vychitka/memoryStore.ts';
import { demoStore, DEMO_ARTICLE, DEMO_LAYER, DEMO_OTHERS, DEMO_TEXTS } from '../src/vychitka/demo.ts';
import { parseRemarks } from '../src/lib/kb/remarks.ts';
import { claudeChanges } from '../src/lib/kb/blocks.ts';

/** Слот с обратным вызовом → промис с разобранным JSON. */
const call = (link, name, ...args) => new Promise((resolve) => link[name](...args, (s) => resolve(JSON.parse(s))));

const mk = () =>
  new MemoryStore('Тест', {
    files: { 'А/один.md': 'первый', 'Б/два.md': 'второй' },
    reviews: { 'А/один.md': { lock: false, before: 'до', after: 'после' } },
  });

test('vaultInfo: у хранилища есть имя и путь (страница без пути хранилище не открывает)', async () => {
  const link = createWebLink(mk());
  const i = await call(link, 'vaultInfo');
  assert.equal(i.name, 'Тест');
  assert.ok(i.path);
});

test('vaultScan: папки выведены из путей, у файлов есть mtime', async () => {
  const link = createWebLink(mk());
  const list = await call(link, 'vaultScan');
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['А', 'Б']);
  const md = list.filter((e) => e.kind === 'md');
  assert.deepEqual(md.map((e) => e.path), ['А/один.md', 'Б/два.md']);
  assert.ok(md.every((e) => typeof e.mtime === 'number'));
});

test('vaultRead: тексты по путям, чужого пути нет в ответе', async () => {
  const link = createWebLink(mk());
  const got = await call(link, 'vaultRead', JSON.stringify(['А/один.md', 'нет.md']));
  assert.deepEqual(got, { 'А/один.md': 'первый' });
});

test('vaultWrite: пишет, версия растёт, чужая правка между чтением и записью — отказ, не затирание', async () => {
  const store = mk();
  const a = createWebLink(store);
  const b = createWebLink(store); // второй читатель (другая вкладка или соавтор)
  await call(a, 'vaultRead', JSON.stringify(['А/один.md']));
  await call(b, 'vaultRead', JSON.stringify(['А/один.md']));
  const ok = await call(a, 'vaultWrite', JSON.stringify({ path: 'А/один.md', text: 'правка а' }));
  assert.ok(typeof ok.mtime === 'number');
  assert.equal((await call(a, 'vaultRead', JSON.stringify(['А/один.md'])))['А/один.md'], 'правка а');
  // вторая запись от старой версии — отказ
  const bad = await call(b, 'vaultWrite', JSON.stringify({ path: 'А/один.md', text: 'правка б' }));
  assert.ok(bad.error);
  assert.equal((await call(a, 'vaultRead', JSON.stringify(['А/один.md'])))['А/один.md'], 'правка а');
  // а сам автор правит дальше без отказа
  assert.ok(!(await call(a, 'vaultWrite', JSON.stringify({ path: 'А/один.md', text: 'правка а2' }))).error);
});

test('vaultWrite: новый файл — когда его не было; поверх незнакомого существующего — отказ', async () => {
  const link = createWebLink(mk());
  assert.ok(!(await call(link, 'vaultWrite', JSON.stringify({ path: 'В/новый.md', text: 'х' }))).error);
  const fresh = createWebLink(mk()); // не читал А/один.md — версии не знает
  assert.ok((await call(fresh, 'vaultWrite', JSON.stringify({ path: 'А/один.md', text: 'х' }))).error);
});

test('reviewState: снимки круга; путь приходит с именем хранилища впереди, как у страницы', async () => {
  const link = createWebLink(mk());
  assert.deepEqual(await call(link, 'reviewState', 'Тест/А/один.md'), { lock: false, before: 'до', after: 'после' });
  assert.deepEqual(await call(link, 'reviewState', 'Тест/Б/два.md'), { lock: false, before: null, after: null });
});

test('reviewKeep: пишет только при совпадении was', async () => {
  const link = createWebLink(mk());
  const bad = await call(link, 'reviewKeep', JSON.stringify({ path: 'Тест/А/один.md', was: 'не то', before: 'новый' }));
  assert.ok(bad.error);
  assert.equal((await call(link, 'reviewState', 'Тест/А/один.md')).before, 'до');
  const ok = await call(link, 'reviewKeep', JSON.stringify({ path: 'Тест/А/один.md', was: 'до', before: 'новый' }));
  assert.equal(ok.ok, true);
  const st = await call(link, 'reviewState', 'Тест/А/один.md');
  assert.equal(st.before, 'новый');
  assert.equal(st.after, 'после');
  // повтор со старым was — снова отказ (начался бы новый круг)
  assert.ok((await call(link, 'reviewKeep', JSON.stringify({ path: 'Тест/А/один.md', was: 'до', before: 'ещё' }))).error);
});

test('reviewAccept: убирает снимок «до», «после» остаётся', async () => {
  const link = createWebLink(mk());
  assert.equal((await call(link, 'reviewAccept', 'Тест/А/один.md')).ok, true);
  assert.deepEqual(await call(link, 'reviewState', 'Тест/А/один.md'), { lock: false, before: null, after: 'после' });
});

test('недоступное в веб-режиме: перенос и удаление отвечают ошибкой, а не исключением', async () => {
  const link = createWebLink(mk());
  for (const [name, arg] of [['vaultMove', '{}'], ['vaultDelete', 'А/один.md'], ['vaultMkdir', 'В']]) {
    assert.ok((await call(link, name, arg)).error, name);
  }
  assert.deepEqual(await call(link, 'extPending'), []);
});

test('демо: статья посреди круга — три учтённых замечания, один вопрос, три правки абзацев', async () => {
  const link = createWebLink(demoStore());
  const text = (await call(link, 'vaultRead', JSON.stringify([DEMO_ARTICLE])))[DEMO_ARTICLE];
  const st = await call(link, 'reviewState', `Вычитка (демо)/${DEMO_ARTICLE}`);
  assert.equal(st.lock, false);
  assert.equal(st.after, text);
  assert.equal(st.before, DEMO_TEXTS.before);
  const rs = parseRemarks(text);
  assert.deepEqual(rs.map((r) => r.status), ['done', 'done', 'ask', 'done']);
  assert.deepEqual(parseRemarks(st.before).map((r) => r.status), ['open', 'open', 'open', 'open']);
  const c = claudeChanges(st.before, st.after, text);
  assert.equal(c.now.filter((b) => b.kind === 'changed').length, 3);
  assert.equal(c.removed.length, 0);
  // арабский и сноска — без изменений между «до» и «после»
  for (const s of [st.before, st.after]) {
    assert.ok(s.includes('قَالَ رَسُولُ اللَّهِ ﷺ: «لَعْنُ الْمُؤْمِنِ كَقَتْلِهِ»'));
    assert.ok(s.includes('[^1]: аль-Бухари, № 6105.'));
  }
});

test('демо: «Статьи других» — образец; только читать', async () => {
  const st = demoStore();
  assert.equal(st.others, 'Статьи других');
  const link = createWebLink(st);
  assert.ok((await call(link, 'vaultScan')).some((e) => e.kind === 'md' && e.path === DEMO_OTHERS));
  assert.match((await call(link, 'vaultWrite', JSON.stringify({ path: DEMO_OTHERS, text: 'х' }))).error, /только читать/);
  assert.equal(mk().others, undefined);
});

test('демо: «Слои» — образец слоя с таблицей приёмов; правится; новый слой — отказ; круга у слоя нет', async () => {
  const st = demoStore();
  assert.equal(st.layers, 'Слои');
  const link = createWebLink(st);
  const list = await call(link, 'vaultScan');
  assert.ok(list.some((e) => e.kind === 'dir' && e.path === 'Слои'));
  assert.ok(list.some((e) => e.kind === 'md' && e.path === DEMO_LAYER));
  const text = (await call(link, 'vaultRead', JSON.stringify([DEMO_LAYER])))[DEMO_LAYER];
  assert.match(text, /\| Приём \| Было \| Стало \|/);
  assert.ok(!(await call(link, 'vaultWrite', JSON.stringify({ path: DEMO_LAYER, text: text + 'правка\n' }))).error);
  assert.match((await call(link, 'vaultWrite', JSON.stringify({ path: 'Слои/новый.md', text: 'х' }))).error, /новых файлов не заводят/);
  assert.deepEqual(await call(link, 'reviewState', `Вычитка (демо)/${DEMO_LAYER}`), { lock: false, before: null, after: null });
  assert.ok((await call(link, 'vaultDelete', DEMO_LAYER)).error);
  // без seed.layers папка «Слои» — обычная (слоёв нет), в личной базе — тоже
  assert.equal(mk().layers, undefined);
  assert.equal(new MemoryStore('б', { mode: 'base', files: {}, layers: true }).layers, undefined);
});

// ── личная база (MemoryStore mode: 'base') ──────────────────────────────────────────────────────

const AR = 'قَالَ رَسُولُ اللَّهِ ﷺ: «إِنَّمَا الْأَعْمَالُ بِالنِّيَّاتِ»\n';
const mkBase = () =>
  new MemoryStore('Мои заметки', {
    mode: 'base',
    files: { 'Идеи/один.md': AR, 'два.md': 'второй', '.trash/один.md': 'давно удалённое' },
    dirs: ['Пустая'],
  });

test('MemoryStore по умолчанию — режим вычитки; демо — тоже', () => {
  assert.equal(mk().mode, 'review');
  assert.equal(demoStore().mode, 'review');
  assert.equal(mkBase().mode, 'base');
});

test('личная база: служебное (.trash) не видно, пустые папки видны', async () => {
  const list = await call(createWebLink(mkBase()), 'vaultScan');
  assert.deepEqual(list.map((e) => e.path), ['Идеи', 'Пустая', 'Идеи/один.md', 'два.md']);
});

test('личная база: vaultMove — {ok}; на занятое место — «уже есть»; версия едет с файлом, правка на новом месте без отказа', async () => {
  const store = mkBase();
  const link = createWebLink(store);
  await call(link, 'vaultRead', JSON.stringify(['Идеи/один.md']));
  assert.deepEqual(await call(link, 'vaultMove', JSON.stringify({ from: 'Идеи/один.md', to: 'Пустая/один.md' })), { ok: true });
  assert.match((await call(link, 'vaultMove', JSON.stringify({ from: 'два.md', to: 'Пустая/один.md' }))).error, /уже есть: Пустая\/один\.md/);
  assert.ok((await call(link, 'vaultMove', JSON.stringify({ from: 'нет.md', to: 'куда.md' }))).error);
  const w = await call(link, 'vaultWrite', JSON.stringify({ path: 'Пустая/один.md', text: AR + 'правка\n' }));
  assert.ok(!w.error, w.error);
  const got = await call(link, 'vaultRead', JSON.stringify(['Пустая/один.md', 'Идеи/один.md']));
  assert.deepEqual(got, { 'Пустая/один.md': AR + 'правка\n' });
  // папка, откуда ушло последнее, осталась (как у papka.py)
  assert.ok((await call(link, 'vaultScan')).some((e) => e.kind === 'dir' && e.path === 'Идеи'));
});

test('личная база: перенос папки со всем содержимым; в саму себя — отказ', async () => {
  const link = createWebLink(mkBase());
  assert.deepEqual(await call(link, 'vaultMove', JSON.stringify({ from: 'Идеи', to: 'Пустая/Идеи' })), { ok: true });
  assert.deepEqual((await call(link, 'vaultScan')).map((e) => e.path), ['Пустая', 'Пустая/Идеи', 'Пустая/Идеи/один.md', 'два.md']);
  assert.ok((await call(link, 'vaultMove', JSON.stringify({ from: 'Пустая', to: 'Пустая/внутри' }))).error);
});

test('личная база: vaultDelete — в корзину со свободным именем (не видно в дереве), пустая папка — совсем', async () => {
  const store = mkBase();
  const link = createWebLink(store);
  assert.deepEqual(await call(link, 'vaultDelete', 'Идеи/один.md'), { ok: true });
  assert.deepEqual(await call(link, 'vaultDelete', 'Пустая'), { ok: true });
  assert.deepEqual((await call(link, 'vaultScan')).map((e) => e.path), ['Идеи', 'два.md']);
  // в корзине: прежнее и только что удалённое — под именем «(2)»; арабский цел
  const trash = await store.read(['.trash/один.md', '.trash/один (2).md']);
  assert.equal(trash['.trash/один.md'].text, 'давно удалённое');
  assert.equal(trash['.trash/один (2).md'].text, AR);
});

test('личная база: vaultMkdir — {ok}, папка видна; поверх файла — отказ', async () => {
  const link = createWebLink(mkBase());
  assert.deepEqual(await call(link, 'vaultMkdir', 'Новая/Вложенная'), { ok: true });
  const dirs = (await call(link, 'vaultScan')).filter((e) => e.kind === 'dir').map((e) => e.path);
  assert.deepEqual(dirs, ['Идеи', 'Новая', 'Новая/Вложенная', 'Пустая']);
  assert.ok((await call(link, 'vaultMkdir', 'два.md')).error);
});

test('личная база: создать заметку, переименовать, удалить — путь страницы (vaultWrite + vaultMove + vaultDelete)', async () => {
  const link = createWebLink(mkBase());
  assert.ok(!(await call(link, 'vaultWrite', JSON.stringify({ path: 'Пустая/Без названия.md', text: '' }))).error);
  assert.deepEqual(await call(link, 'vaultMove', JSON.stringify({ from: 'Пустая/Без названия.md', to: 'Пустая/Мысль.md' })), { ok: true });
  assert.ok(!(await call(link, 'vaultWrite', JSON.stringify({ path: 'Пустая/Мысль.md', text: 'текст [[два]] #тема\n' }))).error);
  assert.deepEqual(await call(link, 'vaultRead', JSON.stringify(['Пустая/Мысль.md'])), { 'Пустая/Мысль.md': 'текст [[два]] #тема\n' });
  assert.deepEqual(await call(link, 'vaultDelete', 'Пустая/Мысль.md'), { ok: true });
  assert.ok(!(await call(link, 'vaultScan')).some((e) => e.path === 'Пустая/Мысль.md'));
  assert.deepEqual(await call(link, 'reviewState', 'Мои заметки/два.md'), { lock: false, before: null, after: null });
});
