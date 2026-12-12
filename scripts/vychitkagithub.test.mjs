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
import { seed, startStand } from './vychitka-stand.mjs';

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

test('вход: не общая папка (нет .вычитка/хранилище.json) — так и сказано', async (t) => {
  const { dir, settings } = await env(t);
  rmSync(join(dir, '.вычитка'), { recursive: true });
  await assert.rejects(GithubStore.open(settings), /не общая папка вычитки/);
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

test('список: только .md из папки статей; инструкции, слои, снимки и картинки не видны', async (t) => {
  const { dir, open } = await env(t);
  put(dir, 'AGENTS.md', '# инструкция');
  put(dir, 'слои/дотошный.md', 'слой');
  put(dir, '.вычитка/снимки/Амина/Можно ли проклинать грешника/до.md', 'снимок');
  put(dir, 'статьи/Амина/картинка.png', 'png');
  put(dir, 'статьи/Амина/Вложенная/Глубокая.md', 'глубоко');
  const st = await open();
  const list = await st.list();
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['Марьям', 'Амина', 'Амина/Вложенная'].sort());
  assert.deepEqual(list.filter((e) => e.kind === 'md').map((e) => e.path), [ART, 'Амина/Вложенная/Глубокая.md', 'Марьям/О намерении.md'].sort());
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
  assert.deepEqual(list.filter((e) => e.kind === 'dir').map((e) => e.path), ['Марьям', 'Амина'].sort());
  writeFileSync(onDisk(dir, ART), 'чужая правка');
  await st.poll();
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].changed.map((e) => e.path), [ART]);
  assert.deepEqual(await call('vaultRead', JSON.stringify([ART])), { [ART]: 'чужая правка' });
  // страница спрашивает путь с названием хранилища впереди
  assert.deepEqual(await call('reviewState', `${st.title}/${ART}`), { lock: false, before: 'ДО', after: null });
});
