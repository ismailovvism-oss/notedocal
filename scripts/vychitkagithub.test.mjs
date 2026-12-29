// Тесты GithubStore (src/vychitka/githubStore.ts) против настоящего стенда (scripts/vychitka-stand.mjs):
// стенд поднимается на временной папке и свободном порту. npm test (node --test scripts/*.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GithubStore, fromBase64, toBase64 } from '../src/vychitka/githubStore.ts';
import { createWebLink } from '../src/vychitka/webLink.ts';
import { StoreConflict } from '../src/vychitka/store.ts';
import { DEMO_LAYERS, seed, startStand } from './vychitka-stand.mjs';

const ART = 'Амина/Можно ли проклинать грешника.md'; // путь в хранилище страницы (без «статьи/»)
const onDisk = (dir, rel) => join(dir, 'статьи', ...rel.split('/'));
const SNAP = (dir, rel, f) => join(dir, '.вычитка', 'снимки', ...rel.replace(/\.md$/, '').split('/'), f);

const made = [];
process.on('exit', () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Стенд над свежей демо-папкой + настройки входа. */
async function env(t, { key = 'test' } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'ghstore-test-')), 'общая');
  made.push(dirname(dir));
  seed(dir);
  const s = await startStand({ dir, port: 0 });
  t.after(() => s.close());
  const settings = { api: s.url, repo: 'any/any', key, name: 'Проба' };
  const open = async () => {
    const st = await GithubStore.open(settings, { pollMs: 0 });
    t.after(() => st.dispose());
    return st;
  };
  return { dir, s, settings, open };
}
const put = (dir, rel, text) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

test('base64: кириллица, арабский и эмодзи туда-обратно, BOM и \\r\\n не теряются', () => {
  const t = '﻿Привет\r\nقَالَ رَسُولُ اللَّهِ ﷺ 😀\n';
  assert.equal(fromBase64(toBase64(t)), t);
  assert.equal(fromBase64(toBase64(t).replace(/(.{20})/g, '$1\n')), t, 'переводы строк внутри base64 (как у GitHub) терпятся');
});

test('вход: верный ключ — хранилище открыто, название — владелец/название', async (t) => {
  const { open } = await env(t);
  const st = await open();
  assert.equal(st.title, 'any/any');
  assert.equal(st.articles, 'статьи');
});

test('вход: неверный ключ — понятная ошибка без ключа', async (t) => {
  const { settings } = await env(t);
  await assert.rejects(GithubStore.open({ ...settings, key: 'secret-wrong' }), (e) => /Ключ не подошёл/.test(e.message) && !e.message.includes('secret-wrong'));
});

test('вход: ключ с кириллицей или пробелом внутри — «ключ не подошёл», а не «нет связи»', async (t) => {
  const { settings } = await env(t);
  await assert.rejects(GithubStore.open({ ...settings, key: 'ключ с пробелом' }), (e) => /Ключ не подошёл/.test(e.message) && !e.message.includes('ключ с пробелом'));
});

test('вход: есть .вычитка/хранилище.json — режим вычитки; нет — личная база всего репозитория', async (t) => {
  const { dir, settings } = await env(t);
  const review = await GithubStore.open(settings, { pollMs: 0 });
  assert.equal(review.mode, 'review');
  rmSync(join(dir, '.вычитка'), { recursive: true });
  const base = await GithubStore.open(settings, { pollMs: 0 });
  assert.equal(base.mode, 'base');
  assert.equal(base.root, '');
  assert.equal(base.title, 'any/any');
});

test('вход: «владелец/название» проверяется до сети', async (t) => {
  const { settings } = await env(t);
  await assert.rejects(GithubStore.open({ ...settings, repo: 'без-слеша' }), /владелец\/название/);
});

test('вход: нет сети — «Нет связи», а не сырая ошибка', async (t) => {
  const { s, settings } = await env(t);
  await s.close();
  await assert.rejects(GithubStore.open(settings), /Нет связи/);
});

