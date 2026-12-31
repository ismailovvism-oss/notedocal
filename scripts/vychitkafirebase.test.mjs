// Тесты помощника `вычитка.mjs` в папке вычитки под учётной записью Google (режим Firebase) против
// подделки Firestore на стенде: войти → начать → правка → готово → страница (FirestoreStore) видит снимки;
// встречная правка — остановка, чужое цело; обновить, отправить; собранный один файл. npm test.
// Помощник запускается отдельным процессом асинхронно: стенд живёт в этом же процессе.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirestoreRest, makeCode, tokenSource } from '../src/vychitka/firestoreRest.ts';
import { FirestoreStore } from '../src/vychitka/firestoreStore.ts';
import { apply, forAuthor, handedIn, handIn, parseRemarks, remarkAfter, toAuthor } from '../src/lib/kb/remarks.ts';
import { STAND_USERS, seed, startStand } from './vychitka-stand.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'vychitka.mjs');
const BUILD = join(HERE, 'vychitka-cli-build.mjs');
const AMINA = STAND_USERS[0];
const REL = 'статьи/Можно ли проклинать грешника.md';
const SNAP = '.вычитка/снимки/Можно ли проклинать грешника';
const ART = 'Можно ли проклинать грешника.md';

const made = [];
process.on('exit', () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'vychitka-fb-test-'));
  made.push(d);
  return d;
};
const body = (f) => readFileSync(f, 'utf8');

async function env(t, { script = SCRIPT } = {}) {
  const base = tmp();
  seed(join(base, 'общая'));
  const s = await startStand({ dir: join(base, 'общая'), port: 0 });
  t.after(() => s.close());
  const conf = join(base, 'conf');
  const dir = join(base, 'vychitka');
  const run = (...args) =>
    new Promise((ok) =>
      execFile(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, VYCHITKA_FIRESTORE: s.url, VYCHITKA_CONFIG: conf, ZAMETKI_REVIEW: join(base, 'home') } }, (e, out, err) =>
        ok({ code: e ? (e.code ?? 1) : 0, out, err }),
      ),
    );
  const code = makeCode({ project: 'notedocal', apiKey: 'k', uid: AMINA.uid, rt: AMINA.rt });
  const page = async () => {
    const rest = new FirestoreRest({ api: s.url, project: 'notedocal', token: tokenSource({ api: s.url, apiKey: 'k', refreshToken: AMINA.rt }) });
    const st = await FirestoreStore.open({ rest, uid: AMINA.uid, place: 'vychitka', name: 'Амина' }, { pollMs: 0 });
    t.after(() => st.dispose());
    return st;
  };
  return { base, s, fs: s.firestore, run, code, dir, conf, file: join(dir, ...REL.split('/')), page };
}
const ok = (r) => assert.equal(r.code, 0, r.err || r.out);
const server = (fs, rel) => fs.get(AMINA.uid, 'vychitka', rel);

test('войти: вход сохранён (600), признак папки, вся вычитка скачана; код в выводе не повторяется', async (t) => {
  const { run, code, dir, conf, file, fs } = await env(t);
  const r = await run('войти', code, dir);
  ok(r);
  assert.ok(!r.out.includes(code) && !r.err.includes(code), 'код не печатается');
  assert.equal(body(file), server(fs, REL).text);
  assert.ok(existsSync(join(dir, 'AGENTS.md')));
  assert.ok(server(fs, 'чужие/Марьям/О намерении.md') && !existsSync(join(dir, 'чужие')), 'статьи других на ноутбук не скачиваются');
  assert.deepEqual(JSON.parse(body(join(dir, '.вычитка', 'firebase.json'))), { uid: AMINA.uid, project: 'notedocal' });
  const login = JSON.parse(body(join(conf, 'вход.json')));
  assert.equal(login.входы[AMINA.uid].rt, AMINA.rt);
  if (process.platform !== 'win32') assert.equal(statSync(join(conf, 'вход.json')).mode & 0o777, 0o600);
  assert.ok(JSON.parse(body(join(dir, '.вычитка', 'сверка.json'))).файлы[REL].v);
});

test('войти: испорченный или отозванный код — понятная ошибка, входа нет', async (t) => {
  const { run, code, dir, conf, fs } = await env(t);
  const bad = await run('войти', 'мусор', dir);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /Код не читается/);
  fs.revoke(AMINA.rt);
  const gone = await run('войти', code, dir);
  assert.notEqual(gone.code, 0);
  assert.match(gone.err, /больше не действует/);
  assert.ok(!existsSync(join(conf, 'вход.json')));
});

