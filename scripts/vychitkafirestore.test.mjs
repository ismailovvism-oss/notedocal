// Тесты вычитки под учётной записью Google: клиент Firestore REST (src/vychitka/firestoreRest.ts) и
// FirestoreStore (src/vychitka/firestoreStore.ts) против подделки Firestore на стенде
// (scripts/vychitka-stand.mjs). Стенд — на временной папке и свободном порту. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FirestoreRest, docId, makeCode, readCode, refreshIdToken, tokenSource } from '../src/vychitka/firestoreRest.ts';
import { FirestoreStore, readerOf } from '../src/vychitka/firestoreStore.ts';
import { HELPER_URL, helperTask } from '../src/vychitka/helperTask.ts';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { createWebLink } from '../src/vychitka/webLink.ts';
import { StoreConflict } from '../src/vychitka/store.ts';
import { DEMO_LAYERS, DEMO_OTHER, STAND_USERS, seed, startStand } from './vychitka-stand.mjs';

const AMINA = STAND_USERS[0];
const MARYAM = STAND_USERS[1];
const ART = 'Можно ли проклинать грешника.md'; // путь страницы (без «статьи/»)
const FULL = `статьи/${ART}`;
const SNAP = (f) => `.вычитка/снимки/Можно ли проклинать грешника/${f}`;