test('список: .md из папки статей и «Слои» (слои/*.md прямо в папке); инструкции, снимки, картинки, вложенное в слоях не видны', async (t) => {
  const { dir, open } = await env(t);
  put(dir, 'AGENTS.md', '# инструкция');
  put(dir, 'слои/дотошный.md', 'слой');
  put(dir, 'слои/Вложенная/глубже.md', 'не слой');
  put(dir, 'слои/.черновик.md', 'служебное');
  put(dir, 'слои/схема.png', 'png');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'снимок');
  put(dir, 'статьи/Амина/картинка.png', 'png');
  put(dir, 'статьи/Амина/Вложенная/Глубокая.md', 'глубоко');
  const st = await open();
  assert.equal(st.layers, 'Слои');
  const list = await st.list();
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['Марьям', 'Амина', 'Амина/Вложенная', 'Слои'].sort());
  assert.deepEqual(
    list.filter((e) => e.kind === 'md').map((e) => e.path),
    [ART, 'Амина/Вложенная/Глубокая.md', 'Марьям/О намерении.md', 'Слои/дотошный.md', 'Слои/оживлятор.md', 'Слои/понятность.md'].sort(),
  );
  assert.ok(list.filter((e) => e.kind === 'md').every((e) => typeof e.version === 'string' && typeof e.mtime === 'number' && e.size > 0));
});

test('чтение: кириллица и арабский — байт в байт (в том числе BOM и \\r\\n)', async (t) => {
  const { dir, open } = await env(t);
  const crlf = '﻿## Вопрос\r\n\r\nقَالَ رَسُولُ اللَّهِ ﷺ: «لَعْنُ الْمُؤْمِنِ كَقَتْلِهِ»\r\n';
  put(dir, 'статьи/Марьям/Крлф.md', crlf);
  const st = await open();
  const got = await st.read([ART, 'Марьям/Крлф.md', 'нет/такого.md']);
  assert.equal(got[ART].text, readFileSync(onDisk(dir, ART), 'utf8'));
  assert.equal(got['Марьям/Крлф.md'].text, crlf, 'BOM и \\r\\n на месте');
  assert.ok(!('нет/такого.md' in got));
  assert.match(got[ART].version, /^[0-9a-f]{40}$/);
});

test('запись: файл на диске обновлён байт в байт; запись по устаревшей версии — StoreConflict', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  const f = (await st.read([ART]))[ART];
  const text = f.text.replace('Тяжело читается', 'Тяжело читается!') + 'Арабский: لَعْنُ\r\n';
  const w = await st.write(ART, text, f.version);
  assert.equal(readFileSync(onDisk(dir, ART), 'utf8'), text);
  assert.notEqual(w.version, f.version);
  assert.ok(w.mtime > f.mtime, 'mtime растёт со сменой sha');
  // правим дальше от новой версии — можно
  await st.write(ART, text + 'ещё\n', w.version);
  // а от старой — нет
  await assert.rejects(st.write(ART, 'затёрли бы чужое', f.version), StoreConflict);
  assert.equal(readFileSync(onDisk(dir, ART), 'utf8'), text + 'ещё\n');
});

test('запись: новый файл — base null; если он уже есть — конфликт', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  const w = await st.write('Марьям/Новая.md', 'новая', null);
  assert.equal(readFileSync(onDisk(dir, 'Марьям/Новая.md'), 'utf8'), 'новая');
  assert.ok(w.version);
  await assert.rejects(st.write(ART, 'поверх', null), StoreConflict);
});

test('запись: в коммит идёт «Имя: правка — статья» (в тексте запроса)', async (t) => {
  const { open } = await env(t);
  const st = await open();
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => (seen.push(init?.body ? JSON.parse(init.body) : null), real(u, init));
  t.after(() => (globalThis.fetch = real));
  const f = (await st.read([ART]))[ART];
  await st.write(ART, f.text + 'x', f.version);
  assert.equal(seen.find((b) => b?.message).message, 'Проба: правка — Можно ли проклинать грешника');
});

test('снимки: нет круга — null; есть — до/после/замок; getReview после первого чтения не ходит в сеть', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  assert.equal(await st.getReview(ART), null);
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'ДО\n');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/после.md', 'ПОСЛЕ\n');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/замок', String(Date.now()));
  await st.poll(); // дерево узнало о снимках
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (...a) => (calls++, real(...a));
  t.after(() => (globalThis.fetch = real));
  const r = await st.getReview(ART);
  assert.deepEqual(r, { lock: true, before: 'ДО\n', after: 'ПОСЛЕ\n' });
  const first = calls;
  assert.ok(first > 0 && first <= 3, 'первое чтение: по одному запросу на новый снимок');
  for (let i = 0; i < 10; i++) assert.deepEqual(await st.getReview(ART), r);
  assert.equal(calls, first, 'повторные вопросы — из кэша, сеть не трогают');
});