test('круг: начать → ответ → готово; страница видит замок, потом снимки «до»/«после» и правку', async (t) => {
  const { run, code, dir, file, fs, page } = await env(t);
  ok(await run('войти', code, dir));
  const original = body(file);
  ok(await run('начать', file));
  assert.equal(server(fs, `${SNAP}/до.md`).text, original);
  assert.equal(server(fs, `${SNAP}/до.md`).by, 'помощник');
  const st = await page();
  assert.equal((await st.getReview(ART)).lock, true, 'страница: «Claude правит»');
  ok(await run('ответ', file, '1', 'сделано', 'Заменил на «если он грешит»'));
  assert.equal(server(fs, REL).text, original, 'ответ — только на диске, до «готово»');
  const done = await run('готово', file);
  ok(done);
  assert.match(done.out, /учтено 1/);
  assert.equal(server(fs, REL).text, body(file));
  assert.equal(server(fs, `${SNAP}/замок`), null);
  await st.poll(true);
  const rv = await st.getReview(ART);
  assert.deepEqual([rv.lock, rv.before, rv.after], [false, original, body(file)]);
  assert.deepEqual(parseRemarks((await st.read([ART]))[ART].text).map((x) => x.status), ['done', 'open', 'open', 'open']);
  // повтор «готово» безопасен: отправлять нечего
  ok(await run('готово', file));
});

test('начать: подтягивает свежую статью со страницы; свежий замок — отказ без следов', async (t) => {
  const { run, code, dir, file, fs } = await env(t);
  ok(await run('войти', code, dir));
  fs.put(AMINA.uid, 'vychitka', REL, 'правка со страницы\n', { by: 'Амина' });
  ok(await run('начать', file));
  assert.equal(body(file), 'правка со страницы\n');
  assert.equal(server(fs, `${SNAP}/до.md`).text, 'правка со страницы\n');
  const again = await run('начать', file);
  assert.notEqual(again.code, 0);
  assert.match(again.err, /уже правят/);
  ok(await run('бросить', file));
  assert.equal(server(fs, `${SNAP}/замок`), null);
  assert.equal(server(fs, `${SNAP}/до.md`), null);
  assert.ok(!existsSync(join(dir, ...SNAP.split('/'))), 'пустая папка снимков убрана');
});

test('замечание автору и «Сдано» со страницы: ИИ их не ждёт и не отвечает; «автору» от ИИ уходит с «готово»', async (t) => {
  const { run, code, dir, file, fs, page } = await env(t);
  ok(await run('войти', code, dir));
  // страница читательницы: замечание автору к абзацу и «Сдать автору» — тем же путём, что правка текста
  const st = await page();
  const cur = (await st.read([ART]))[ART];
  const withRemark = apply(cur.text, remarkAfter(cur.text, 0, cur.text.indexOf('\n\n'), toAuthor('довод непонятен, переделайте')));
  await st.write(ART, apply(withRemark, handIn(withRemark, 'всё приняла')), cur.version);
  ok(await run('начать', file));
  assert.match(body(file), /Автору · довод непонятен/);
  const waits = await run(file);
  ok(waits);
  assert.ok(!waits.out.includes('довод непонятен') && !waits.out.includes('Сдано'), waits.out);
  assert.match(waits.out, /Замечаний автору — 2/);
  const n = parseRemarks(body(file)).find((x) => x.text.startsWith('Автору · довод')).n;
  const no = await run('ответ', file, String(n), 'сделано', 'переделал');
  assert.notEqual(no.code, 0);
  assert.match(no.err, /читательницы автору/);
  ok(await run('автору', file, 'Тот факт', 'здесь нужен ваш довод'));
  ok(await run('готово', file));
  const list = parseRemarks(server(fs, REL).text);
  assert.deepEqual(list.filter(forAuthor).map((x) => [x.kind, x.text, x.status]), [
    ['gen', 'Автору · Сдано: всё приняла', 'open'],
    ['par', 'Автору · довод непонятен, переделайте', 'open'],
    ['par', 'Автору · здесь нужен ваш довод', 'open'],
  ]);
  assert.equal(list.filter(handedIn).length, 1);
});

test('встречная правка при «готово»: остановка (код 3), чужое цело, их вариант рядом; --поверх отправляет', async (t) => {
  const { run, code, dir, file, fs } = await env(t);
  ok(await run('войти', code, dir));
  ok(await run('начать', file));
  ok(await run('ответ', file, '2', 'сделано', 'живее'));
  const mine = body(file);
  fs.put(AMINA.uid, 'vychitka', REL, 'правка со страницы посреди круга\n', { by: 'Амина' });
  const r = await run('готово', file);
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /Встречная правка/);
  assert.equal(server(fs, REL).text, 'правка со страницы посреди круга\n', 'чужая правка не затёрта');
  assert.equal(body(file), mine, 'своя правка на диске цела');
  assert.equal(body(join(dir, '.вычитка', 'встречные', ...REL.split('/'))), 'правка со страницы посреди круга\n');
  assert.ok(server(fs, `${SNAP}/замок`), 'ничего не отправлено: замок на сервере');
  // свели правки — отправить поверх увиденного варианта
  writeFileSync(file, mine + '\nи правка со страницы\n');
  ok(await run('готово', file, '--поверх'));
  assert.match(server(fs, REL).text, /и правка со страницы/);
  assert.equal(server(fs, `${SNAP}/замок`), null);
  // а если после увиденного успели ещё раз — --поверх тоже останавливается
  ok(await run('начать', file));
  writeFileSync(file, 'моё\n');
  fs.put(AMINA.uid, 'vychitka', REL, 'чужое 1\n');
  assert.equal((await run('готово', file)).code, 3);
  fs.put(AMINA.uid, 'vychitka', REL, 'чужое 2\n');
  assert.equal((await run('готово', file, '--поверх')).code, 3);
  assert.equal(server(fs, REL).text, 'чужое 2\n');
});