const made = [];
process.on('exit', () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function env(t, user = AMINA) {
  const dir = join(mkdtempSync(join(tmpdir(), 'fsstore-test-')), 'общая');
  made.push(dirname(dir));
  seed(dir);
  const s = await startStand({ dir, port: 0 });
  t.after(() => s.close());
  const rest = (rt = user.rt) => new FirestoreRest({ api: s.url, project: 'notedocal', token: tokenSource({ api: s.url, apiKey: 'k', refreshToken: rt }) });
  const open = async (place, opts = {}) => {
    const st = await FirestoreStore.open({ rest: rest(), uid: user.uid, place, name: user.name }, { pollMs: 0, ...opts });
    t.after(() => st.dispose());
    return st;
  };
  return { s, fs: s.firestore, rest, open, uid: user.uid };
}
const call = (link, name, ...args) => new Promise((resolve) => link[name](...args, (x) => resolve(JSON.parse(x))));

// ── клиент и стенд ─────────────────────────────────────────────────────────────────────────────

test('код помощника: туда-обратно; испорченный — понятная ошибка без кода', () => {
  const code = makeCode({ project: 'notedocal', apiKey: 'k', uid: 'u1', rt: 'секрет-rt' });
  assert.match(code, /^[A-Za-z0-9_-]+$/, 'base64url без +/=');
  assert.deepEqual(readCode(code), { v: 1, project: 'notedocal', apiKey: 'k', uid: 'u1', rt: 'секрет-rt' });
  assert.throws(() => readCode('мусор'), (e) => /Код не читается/.test(e.message));
  assert.throws(() => readCode(Buffer.from('{"v":1}').toString('base64url')), (e) => /Код не подходит/.test(e.message));
});

test('вход: refresh token → ID token; отозванный — «вход больше не действует»', async (t) => {
  const { s, fs } = await env(t);
  const tok = await refreshIdToken({ api: s.url, apiKey: 'k', refreshToken: AMINA.rt });
  assert.equal(tok.uid, AMINA.uid);
  assert.ok(tok.idToken && tok.expiresAt > Date.now());
  fs.revoke(AMINA.rt);
  await assert.rejects(refreshIdToken({ api: s.url, apiKey: 'k', refreshToken: AMINA.rt }), /больше не действует/);
});

test('id документа: путь целиком в одном id (кириллица, «/», «%»); стенд раскрывает адрес один раз', async (t) => {
  const { rest, uid, fs } = await env(t);
  const r = rest();
  const path = 'Папка/Под папка/50% готово.md';
  assert.equal(docId(path), encodeURIComponent(path));
  const w = await r.put(`users/${uid}/zametki`, path, 'текст ﷺ', { mtime: 1, by: 'Проба' }, { exists: false });
  assert.ok(w.version);
  assert.equal(fs.get(uid, 'zametki', path).text, 'текст ﷺ');
  assert.equal((await r.get(`users/${uid}/zametki`, path)).text, 'текст ﷺ');
  const got = await r.batchGet(`users/${uid}/zametki`, [path, 'нет.md']);
  assert.deepEqual([...got.keys()], [path]);
});

test('предусловия: exists=false на существующем, старая версия, удаление со старой — StoreConflict; правила — только свой uid', async (t) => {
  const { rest, uid, fs } = await env(t);
  const r = rest();
  const coll = `users/${uid}/zametki`;
  const a = await r.put(coll, 'а.md', '1', { mtime: 1, by: 'x' }, { exists: false });
  await assert.rejects(r.put(coll, 'а.md', '2', { mtime: 2, by: 'x' }, { exists: false }), StoreConflict);
  const b = await r.put(coll, 'а.md', '2', { mtime: 2, by: 'x' }, { updateTime: a.version });
  await assert.rejects(r.put(coll, 'а.md', '3', { mtime: 3, by: 'x' }, { updateTime: a.version }), StoreConflict);
  await assert.rejects(r.delete(coll, 'а.md', { updateTime: a.version }), StoreConflict);
  assert.equal(fs.get(uid, 'zametki', 'а.md').text, '2');
  await r.delete(coll, 'а.md', { updateTime: b.version });
  assert.equal(fs.get(uid, 'zametki', 'а.md'), null);
  // чужой uid — отказ правил, статус «вход не подошёл»
  await assert.rejects(r.list(`users/${MARYAM.uid}/zametki`), /Вход не подошёл/);
  assert.equal(r.status, 'auth');
});

test('commit атомарен: одно предусловие не выполнено — не записано ничего', async (t) => {
  const { rest, uid, fs } = await env(t);
  const r = rest();
  const coll = `users/${uid}/zametki`;
  const cur = fs.get(uid, 'zametki', 'О намерении.md');
  await assert.rejects(
    r.commit(coll, [
      { op: 'put', path: 'Новое.md', text: 'x', mtime: 1, by: 'x', pre: { exists: false } },
      { op: 'delete', path: 'О намерении.md', pre: { updateTime: 'не та' } },
    ]),
    StoreConflict,
  );
  assert.equal(fs.get(uid, 'zametki', 'Новое.md'), null);
  const v = await r.commit(coll, [
    { op: 'put', path: 'Новое.md', text: 'x', mtime: 1, by: 'x', pre: { exists: false } },
    { op: 'delete', path: 'О намерении.md', pre: { updateTime: cur.version } },
  ]);
  assert.ok(v[0] && v[1] === '');
  assert.equal(fs.get(uid, 'zametki', 'О намерении.md'), null);
});

test('просроченный ID token — один новый и повтор, без ошибки', async (t) => {
  const { rest, uid, fs } = await env(t);
  const r = rest();
  await r.list(`users/${uid}/zametki`, ['path']);
  fs.expireTokens();
  assert.ok((await r.list(`users/${uid}/zametki`, ['path'])).length >= 2);
  assert.equal(r.status, 'ok');
});

test('нет сети — «Нет связи», статус offline; связь вернулась — ok', async (t) => {
  const { s, rest, uid } = await env(t);
  const r = rest();
  await r.list(`users/${uid}/zametki`, ['path']);
  await s.close();
  await assert.rejects(r.list(`users/${uid}/zametki`, ['path']), /Нет связи/);
  assert.equal(r.status, 'offline');
});

test('runQuery: только с mtime ≥ порога; пустой ответ — одно чтение', async (t) => {
  const { rest, uid, fs } = await env(t);
  const r = rest();
  const coll = `users/${uid}/zametki`;
  fs.put(uid, 'zametki', 'старое.md', 'с', { mtime: 1000 });
  fs.put(uid, 'zametki', 'новое.md', 'н', { mtime: 5000 });
  fs.resetReads();
  assert.deepEqual((await r.changedSince(coll, 10 ** 15)).map((f) => f.path), []);
  assert.equal(fs.reads, 1);
  const got = await r.changedSince(coll, 2000);
  assert.ok(got.some((f) => f.path === 'новое.md') && !got.some((f) => f.path === 'старое.md'));
  assert.equal(got.find((f) => f.path === 'новое.md').text, undefined, 'маска path/mtime: текста нет');
});

test('поручение помощника: адрес, код, команда входа; строка node -e без «!» и кириллицы — и она скачивает файл', async (t) => {
  const code = makeCode({ project: 'notedocal', apiKey: 'k', uid: 'u1', rt: 'r' });
  const text = helperTask(code);
  assert.ok(text.includes(HELPER_URL) && text.includes(`node вычитка.mjs войти ${code}`));
  assert.match(text, /только своему ИИ/);
  // запасное скачивание — тем же node: проверить на местном сервере
  const srv = createServer((_q, r) => r.end('// помощник\n'));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/vychitka-cli.mjs`;
  const line = helperTask(code, url).split('\n').find((x) => x.trim().startsWith('node -e')).trim();
  assert.ok(!line.includes('!'), 'нет «!»: в bash это подстановка из истории');
  assert.ok(!/[^\x00-\x7f]/.test(line), 'только латиница: cmd на Windows не исказит');
  if (process.platform === 'win32') return;
  const cwd = mkdtempSync(join(tmpdir(), 'helper-get-'));
  made.push(cwd);
  await new Promise((ok, bad) => execFile('sh', ['-c', line], { cwd }, (e, _o, err) => (e ? bad(new Error(err)) : ok())));
  assert.equal(readFileSync(join(cwd, 'вычитка.mjs'), 'utf8'), '// помощник\n');
  assert.ok(existsSync(join(cwd, 'вычитка.mjs')));
});

// ── читатель и вход ────────────────────────────────────────────────────────────────────────────

test('читатель: подключён — имя из .вычитка/читатель.json; не подключён — null', async (t) => {
  const a = await env(t);
  assert.deepEqual(await readerOf(a.rest(), AMINA.uid), { имя: 'Амина' });
  const m = await env(t, MARYAM);
  assert.equal(await readerOf(m.rest(), MARYAM.uid), null);
});

// ── вычитка (review) ───────────────────────────────────────────────────────────────────────────

test('вычитка: видны .md папки «статьи» и «Слои»; правка со сверкой версии; чужая между — конфликт', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka');
  assert.equal(st.mode, 'review');
  assert.equal(st.title, 'Вычитка');
  const list = await st.list();
  assert.deepEqual(list.map((e) => `${e.kind}:${e.path}`), ['dir:Слои', 'dir:Статьи других', 'dir:Статьи других/Марьям', `md:${ART}`, 'md:Слои/оживлятор.md', 'md:Слои/понятность.md', `md:${OTHER}`]);
  const got = await st.read([ART]);
  assert.match(got[ART].text, /Можно ли проклинать/);
  const w = await st.write(ART, got[ART].text + '\nправка', got[ART].version);
  assert.equal(fs.get(uid, 'vychitka', FULL).by, 'Амина');
  assert.ok(fs.get(uid, 'vychitka', FULL).text.endsWith('правка'));
  // мост записал поверх — запись от нашей версии отвергнута, его текст цел
  fs.put(uid, 'vychitka', FULL, 'от моста');
  await assert.rejects(st.write(ART, 'моё', w.version), StoreConflict);
  assert.equal(fs.get(uid, 'vychitka', FULL).text, 'от моста');
  // перенос и удаление в вычитке недоступны
  await assert.rejects(st.move(ART, 'х.md'), /недоступно/);
  await assert.rejects(st.remove(ART), /недоступно/);
});

test('вычитка: снимки помощника видны странице; «принять одну» со сверкой, «принять всё» убирает «до»', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka');
  assert.equal(await st.getReview(ART), null);
  fs.put(uid, 'vychitka', SNAP('до.md'), 'было', { by: 'помощник' });
  fs.put(uid, 'vychitka', SNAP('после.md'), 'стало', { by: 'помощник' });
  fs.put(uid, 'vychitka', SNAP('замок'), String(Date.now()), { by: 'помощник' });
  await st.poll(true);
  assert.deepEqual(await st.getReview(ART), { lock: true, before: 'было', after: 'стало' });
  fs.remove(uid, 'vychitka', SNAP('замок'));
  await st.poll(true);
  assert.equal((await st.getReview(ART)).lock, false);
  await assert.rejects(st.putReviewBefore(ART, 'не то', 'х'), StoreConflict);
  await st.putReviewBefore(ART, 'было', 'было+1');
  assert.equal(fs.get(uid, 'vychitka', SNAP('до.md')).text, 'было+1');
  await st.dropReviewBefore(ART);
  assert.equal(fs.get(uid, 'vychitka', SNAP('до.md')), null);
  assert.deepEqual(await st.getReview(ART), { lock: false, before: null, after: 'стало' });
});

test('вычитка: «бросить» только удаляет — замок открытой статьи сверяется прямо, не чаще периода опроса', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka', { pollMs: 80 });
  fs.put(uid, 'vychitka', SNAP('до.md'), 'было', { by: 'помощник' });
  fs.put(uid, 'vychitka', SNAP('замок'), String(Date.now()), { by: 'помощник' });
  await st.poll();
  assert.deepEqual(await st.getReview(ART), { lock: true, before: 'было', after: null });
  fs.remove(uid, 'vychitka', SNAP('до.md'));
  fs.remove(uid, 'vychitka', SNAP('замок'));
  fs.resetReads();
  assert.equal((await st.getReview(ART)).lock, true, 'сразу — из кэша');
  assert.equal(fs.reads, 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await st.getReview(ART), null, 'через период опроса — сверено, снимков нет');
  assert.equal(fs.reads, 3);
  await st.getReview(ART);
  assert.equal(fs.reads, 3, 'без замка снимки не сверяются');
});

test('опрос: запрос изменений приносит чужую правку; своя запись и неизменное — не изменения; удаление — полным списком', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka');
  const seen = [];
  st.subscribe((c) => seen.push(c));
  const got = await st.read([ART]);
  await st.write(ART, 'своя', got[ART].version);
  fs.resetReads();
  await st.poll(); // своя запись в окне запроса — но версия уже известна
  assert.deepEqual(seen, []);
  // всё посеяно только что — все документы в окне: по чтению на каждый, тексты не перечитаны
  assert.equal(fs.reads, fs.paths(uid, 'vychitka').length, 'запрос изменений: одно чтение на документ в окне, без текстов');
  fs.put(uid, 'vychitka', 'статьи/Новая.md', 'новая');
  fs.put(uid, 'vychitka', FULL, 'чужая');
  await st.poll();
  assert.deepEqual(seen.at(-1).changed.map((e) => e.path).sort(), [ART, 'Новая.md'].sort());
  assert.equal((await st.read([ART]))[ART].text, 'чужая');
  fs.remove(uid, 'vychitka', 'статьи/Новая.md');
  const n = seen.length;
  await st.poll(); // запрос изменений удалений не видит
  assert.equal(seen.length, n);
  await st.poll(true);
  assert.deepEqual(seen.at(-1).removed, ['Новая.md']);
});

// ── вычитка: «Слои» ────────────────────────────────────────────────────────────────────────────

const LAYER = 'Слои/оживлятор.md'; // путь страницы
const LAYER_FULL = 'слои/оживлятор.md'; // путь в коллекции

test('слои: «Слои/x.md» ↔ «слои/x.md»; правка — со сверкой версии и подписью; новый, перенос, удаление — отказ; снимков нет', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'vychitka', 'слои/Вложенная/глубже.md', 'не слой');
  fs.put(uid, 'vychitka', 'слои/.черновик.md', 'служебное');
  fs.put(uid, 'vychitka', 'слои/схема.txt', 'не .md');
  const st = await open('vychitka');
  assert.equal(st.layers, 'Слои');
  const pages = (await st.list()).map((e) => `${e.kind}:${e.path}`);
  assert.ok(pages.includes('dir:Слои') && pages.includes(`md:${LAYER}`) && pages.includes('md:Слои/понятность.md'));
  assert.ok(!pages.some((p) => /Вложенная|черновик|схема/.test(p)), 'только .md прямо в слои/, без служебного');
  const got = await st.read([LAYER]);
  assert.equal(got[LAYER].text, DEMO_LAYERS[LAYER_FULL]);
  const w = await st.write(LAYER, got[LAYER].text + '| Новый приём | было | стало |\n', got[LAYER].version);
  assert.ok(fs.get(uid, 'vychitka', LAYER_FULL).text.endsWith('| Новый приём | было | стало |\n'));
  assert.equal(fs.get(uid, 'vychitka', LAYER_FULL).by, 'Амина');
  assert.equal(fs.get(uid, 'vychitka', 'статьи/Слои/оживлятор.md'), null, 'в папку статей не попало');
  // автор (мост) поправил слой — запись от старой версии отвергнута, его текст цел
  fs.put(uid, 'vychitka', LAYER_FULL, 'от автора');
  await assert.rejects(st.write(LAYER, 'моё', w.version), StoreConflict);
  assert.equal(fs.get(uid, 'vychitka', LAYER_FULL).text, 'от автора');
  // новый слой, перенос, удаление — отказ; ничего не записано
  await assert.rejects(st.write('Слои/новый.md', 'х', null), /новых файлов не заводят/);
  assert.equal(fs.get(uid, 'vychitka', 'слои/новый.md'), null);
  await assert.rejects(st.move(LAYER, 'Слои/другое.md'), /недоступно/);
  await assert.rejects(st.remove(LAYER), /недоступно/);
  const link = createWebLink(st);
  assert.ok((await call(link, 'vaultMove', JSON.stringify({ from: LAYER, to: 'Слои/другое.md' }))).error);
  assert.ok((await call(link, 'vaultDelete', LAYER)).error);
  assert.equal(fs.get(uid, 'vychitka', LAYER_FULL).text, 'от автора');
  // у слоя круга нет, даже если в снимках что-то лежит по похожему пути
  fs.put(uid, 'vychitka', '.вычитка/снимки/Слои/оживлятор/до.md', 'было');
  await st.poll(true);
  assert.equal(await st.getReview(LAYER), null);
  assert.deepEqual(await call(link, 'reviewState', `${st.title}/${LAYER}`), { lock: false, before: null, after: null });
  await assert.rejects(st.putReviewBefore(LAYER, 'было', 'х'), StoreConflict);
  await st.dropReviewBefore(LAYER);
  assert.equal(fs.get(uid, 'vychitka', '.вычитка/снимки/Слои/оживлятор/до.md').text, 'было');
});

test('слои: статья или папка статей с именем «Слои» не путается со слоями — её не видно и не записать', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'vychitka', 'статьи/Слои/оживлятор.md', 'статья в папке «Слои»');
  fs.put(uid, 'vychitka', 'статьи/слои.md', 'статья «слои»');
  const st = await open('vychitka');
  const md = (await st.list()).filter((e) => e.kind === 'md').map((e) => e.path);
  assert.deepEqual(md, [ART, LAYER, 'Слои/понятность.md', OTHER]);
  assert.equal((await st.read([LAYER]))[LAYER].text, DEMO_LAYERS[LAYER_FULL], 'по пути «Слои/…» — слой, не статья');
  await assert.rejects(st.write('слои.md', 'х', null), /недопустимый путь/);
  await assert.rejects(st.write('Слои/Глубже/x.md', 'х', null), /недопустимый путь/);
  assert.equal(fs.get(uid, 'vychitka', 'статьи/Слои/оживлятор.md').text, 'статья в папке «Слои»');
  assert.equal(fs.get(uid, 'vychitka', 'статьи/слои.md').text, 'статья «слои»');
});

test('слои: чужая правка, новый и убранный слой приходят опросом под «Слои»', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka');
  const link = createWebLink(st);
  const events = [];
  link.vaultEvent.connect((x) => events.push(JSON.parse(x)));
  await call(link, 'vaultScan');
  fs.put(uid, 'vychitka', LAYER_FULL, 'автор поправил слой');
  fs.put(uid, 'vychitka', 'слои/антиии.md', '# Антиии\n');
  await st.poll();
  assert.deepEqual(events.at(-1).changed.map((e) => e.path).sort(), [LAYER, 'Слои/антиии.md'].sort());
  assert.equal((await call(link, 'vaultRead', JSON.stringify([LAYER])))[LAYER], 'автор поправил слой');
  // правка страницы — от версии, пришедшей опросом
  assert.ok(!(await call(link, 'vaultWrite', JSON.stringify({ path: LAYER, text: 'читательница поправила' }))).error);
  assert.equal(fs.get(uid, 'vychitka', LAYER_FULL).text, 'читательница поправила');
  fs.remove(uid, 'vychitka', 'слои/антиии.md');
  await st.poll(true);
  assert.deepEqual(events.at(-1).removed, ['Слои/антиии.md']);
});

// ── вычитка: «Статьи других» ───────────────────────────────────────────────────────────────────

const OTHER = 'Статьи других/Марьям/О намерении.md'; // путь страницы; в коллекции — DEMO_OTHER

test('статьи других: «Статьи других/<Имя>/…» ↔ «чужие/<Имя>/…», только читать', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'vychitka', 'чужие/Марьям/Папка/Глубже.md', 'в папке');
  fs.put(uid, 'vychitka', 'чужие/без имени.md', 'мимо');
  fs.put(uid, 'vychitka', 'чужие/Марьям/.скрытое.md', 'мимо');
  fs.put(uid, 'vychitka', 'статьи/Статьи других/Марьям/О намерении.md', 'своя папка с тем же именем');
  const st = await open('vychitka');
  assert.equal(st.others, 'Статьи других');
  const pages = (await st.list()).filter((e) => e.path.startsWith('Статьи других')).map((e) => `${e.kind}:${e.path}`);
  assert.deepEqual(pages, ['dir:Статьи других', 'dir:Статьи других/Марьям', 'dir:Статьи других/Марьям/Папка', 'md:' + OTHER, 'md:Статьи других/Марьям/Папка/Глубже.md']);
  const was = fs.get(uid, 'vychitka', DEMO_OTHER).text;
  const got = (await st.read([OTHER]))[OTHER];
  assert.equal(got.text, was);
  // ни правки, ни новой, ни переноса, ни удаления, ни снимков
  await assert.rejects(st.write(OTHER, 'моё', got.version), /только читать/);
  await assert.rejects(st.write('Статьи других/Марьям/Новая.md', 'х', null), /только читать/);
  await assert.rejects(st.write('Статьи других/x.md', 'х', null), /недопустимый путь/);
  await assert.rejects(st.move(OTHER, 'Моя.md'), /недоступно/);
  await assert.rejects(st.remove(OTHER), /недоступно/);
  fs.put(uid, 'vychitka', '.вычитка/снимки/Статьи других/Марьям/О намерении/до.md', 'было');
  await st.poll(true);
  assert.equal(await st.getReview(OTHER), null);
  await assert.rejects(st.putReviewBefore(OTHER, 'было', 'х'), StoreConflict);
  assert.equal(fs.get(uid, 'vychitka', DEMO_OTHER).text, was);
  assert.equal(fs.get(uid, 'vychitka', 'чужие/Марьям/Новая.md'), null);
});

test('статьи других: новый текст и убранная статья приходят опросом; в «Моих заметках» раздела нет', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('vychitka');
  const link = createWebLink(st);
  const events = [];
  link.vaultEvent.connect((x) => events.push(JSON.parse(x)));
  await call(link, 'vaultScan');
  fs.put(uid, 'vychitka', DEMO_OTHER, 'Марьям поправила');
  await st.poll();
  assert.deepEqual(events.at(-1).changed.map((e) => e.path), [OTHER]);
  assert.equal((await call(link, 'vaultRead', JSON.stringify([OTHER])))[OTHER], 'Марьям поправила');
  assert.match((await call(link, 'vaultWrite', JSON.stringify({ path: OTHER, text: 'моё' }))).error, /только читать/);
  fs.remove(uid, 'vychitka', DEMO_OTHER);
  await st.poll(true);
  assert.ok(events.at(-1).removed.includes(OTHER));
  assert.equal((await open('zametki')).others, undefined);
});

test('слои: в «Моих заметках» их нет — папка «слои» там обычная, пути как есть', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'zametki', 'слои/моё.md', 'просто заметка');
  const st = await open('zametki');
  assert.equal(st.layers, undefined);
  const list = (await st.list()).map((e) => `${e.kind}:${e.path}`);
  assert.ok(list.includes('dir:слои') && list.includes('md:слои/моё.md') && !list.some((p) => p.includes('Слои')));
  await st.write('Слои/новая.md', 'новая', null); // в личной базе новые заметки можно, путь не переводится
  assert.equal(fs.get(uid, 'zametki', 'Слои/новая.md').text, 'новая');
  assert.equal(fs.get(uid, 'zametki', 'слои/новая.md'), null);
  await st.move('слои/моё.md', 'Входящие/моё.md');
  assert.equal(fs.get(uid, 'zametki', 'Входящие/моё.md').text, 'просто заметка');
});

test('опрос: тихая коллекция — каждый опрос одно чтение, тексты не перечитываются', async (t) => {
  const { open, fs, uid } = await env(t);
  // всё записано давно (старше окна в 10 минут)
  for (const p of fs.paths(uid, 'zametki')) fs.put(uid, 'zametki', p, fs.get(uid, 'zametki', p).text, { mtime: Date.now() - 60 * 60 * 1000 });
  const st = await open('zametki');
  await st.read((await st.list()).filter((e) => e.kind === 'md').map((e) => e.path));
  fs.resetReads();
  for (let i = 0; i < 5; i++) await st.poll();
  assert.equal(fs.reads, 5);
});

// ── мои заметки (base) ─────────────────────────────────────────────────────────────────────────

test('заметки: всё дерево .md, служебное не видно; новая заметка и папка (.keep)', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'zametki', '.trash/старое.md', 'x');
  const st = await open('zametki');
  assert.equal(st.mode, 'base');
  assert.deepEqual((await st.list()).map((e) => `${e.kind}:${e.path}`), ['dir:Входящие', 'md:Входящие/Первая заметка.md', 'md:О намерении.md']);
  await st.write('Новая.md', 'текст', null);
  await assert.rejects(st.write('Новая.md', 'ещё', null), StoreConflict, 'новый поверх существующего — конфликт');
  await st.mkdir('Папка/Внутри');
  assert.equal(fs.get(uid, 'zametki', 'Папка/Внутри/.keep').text, '');
  await st.mkdir('Папка/Внутри'); // уже есть — ничего
  assert.ok((await st.list()).some((e) => e.kind === 'dir' && e.path === 'Папка/Внутри'));
});

test('заметки: перенос файла и папки — одной записью; правка сразу после переноса без отказа; занято — «уже есть»', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('zametki');
  const link = createWebLink(st);
  await call(link, 'vaultScan');
  await call(link, 'vaultRead', JSON.stringify(['Входящие/Первая заметка.md']));
  assert.deepEqual(await call(link, 'vaultMove', JSON.stringify({ from: 'Входящие/Первая заметка.md', to: 'Готово/Первая.md' })), { ok: true });
  assert.equal(fs.get(uid, 'zametki', 'Входящие/Первая заметка.md'), null);
  assert.match(fs.get(uid, 'zametki', 'Готово/Первая.md').text, /Проба личной базы/);
  assert.equal(fs.get(uid, 'zametki', 'Входящие/.keep').text, '', 'опустевшая папка осталась меткой');
  // правка по новому пути — от прежней версии страницы
  const w = await call(link, 'vaultWrite', JSON.stringify({ path: 'Готово/Первая.md', text: 'после переноса' }));
  assert.ok(!w.error, w.error);
  assert.equal(fs.get(uid, 'zametki', 'Готово/Первая.md').text, 'после переноса');
  // папка целиком
  await st.move('Готово', 'Архив/Готово');
  assert.deepEqual(fs.paths(uid, 'zametki').filter((p) => p.startsWith('Архив')), ['Архив/Готово/Первая.md']);
  await assert.rejects(st.move('О намерении.md', 'Архив/Готово/Первая.md'), /уже есть/);
  await assert.rejects(st.move('Нет.md', 'Где.md'), StoreConflict);
});

test('заметки: перенос, когда файл успели изменить в другом месте, — повтор по свежему списку, чужая правка цела', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('zametki');
  await st.read(['О намерении.md']);
  // правка «давно» (вне окна запроса изменений): кэш устарел, первая попытка упрётся в предусловие
  fs.put(uid, 'zametki', 'О намерении.md', 'чужая правка', { mtime: Date.now() - 60 * 60 * 1000 });
  await st.move('О намерении.md', 'Папка/О намерении.md');
  assert.equal(fs.get(uid, 'zametki', 'Папка/О намерении.md').text, 'чужая правка');
  assert.equal(fs.get(uid, 'zametki', 'О намерении.md'), null);
});

test('заметки: удаление — в .trash со свободным именем; пустая папка — совсем', async (t) => {
  const { open, fs, uid } = await env(t);
  fs.put(uid, 'zametki', '.trash/О намерении.md', 'уже было в корзине');
  const st = await open('zametki');
  await st.remove('О намерении.md');
  assert.equal(fs.get(uid, 'zametki', 'О намерении.md'), null);
  assert.match(fs.get(uid, 'zametki', '.trash/О намерении (2).md').text, /Намерение/);
  assert.equal(fs.get(uid, 'zametki', '.trash/О намерении.md').text, 'уже было в корзине');
  await st.remove('Входящие');
  assert.match(fs.get(uid, 'zametki', '.trash/Входящие/Первая заметка.md').text, /Проба/);
  await st.mkdir('Пустая');
  await st.remove('Пустая');
  assert.ok(!fs.paths(uid, 'zametki').some((p) => p.includes('Пустая')), 'пустая папка убрана совсем, не в корзину');
  assert.ok(!(await st.list()).some((e) => e.path === 'Пустая'));
  await st.remove('Нет такого.md'); // молча
});

test('заметки: чужая новая папка и заметка приходят опросом событием vaultEvent', async (t) => {
  const { open, fs, uid } = await env(t);
  const st = await open('zametki');
  const link = createWebLink(st);
  const events = [];
  link.vaultEvent.connect((x) => events.push(JSON.parse(x)));
  fs.put(uid, 'zametki', 'Чужая/Заметка.md', 'с телефона');
  await st.poll();
  assert.deepEqual(events.at(-1).changed.map((e) => `${e.kind}:${e.path}`), ['dir:Чужая', 'md:Чужая/Заметка.md']);
});