test('замок старше 30 минут не считается; без числа — тоже', async (t) => {
  const { dir, open } = await env(t);
  const base = '.вычитка/снимки/Амина/Можно ли проклинать грешника/';
  put(dir, base + 'до.md', 'ДО');
  put(dir, base + 'замок', String(Date.now() - 31 * 60 * 1000));
  const st = await open();
  assert.equal((await st.getReview(ART)).lock, false);
  put(dir, base + 'замок', String(Date.now() - 5 * 60 * 1000));
  await st.poll();
  assert.equal((await st.getReview(ART)).lock, true);
  put(dir, base + 'замок', 'мусор');
  await st.poll();
  assert.equal((await st.getReview(ART)).lock, false);
});

test('putReviewBefore: совпало was — пишет; не совпало — StoreConflict, файл не тронут', async (t) => {
  const { dir, open } = await env(t);
  const f = SNAP(dir, ART, 'до.md');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'ДО\n');
  const st = await open();
  await assert.rejects(st.putReviewBefore(ART, 'не то', 'НОВОЕ\n'), StoreConflict);
  assert.equal(readFileSync(f, 'utf8'), 'ДО\n');
  await st.putReviewBefore(ART, 'ДО\n', 'НОВОЕ ДО\n');
  assert.equal(readFileSync(f, 'utf8'), 'НОВОЕ ДО\n');
  assert.equal((await st.getReview(ART)).before, 'НОВОЕ ДО\n', 'кэш обновлён сразу');
  // совсем без снимка — тоже конфликт
  await assert.rejects(st.putReviewBefore('Марьям/О намерении.md', 'x', 'y'), StoreConflict);
});

test('putReviewBefore: снимок, изменённый со стороны после последнего опроса, — конфликт (sha)', async (t) => {
  const { dir, open } = await env(t);
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'ДО\n');
  const st = await open();
  assert.equal((await st.getReview(ART)).before, 'ДО\n');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'НАЧАЛСЯ НОВЫЙ КРУГ\n'); // страница об этом ещё не знает
  await assert.rejects(st.putReviewBefore(ART, 'ДО\n', 'принято'), StoreConflict);
  assert.equal(readFileSync(SNAP(dir, ART, 'до.md'), 'utf8'), 'НАЧАЛСЯ НОВЫЙ КРУГ\n');
});

test('dropReviewBefore: до.md удалён, после.md остался; повтор безопасен', async (t) => {
  const { dir, open } = await env(t);
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'ДО');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/после.md', 'ПОСЛЕ');
  const st = await open();
  await st.dropReviewBefore(ART);
  assert.ok(!existsSync(SNAP(dir, ART, 'до.md')));
  assert.ok(existsSync(SNAP(dir, ART, 'после.md')));
  assert.deepEqual(await st.getReview(ART), { lock: false, before: null, after: 'ПОСЛЕ' });
  await st.dropReviewBefore(ART);
});

test('опрос: изменённый, новый (в новой папке) и удалённый файлы доходят подписчику; свои записи — нет', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  await st.list();
  const events = [];
  st.subscribe((c) => events.push(c));
  await st.poll();
  assert.equal(events.length, 0, 'ничего не менялось');

  writeFileSync(onDisk(dir, ART), readFileSync(onDisk(dir, ART), 'utf8') + 'правка ИИ\n');
  put(dir, 'статьи/Новая папка/Новая.md', 'новая');
  rmSync(onDisk(dir, 'Марьям/О намерении.md'));
  await st.poll();
  assert.equal(events.length, 1);
  const c = events[0];
  assert.deepEqual(c.changed.filter((e) => e.kind === 'md').map((e) => e.path).sort(), [ART, 'Новая папка/Новая.md'].sort());
  assert.ok(c.changed.some((e) => e.kind === 'dir' && e.path === 'Новая папка'), 'новая папка — тоже в событии');
  assert.deepEqual(c.removed.sort(), ['Марьям', 'Марьям/О намерении.md'].sort());
  assert.ok(c.changed.every((e) => e.kind === 'dir' || (typeof e.mtime === 'number' && e.size > 0)));

  // свою запись опрос не принимает за чужую
  const f = (await st.read([ART]))[ART];
  assert.match(f.text, /правка ИИ/);
  await st.write(ART, f.text + 'своя\n', f.version);
  await st.poll();
  assert.equal(events.length, 1);

  // mtime изменённого файла вырос
  const w = (await st.list()).find((e) => e.path === ART);
  assert.ok(w.mtime > c.changed.find((e) => e.path === ART).mtime);
});