test('встречная правка при «начать»: статья изменена и здесь, и на сервере — не начато', async (t) => {
  const { run, code, dir, file, fs } = await env(t);
  ok(await run('войти', code, dir));
  writeFileSync(file, 'моя правка без круга\n');
  fs.put(AMINA.uid, 'vychitka', REL, 'правка со страницы\n');
  const r = await run('начать', file);
  assert.equal(r.code, 3, r.err);
  assert.equal(body(file), 'моя правка без круга\n');
  assert.equal(server(fs, `${SNAP}/замок`), null, 'замка нет');
  assert.ok(!existsSync(join(dir, ...SNAP.split('/'), 'замок')));
});

test('обновить: новое и изменённое приходит, убранное уходит; изменённое здесь не затирается', async (t) => {
  const { run, code, dir, fs } = await env(t);
  ok(await run('войти', code, dir));
  fs.put(AMINA.uid, 'vychitka', 'слои/норализатор.md', 'правила слоя\n');
  fs.put(AMINA.uid, 'vychitka', 'AGENTS.md', 'новые инструкции\n');
  fs.remove(AMINA.uid, 'vychitka', REL);
  const r = await run('обновить', dir);
  ok(r);
  assert.equal(body(join(dir, 'слои', 'норализатор.md')), 'правила слоя\n');
  assert.equal(body(join(dir, 'AGENTS.md')), 'новые инструкции\n');
  assert.ok(!existsSync(join(dir, ...REL.split('/'))));
  // слой правят и здесь, и там — встречная правка
  writeFileSync(join(dir, 'слои', 'норализатор.md'), 'моя правка слоя\n');
  fs.put(AMINA.uid, 'vychitka', 'слои/норализатор.md', 'правка автора\n');
  const c = await run('обновить', dir);
  assert.equal(c.code, 3);
  assert.equal(body(join(dir, 'слои', 'норализатор.md')), 'моя правка слоя\n');
  assert.equal(body(join(dir, '.вычитка', 'встречные', 'слои', 'норализатор.md')), 'правка автора\n');
});

test('отправить: свой слой — да (подпись «помощник»); файлы автора — нет', async (t) => {
  const { run, code, dir, fs } = await env(t);
  ok(await run('войти', code, dir));
  mkdirSync(join(dir, 'слои'), { recursive: true });
  writeFileSync(join(dir, 'слои', 'мой.md'), 'слой\n');
  ok(await run('отправить', join(dir, 'слои', 'мой.md')));
  assert.deepEqual([server(fs, 'слои/мой.md').text, server(fs, 'слои/мой.md').by], ['слой\n', 'помощник']);
  const same = await run('отправить', join(dir, 'слои', 'мой.md'));
  ok(same);
  assert.match(same.out, /Не менялся/);
  writeFileSync(join(dir, 'AGENTS.md'), 'правлю инструкции\n');
  const no = await run('отправить', join(dir, 'AGENTS.md'));
  assert.notEqual(no.code, 0);
  assert.match(no.err, /ведёт автор/);
  assert.notEqual(server(fs, 'AGENTS.md').text, 'правлю инструкции\n');
});

test('без входа на этом компьютере — понятная подсказка «войти <код>»', async (t) => {
  const { run, code, dir, file, conf } = await env(t);
  ok(await run('войти', code, dir));
  rmSync(conf, { recursive: true, force: true });
  const r = await run('начать', file);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /войти <код>/);
});

test('сборка в один файл: режим Firebase работает (войти → начать → готово)', async (t) => {
  const out = join(tmp(), 'сборка', 'вычитка.mjs');
  const b = spawnSync(process.execPath, [BUILD, '--out', out], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  assert.ok(!/from ["'](?!node:)[^"']+["']/.test(body(out)), 'внешних импортов, кроме node:, нет');
  const { run, code, dir, file, fs } = await env(t, { script: out });
  ok(await run('войти', code, dir));
  ok(await run('начать', file));
  ok(await run('готово', file));
  assert.ok(server(fs, `${SNAP}/после.md`));
  const usage = await run();
  assert.match(usage.err, /node вычитка\.mjs войти <код>/);
});