test('опрос: нет сети — не бросает, состояние «offline», потом «ok»', async (t) => {
  const { dir, settings } = await env(t);
  const st = await GithubStore.open({ ...settings }, { pollMs: 0 });
  t.after(() => st.dispose());
  const states = [];
  st.onStatus((s) => states.push(s));
  const s2 = await startStand({ dir, port: 0 });
  t.after(() => s2.close());
  // подменяем адрес через fetch: первый запрос — «обрыв»
  const real = globalThis.fetch;
  let down = true;
  globalThis.fetch = (u, i) => (down ? Promise.reject(new TypeError('fetch failed')) : real(u, i));
  t.after(() => (globalThis.fetch = real));
  await st.poll();
  assert.equal(st.status, 'offline');
  await assert.rejects(st.write(ART, 'текст', null), /Нет связи/);
  down = false;
  await st.poll();
  assert.equal(st.status, 'ok');
  assert.deepEqual(states, ['ok', 'offline', 'ok']);
});

test('ключ не попадает в адрес запроса, только в заголовок', async (t) => {
  const { open } = await env(t);
  const real = globalThis.fetch;
  const urls = [];
  globalThis.fetch = (u, i) => (urls.push(String(u)), real(u, i));
  t.after(() => (globalThis.fetch = real));
  const st = await open();
  await st.list();
  assert.ok(urls.length > 0 && urls.every((u) => !u.includes('test') || u.startsWith('http://127.0.0.1:') && !/[?&]key|token|access/.test(u)));
});

test('веб-замена окна: изменение со стороны приходит страницей как vaultEvent; снимки — как reviewState', async (t) => {
  const { dir, open } = await env(t);
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'ДО');
  const st = await open();
  const link = createWebLink(st);
  const ev = [];
  link.vaultEvent.connect((s) => ev.push(JSON.parse(s)));
  const call = (name, ...a) => new Promise((r) => link[name](...a, (s) => r(JSON.parse(s))));
  const list = await call('vaultScan');
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['Марьям', 'Амина', 'Слои'].sort());
  writeFileSync(onDisk(dir, ART), 'чужая правка');
  await st.poll();
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].changed.map((e) => e.path), [ART]);
  assert.deepEqual(await call('vaultRead', JSON.stringify([ART])), { [ART]: 'чужая правка' });
  // страница спрашивает путь с названием хранилища впереди
  assert.deepEqual(await call('reviewState', `${st.title}/${ART}`), { lock: false, before: 'ДО', after: null });
});

// ── вычитка: «Слои» ────────────────────────────────────────────────────────────────────────────

const LAYER = 'Слои/оживлятор.md'; // путь страницы
const LAYER_DISK = (dir) => join(dir, 'слои', 'оживлятор.md'); // в репозитории — от корня

test('слои: правка слоя пишется в слои/… (коммит «Имя: правка — слой», sha); устаревшая версия — конфликт; новый, перенос, удаление — отказ; снимков нет', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  const got = (await st.read([LAYER]))[LAYER];
  assert.equal(got.text, DEMO_LAYERS['слои/оживлятор.md']);
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u, init) => (seen.push({ url: String(u), body: init?.body ? JSON.parse(init.body) : null }), real(u, init));
  t.after(() => (globalThis.fetch = real));
  const text = got.text + '| Новый приём | было | стало |\n';
  const w = await st.write(LAYER, text, got.version);
  globalThis.fetch = real;
  const req = seen.find((x) => x.body?.message);
  assert.equal(req.body.message, 'Проба: правка — оживлятор');
  assert.equal(req.body.sha, got.version, 'запись со сверкой sha');
  assert.ok(decodeURIComponent(req.url).includes('/contents/слои/оживлятор.md'));
  assert.equal(readFileSync(LAYER_DISK(dir), 'utf8'), text);
  assert.ok(!existsSync(join(dir, 'статьи', 'Слои')), 'в папку статей не попало');
  // автор поправил слой у себя — запись от старой версии отвергнута, его текст цел
  writeFileSync(LAYER_DISK(dir), 'от автора');
  await st.poll();
  await assert.rejects(st.write(LAYER, 'моё', w.version), StoreConflict);
  assert.equal(readFileSync(LAYER_DISK(dir), 'utf8'), 'от автора');
  // новый слой, перенос, удаление — отказ
  await assert.rejects(st.write('Слои/новый.md', 'х', null), /новых файлов не заводят/);
  assert.ok(!existsSync(join(dir, 'слои', 'новый.md')));
  await assert.rejects(st.move(LAYER, 'Слои/другое.md'), /режиме вычитки/);
  await assert.rejects(st.remove(LAYER), /режиме вычитки/);
  const link = createWebLink(st);
  const call = (name, ...a) => new Promise((r) => link[name](...a, (x) => r(JSON.parse(x))));
  assert.ok((await call('vaultMove', JSON.stringify({ from: LAYER, to: 'Слои/другое.md' }))).error);
  assert.ok((await call('vaultDelete', LAYER)).error);
  assert.equal(readFileSync(LAYER_DISK(dir), 'utf8'), 'от автора');
  // у слоя круга нет, даже если в снимках что-то лежит по похожему пути
  put(dir, '.вычитка/снимки/Слои/оживлятор/до.md', 'было');
  await st.poll();
  assert.equal(await st.getReview(LAYER), null);
  assert.deepEqual(await call('reviewState', `${st.title}/${LAYER}`), { lock: false, before: null, after: null });
  await assert.rejects(st.putReviewBefore(LAYER, 'было', 'х'), StoreConflict);
  await st.dropReviewBefore(LAYER);
  assert.ok(existsSync(join(dir, '.вычитка', 'снимки', 'Слои', 'оживлятор', 'до.md')));
});

test('слои: статья или папка статей с именем «Слои» не путается со слоями — её не видно и не записать', async (t) => {
  const { dir, open } = await env(t);
  put(dir, 'статьи/Слои/оживлятор.md', 'статья в папке «Слои»');
  put(dir, 'статьи/слои.md', 'статья «слои»');
  const st = await open();
  const md = (await st.list()).filter((e) => e.kind === 'md').map((e) => e.path);
  assert.deepEqual(md, [ART, 'Марьям/О намерении.md', LAYER, 'Слои/понятность.md'].sort());
  assert.equal((await st.read([LAYER]))[LAYER].text, DEMO_LAYERS['слои/оживлятор.md'], 'по пути «Слои/…» — слой, не статья');
  await assert.rejects(st.write('слои.md', 'х', null), /недопустимый путь/);
  await assert.rejects(st.write('Слои/Глубже/x.md', 'х', null), /недопустимый путь/);
  assert.equal(readFileSync(join(dir, 'статьи', 'Слои', 'оживлятор.md'), 'utf8'), 'статья в папке «Слои»');
});

test('слои: папка статей из хранилище.json — сама «слои» — тогда слоёв нет', async (t) => {
  const { dir, settings } = await env(t);
  put(dir, '.вычитка/хранилище.json', JSON.stringify({ версия: 1, статьи: 'слои' }));
  const st = await GithubStore.open(settings, { pollMs: 0 });
  t.after(() => st.dispose());
  assert.equal(st.mode, 'review');
  assert.equal(st.layers, undefined);
  assert.deepEqual((await st.list()).map((e) => e.path), ['оживлятор.md', 'понятность.md']);
});

test('слои: чужая правка и новый слой приходят опросом под «Слои»', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  await st.list();
  const events = [];
  st.subscribe((c) => events.push(c));
  writeFileSync(LAYER_DISK(dir), 'автор поправил слой');
  put(dir, 'слои/антиии.md', '# Антиии\n');
  await st.poll();
  assert.deepEqual(events.at(-1).changed.filter((e) => e.kind === 'md').map((e) => e.path).sort(), [LAYER, 'Слои/антиии.md'].sort());
  assert.equal((await st.read([LAYER]))[LAYER].text, 'автор поправил слой');
  rmSync(join(dir, 'слои', 'антиии.md'));
  await st.poll();
  assert.deepEqual(events.at(-1).removed, ['Слои/антиии.md']);
});

// ── личная база ─────────────────────────────────────────────────────────────────────────────────

const NOTE = 'Идеи/Про намерение.md';
const AR = '## Цитата\n\nقَالَ رَسُولُ اللَّهِ ﷺ: «إِنَّمَا الْأَعْمَالُ بِالنِّيَّاتِ»\n';

/** Стенд над личной базой: свои файлы, без признака вычитки. */
async function envBase(t, files, repo = 'any/any') {
  const dir = join(mkdtempSync(join(tmpdir(), 'ghbase-test-')), 'база');
  made.push(dirname(dir));
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  const s = await startStand({ dir, port: 0 });
  t.after(() => s.close());
  const settings = { api: s.url, repo, key: 'test', name: 'Марьям' };
  const st = await GithubStore.open(settings, { pollMs: 0 });
  t.after(() => st.dispose());
  return { dir, s, settings, st };
}
const baseFiles = () => ({
  [NOTE]: AR,
  'Входящие.md': 'просто заметка\n',
  'README.md': '# мои заметки\n',
  'Пустая/.keep': '',
  '.obsidian/app.json': '{}',
  '.trash/Старое.md': 'старое',
  'Идеи/картинка.png': 'png',
});
/** Считать запросы к API по методу и пути (без ключа). */
function spy(t) {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = (u, i) => (seen.push(`${i?.method ?? 'GET'} ${String(u).replace(/^https?:\/\/[^/]+\/repos\/[^/]+\/[^/]+\//, '').replace(/\?.*$/, '')}`), real(u, i));
  t.after(() => (globalThis.fetch = real));
  return seen;
}

test('личная база: видно всё .md, кроме служебного; пустая папка с .keep — в дереве, сама метка — нет', async (t) => {
  const { st } = await envBase(t, baseFiles());
  assert.equal(st.mode, 'base');
  const list = await st.list();
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['Идеи', 'Пустая']);
  assert.deepEqual(list.filter((e) => e.kind === 'md').map((e) => e.path), ['README.md', 'Входящие.md', NOTE].sort());
  assert.equal(await st.getReview(NOTE), null, 'снимков вычитки в личной базе нет');
});

test('личная база: слоёв нет — папка «слои» там обычная, пути как есть', async (t) => {
  const { dir, st } = await envBase(t, { ...baseFiles(), 'слои/моё.md': 'просто заметка\n' });
  assert.equal(st.layers, undefined);
  const list = (await st.list()).map((e) => `${e.kind}:${e.path}`);
  assert.ok(list.includes('dir:слои') && list.includes('md:слои/моё.md') && !list.some((p) => p.includes('Слои')));
  await st.write('Слои/новая.md', 'новая', null); // в личной базе новые заметки можно, путь не переводится
  assert.equal(readFileSync(join(dir, 'Слои', 'новая.md'), 'utf8'), 'новая');
  assert.ok(!existsSync(join(dir, 'слои', 'новая.md')));
});

test('личная база в папке репозитория: «владелец/название/папка» — корень там; нет такой папки — понятная ошибка', async (t) => {
  const { st, settings } = await envBase(t, { 'заметки/Амина/Мысль.md': 'мысль', 'заметки/Марьям/Чужое.md': 'чужое', '.вычитка/хранилище.json': '{"версия":1,"статьи":"статьи"}' }, 'any/any/заметки/Амина');
  assert.equal(st.mode, 'base', 'папка указана — личная база, даже в общей папке вычитки');
  assert.equal(st.title, 'any/any/заметки/Амина');
  assert.deepEqual((await st.list()).map((e) => e.path), ['Мысль.md']);
  await assert.rejects(GithubStore.open({ ...settings, repo: 'any/any/заметки/Нет' }), /нет папки «заметки\/Нет»/);
  await assert.rejects(GithubStore.open({ ...settings, repo: 'any/any/../x' }), /записана неверно/);
  await assert.rejects(GithubStore.open({ ...settings, repo: 'any/any/.вычитка' }), /Служебную/);
});

test('личная база: перенос файла — одной записью (один коммит и один сдвиг ветки), байт в байт, версия та же', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  const f = (await st.read([NOTE]))[NOTE];
  const seen = spy(t);
  await st.move(NOTE, 'Пустая/Про намерение.md');
  assert.equal(seen.filter((x) => x === 'POST git/commits').length, 1);
  assert.equal(seen.filter((x) => x.startsWith('PATCH git/refs/')).length, 1);
  assert.ok(!existsSync(join(dir, NOTE)));
  assert.equal(readFileSync(join(dir, 'Пустая', 'Про намерение.md'), 'utf8'), AR);
  // «Идеи» осталась (как папка у papka.py): в ней картинка, метка не нужна
  assert.ok(existsSync(join(dir, 'Идеи', 'картинка.png')) && !existsSync(join(dir, 'Идеи', '.keep')));
  const list = await st.list();
  assert.ok(list.some((e) => e.path === 'Пустая/Про намерение.md' && e.version === f.version));
  // правка на новом месте — от той же версии, без конфликта
  await st.write('Пустая/Про намерение.md', AR + 'ещё\n', f.version);
  assert.equal(readFileSync(join(dir, 'Пустая', 'Про намерение.md'), 'utf8'), AR + 'ещё\n');
});

test('личная база: перенос папки целиком; папка, откуда ушло последнее, остаётся (метка .keep)', async (t) => {
  const { dir, st } = await envBase(t, { 'А/Б/один.md': '1', 'А/Б/два.md': '2', 'А/Б/В/три.md': '3' });
  await st.list();
  await st.move('А/Б', 'Г/Б');
  assert.equal(readFileSync(join(dir, 'Г', 'Б', 'В', 'три.md'), 'utf8'), '3');
  assert.ok(!existsSync(join(dir, 'А', 'Б')));
  assert.equal(readFileSync(join(dir, 'А', '.keep'), 'utf8'), '', 'А осталась пустой папкой');
  const list = await st.list();
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['А', 'Г', 'Г/Б', 'Г/Б/В']);
  await assert.rejects(st.move('Г', 'Г/внутрь'), /в саму себя/);
});

test('личная база: перенос на занятое место — «уже есть», исчезнувшего — StoreConflict; ничего не тронуто', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  await st.list();
  await assert.rejects(st.move(NOTE, 'Входящие.md'), /уже есть: Входящие\.md/);
  rmSync(join(dir, 'Входящие.md')); // убрали в другом месте, страница ещё не знает
  await assert.rejects(st.move('Входящие.md', 'Идеи/Входящие.md'), StoreConflict);
  assert.equal(readFileSync(join(dir, NOTE), 'utf8'), AR);
});

test('личная база: ветку сдвинули между чтением и записью — запись повторяется со свежего дерева, чужая правка цела', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  await st.list();
  const real = globalThis.fetch;
  const patches = [];
  globalThis.fetch = async (u, i) => {
    // перед первым сдвигом ветки — «чужая» правка мимо страницы
    if (i?.method === 'PATCH' && !patches.length) writeFileSync(join(dir, 'README.md'), '# правка в другом месте\n');
    const r = await real(u, i);
    if (i?.method === 'PATCH') patches.push(r.status);
    return r;
  };
  t.after(() => (globalThis.fetch = real));
  await st.move(NOTE, 'Идеи/Переименовано.md');
  assert.deepEqual(patches, [422, 200], 'первый сдвиг отвергнут, второй — со свежего дерева');
  assert.equal(readFileSync(join(dir, 'Идеи', 'Переименовано.md'), 'utf8'), AR);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# правка в другом месте\n');
});

test('личная база: удаление — в корзину .trash (свободное имя), пустая папка — совсем; служебное не видно', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  put(dir, 'Старое.md', 'ещё одно старое');
  await st.list();
  await st.remove('Старое.md');
  assert.equal(readFileSync(join(dir, '.trash', 'Старое (2).md'), 'utf8'), 'ещё одно старое', 'занятое имя в корзине — «(2)», как у papka.py');
  await st.remove('Идеи');
  assert.equal(readFileSync(join(dir, '.trash', 'Идеи', 'Про намерение.md'), 'utf8'), AR);
  assert.ok(existsSync(join(dir, '.trash', 'Идеи', 'картинка.png')), 'папка — со всем, что в ней');
  await st.remove('Пустая');
  assert.ok(!existsSync(join(dir, 'Пустая')) && !existsSync(join(dir, '.trash', 'Пустая')), 'пустую папку не в корзину, а совсем');
  await st.remove('нет/такого.md'); // нечего убирать — молча
  const list = await st.list();
  assert.deepEqual(list.map((e) => e.path), ['README.md', 'Входящие.md']);
});

test('личная база: папка — меткой .keep, видна сразу и после входа заново; уже есть — ничего', async (t) => {
  const { dir, st, settings } = await envBase(t, baseFiles());
  await st.list();
  await st.mkdir('Новая/Вложенная');
  assert.equal(readFileSync(join(dir, 'Новая', 'Вложенная', '.keep'), 'utf8'), '');
  assert.ok((await st.list()).some((e) => e.kind === 'dir' && e.path === 'Новая/Вложенная'));
  const seen = spy(t);
  await st.mkdir('Идеи'); // уже есть — без записи
  assert.equal(seen.filter((x) => !x.startsWith('GET')).length, 0);
  await assert.rejects(st.mkdir('Входящие.md'), /уже есть файл/);
  const again = await GithubStore.open(settings, { pollMs: 0 });
  t.after(() => again.dispose());
  assert.ok((await again.list()).some((e) => e.kind === 'dir' && e.path === 'Новая/Вложенная'));
});

test('личная база: опрос приносит чужие новые, изменённые, удалённые файлы и пустые папки; свои — нет', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  await st.list();
  const events = [];
  st.subscribe((c) => events.push(c));
  put(dir, 'Со стороны/Новая.md', 'пришла');
  put(dir, 'Папка со стороны/.keep', '');
  put(dir, '.obsidian/workspace.json', '{}'); // служебное — не событие
  rmSync(join(dir, 'Входящие.md'));
  await st.poll();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].changed.map((e) => e.path).sort(), ['Папка со стороны', 'Со стороны', 'Со стороны/Новая.md'].sort());
  assert.deepEqual(events[0].removed, ['Входящие.md']);
  await st.move(NOTE, 'Со стороны/Моё.md');
  await st.remove('README.md');
  await st.mkdir('Своя');
  await st.poll();
  assert.equal(events.length, 1, 'свои перенос, удаление и папка опросом не приходят');
});

test('вычитка: перенос, удаление и папки — отказ; файлы не тронуты', async (t) => {
  const { dir, open } = await env(t);
  const st = await open();
  await assert.rejects(st.move(ART, 'Амина/Другое.md'), /режиме вычитки/);
  await assert.rejects(st.remove(ART), /режиме вычитки/);
  await assert.rejects(st.mkdir('Новая'), /режиме вычитки/);
  assert.ok(existsSync(onDisk(dir, ART)));
});

test('веб-замена окна в личной базе: vaultMove/vaultDelete/vaultMkdir отвечают как papka.py, правка после переноса — без отказа', async (t) => {
  const { dir, st } = await envBase(t, baseFiles());
  const link = createWebLink(st);
  const call = (name, ...a) => new Promise((r) => link[name](...a, (s) => r(JSON.parse(s))));
  await call('vaultScan');
  await call('vaultRead', JSON.stringify([NOTE]));
  assert.deepEqual(await call('vaultMove', JSON.stringify({ from: NOTE, to: 'Идеи/Новое имя.md' })), { ok: true });
  assert.ok(typeof (await call('vaultWrite', JSON.stringify({ path: 'Идеи/Новое имя.md', text: AR + 'правка\n' }))).mtime === 'number');
  assert.equal(readFileSync(join(dir, 'Идеи', 'Новое имя.md'), 'utf8'), AR + 'правка\n');
  assert.match((await call('vaultMove', JSON.stringify({ from: 'Идеи/Новое имя.md', to: 'Входящие.md' }))).error, /уже есть/);
  assert.deepEqual(await call('vaultMkdir', 'Папка'), { ok: true });
  assert.deepEqual(await call('vaultDelete', 'Идеи/Новое имя.md'), { ok: true });
  assert.ok(existsSync(join(dir, '.trash', 'Новое имя.md')));
  assert.deepEqual(await call('reviewState', `${st.title}/Входящие.md`), { lock: false, before: null, after: null });
});
