// Тесты стенда вычитки (scripts/vychitka-stand.mjs): ответы как у REST API GitHub поверх папки.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRemarks } from '../src/lib/kb/remarks.ts';
import { DEMO_TEXTS } from '../src/vychitka/demo.ts';
import { DEMO_LAYERS, blobSha, seed, startStand } from './vychitka-stand.mjs';

const ART = 'статьи/Амина/Можно ли проклинать грешника.md';
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const AUTH = { Authorization: 'Bearer test' };

const made = [];
process.on('exit', () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'stand-test-'));
  made.push(d);
  return d;
};

/** Стенд над свежей демо-папкой. */
async function stand(t) {
  const dir = join(tmp(), 'общая');
  seed(dir);
  const s = await startStand({ dir, port: 0 });
  t.after(() => s.close());
  const api = (path, init = {}) =>
    fetch(`${s.url}/repos/о/р/${path}`, { ...init, headers: { ...AUTH, 'content-type': 'application/json', ...init.headers }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  return { dir, s, api };
}
const b64 = (text) => Buffer.from(text).toString('base64');

/** Кириллицу — в проценты, остальное (в том числе уже закодированное «%2F») как есть. */
const ascii = (p) => p.replace(/[^ -~]/g, (c) => encodeURIComponent(c));

/** Сырой запрос: путь уходит на сервер как есть (fetch сам «чинит» `..`). */
const raw = (s, method, path, headers = AUTH, body) =>
  new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: s.port, method, path: ascii(path), headers: body === undefined ? headers : { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    r.on('error', reject);
    r.end(body);
  });

test('посев: демо-папка — статья Амины из demo.ts («до», 4 открытых замечания), заметка Марьям и слои', () => {
  const dir = join(tmp(), 'общая');
  seed(dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.вычитка', 'хранилище.json'), 'utf8')), { версия: 1, статьи: 'статьи' });
  const art = readFileSync(join(dir, ...ART.split('/')), 'utf8');
  assert.equal(art, DEMO_TEXTS.before, 'арабский и всё остальное — как в demo.ts, байт в байт');
  assert.deepEqual(parseRemarks(art).map((r) => r.status), ['open', 'open', 'open', 'open']);
  assert.ok(existsSync(join(dir, 'статьи', 'Марьям', 'О намерении.md')));
  for (const [rel, text] of Object.entries(DEMO_LAYERS)) assert.equal(readFileSync(join(dir, ...rel.split('/')), 'utf8'), text);
});

test('дерево: файлы с path/type/sha/size, sha как у git-blob, .git не виден, кириллица как есть', async (t) => {
  const { dir, api } = await stand(t);
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'config'), 'секрет');
  const r = await api('git/trees/main?recursive=1');
  assert.equal(r.status, 200);
  const j = await r.json();
  const blobs = j.tree.filter((x) => x.type === 'blob');
  assert.deepEqual(blobs.map((x) => x.path), ['.вычитка/хранилище.json', 'статьи/Марьям/О намерении.md', ART, ...Object.keys(DEMO_LAYERS)].sort());
  assert.ok(!j.tree.some((x) => x.path.startsWith('.git')));
  const art = blobs.find((x) => x.path === ART);
  const buf = readFileSync(join(dir, ...ART.split('/')));
  assert.equal(art.size, buf.length);
  assert.equal(art.sha, createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex'));
  assert.equal(art.sha, blobSha(buf));
  assert.deepEqual(j.tree.filter((x) => x.type === 'tree').map((x) => x.path).sort(), ['.вычитка', 'статьи', 'статьи/Марьям', 'статьи/Амина', 'слои'].sort());
});

test('чтение: base64 с путём в процентной кодировке; нет файла — 404; папка — список', async (t) => {
  const { dir, api } = await stand(t);
  const r = await api(`contents/${enc(ART)}?ref=main`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.encoding, 'base64');
  assert.equal(j.path, ART);
  assert.equal(Buffer.from(j.content, 'base64').toString('utf8'), readFileSync(join(dir, ...ART.split('/')), 'utf8'));
  assert.equal(j.sha, blobSha(readFileSync(join(dir, ...ART.split('/')))));
  assert.equal((await api(`contents/${enc('статьи/Нет.md')}`)).status, 404);
  const d = await (await api(`contents/${enc('статьи/Марьям')}`)).json();
  assert.deepEqual(d.map((x) => x.name), ['О намерении.md']);
});

test('запись: новый файл, обновление с верным sha, неверный sha и «sha не дали» — 409; файл не затирается', async (t) => {
  const { dir, api } = await stand(t);
  const path = 'статьи/Марьям/Новая.md';
  const make = await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'создал', content: b64('первая версия\n') } });
  assert.equal(make.status, 201);
  const made = (await make.json()).content;
  assert.equal(made.path, path);
  assert.equal(made.sha, blobSha(Buffer.from('первая версия\n')));
  assert.equal(readFileSync(join(dir, ...path.split('/')), 'utf8'), 'первая версия\n');

  // файл есть, sha не дали
  const noSha = await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'м', content: b64('х') } });
  assert.equal(noSha.status, 409);
  // неверный sha
  const wrong = await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'м', content: b64('х'), sha: 'deadbeef' } });
  assert.equal(wrong.status, 409);
  assert.equal(readFileSync(join(dir, ...path.split('/')), 'utf8'), 'первая версия\n');
  // верный sha
  const upd = await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'правка', content: b64('вторая версия — بِسْمِ اللَّهِ\n'), sha: made.sha } });
  assert.equal(upd.status, 200);
  assert.equal(readFileSync(join(dir, ...path.split('/')), 'utf8'), 'вторая версия — بِسْمِ اللَّهِ\n');
  assert.equal((await upd.json()).content.sha, blobSha(readFileSync(join(dir, ...path.split('/')))));
  // старый sha после правки — уже конфликт
  assert.equal((await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'м', content: b64('х'), sha: made.sha } })).status, 409);
  // нового файла с sha быть не может
  assert.equal((await api(`contents/${enc('статьи/Марьям/Нет.md')}`, { method: 'PUT', body: { message: 'м', content: b64('х'), sha: made.sha } })).status, 409);
  // запись в подпапку, которой не было (как снимки .вычитка/…)
  const deep = await api(`contents/${enc('.вычитка/снимки/Х/А/замок')}`, { method: 'PUT', body: { message: 'м', content: b64('123') } });
  assert.equal(deep.status, 201);
  assert.equal(readFileSync(join(dir, '.вычитка', 'снимки', 'Х', 'А', 'замок'), 'utf8'), '123');
  // без message/content — 422
  assert.equal((await api(`contents/${enc(path)}`, { method: 'PUT', body: { content: b64('х') } })).status, 422);
});

test('удаление: верный sha — файл исчез (и опустевшие папки); неверный — 409; нет файла — 404', async (t) => {
  const { dir, api } = await stand(t);
  const path = '.вычитка/снимки/Х/А/замок';
  const put = await (await api(`contents/${enc(path)}`, { method: 'PUT', body: { message: 'м', content: b64('1') } })).json();
  const bad = await api(`contents/${enc(path)}`, { method: 'DELETE', body: { message: 'м', sha: 'нет' } });
  assert.equal(bad.status, 409);
  assert.ok(existsSync(join(dir, ...path.split('/'))));
  const del = await api(`contents/${enc(path)}`, { method: 'DELETE', body: { message: 'убрал', sha: put.content.sha } });
  assert.equal(del.status, 200);
  assert.ok(!existsSync(join(dir, ...path.split('/'))));
  assert.ok(!existsSync(join(dir, '.вычитка', 'снимки')), 'пустые папки убраны, как нет их в git');
  assert.ok(existsSync(join(dir, '.вычитка', 'хранилище.json')));
  assert.equal((await api(`contents/${enc(path)}`, { method: 'DELETE', body: { message: 'м', sha: put.content.sha } })).status, 404);
});

test('ключ: без «Bearer test» — 401 (и на чтение, и на запись); с чужим — тоже', async (t) => {
  const { s } = await stand(t);
  const url = `${s.url}/repos/о/р/contents/${enc(ART)}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(url, { method: 'PUT', body: '{}' })).status, 401);
  assert.equal((await fetch(`${s.url}/repos/о/р/git/trees/main?recursive=1`)).status, 401);
  assert.equal((await fetch(url, { headers: AUTH })).status, 200);
});

test('CORS: страницы с localhost и 127.0.0.1 — можно, с чужого адреса — нет; OPTIONS без ключа отвечает', async (t) => {
  const { s } = await stand(t);
  const url = `${s.url}/repos/о/р/contents/${enc(ART)}`;
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:8080', 'http://localhost']) {
    const pre = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), origin);
    assert.match(pre.headers.get('access-control-allow-methods'), /PUT/);
    assert.match(pre.headers.get('access-control-allow-headers').toLowerCase(), /authorization/);
    const get = await fetch(url, { headers: { ...AUTH, Origin: origin } });
    assert.equal(get.headers.get('access-control-allow-origin'), origin);
  }
  const alien = await fetch(url, { headers: { ...AUTH, Origin: 'https://evil.example' } });
  assert.equal(alien.headers.get('access-control-allow-origin'), null);
  const alienPre = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'http://localhost.evil.example:1' } });
  assert.equal(alienPre.headers.get('access-control-allow-origin'), null);
  // и ответ об ошибке 401 тоже виден странице
  const e401 = await fetch(url, { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(e401.status, 401);
  assert.equal(e401.headers.get('access-control-allow-origin'), 'http://localhost:5173');
});

test('отказы: «..» (в том числе закодированные), .git, обратная косая; ничего за пределами папки не пишется', async (t) => {
  const { dir, s } = await stand(t);
  const body = JSON.stringify({ message: 'м', content: b64('взлом') });
  const hdr = { ...AUTH, 'content-type': 'application/json' };
  for (const bad of ['..%2F..%2Fвзлом.txt', '%2e%2e/%2e%2e/взлом.txt', 'статьи/../../взлом.txt', 'статьи/%2E%2E/%2E%2E/взлом.txt', 'a%5C..%5Cвзлом.txt']) {
    const path = ascii(`/repos/о/р/contents/${bad}`);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await raw(s, method, path, hdr, method === 'GET' ? undefined : body);
      assert.ok([403, 404, 400].includes(r.status), `${method} ${bad} → ${r.status}`);
      assert.notEqual(r.status, 200);
    }
  }
  assert.ok(!existsSync(join(dir, '..', 'взлом.txt')) && !existsSync(join(dir, '..', '..', 'взлом.txt')));
  // .git: не отдаётся и не пишется
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'config'), 'секрет');
  assert.equal((await raw(s, 'GET', '/repos/о/р/contents/.git/config', AUTH)).status, 404);
  assert.equal((await raw(s, 'GET', '/repos/о/р/contents/.GIT/config', AUTH)).status, 404);
  assert.equal((await raw(s, 'PUT', '/repos/о/р/contents/.git/hooks/post', hdr, body)).status, 403);
  assert.equal((await raw(s, 'PUT', ascii('/repos/о/р/contents/статьи/.git/x'), hdr, body)).status, 403);
  { const r = await raw(s, 'DELETE', '/repos/о/р/contents/.git/config', hdr, JSON.stringify({ message: 'м', sha: blobSha(Buffer.from('секрет')) })); assert.equal(r.status, 403, r.text); }
  assert.equal(readFileSync(join(dir, '.git', 'config'), 'utf8'), 'секрет');
});

test('на стенд ходит страница так же, как на GitHub: чтение → правка с sha → чужая правка между ними даёт 409', async (t) => {
  const { api } = await stand(t);
  const read = async () => (await api(`contents/${enc(ART)}`)).json();
  const a = await read();
  const b = await read();
  const put = (cur, text) => api(`contents/${enc(ART)}`, { method: 'PUT', body: { message: 'правка', content: b64(text), sha: cur.sha } });
  assert.equal((await put(a, 'правка первого читателя\n')).status, 200);
  assert.equal((await put(b, 'правка второго\n')).status, 409);
  assert.equal(Buffer.from((await read()).content, 'base64').toString(), 'правка первого читателя\n');
});

// ── Git Data API: запись одним коммитом (перенос и удаление папок в личной базе) ─────────────────

/** Вершина ветки → её дерево: { head, tree, files: путь → sha }. */
async function headOf(api) {
  const ref = await (await api('git/ref/heads/main')).json();
  const commit = await (await api(`git/commits/${ref.object.sha}`)).json();
  const tree = await (await api(`git/trees/${commit.tree.sha}?recursive=1`)).json();
  return { head: ref.object.sha, tree: commit.tree.sha, files: new Map(tree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha])) };
}

test('git: перенос папки, удаление и новый пустой файл — одним коммитом; папка на диске разложена', async (t) => {
  const { dir, api } = await stand(t);
  const before = readFileSync(join(dir, ...ART.split('/')));
  const h = await headOf(api);
  assert.match(h.head, /^[0-9a-f]{40}$/);
  assert.equal(h.files.get(ART), blobSha(before));
  const tree = await api('git/trees', {
    method: 'POST',
    body: {
      base_tree: h.tree,
      tree: [
        { path: ART, mode: '100644', type: 'blob', sha: null },
        { path: 'статьи/Перенесено/Можно ли проклинать грешника.md', mode: '100644', type: 'blob', sha: h.files.get(ART) },
        { path: 'статьи/Марьям/О намерении.md', mode: '100644', type: 'blob', sha: null },
        { path: 'статьи/Пустая/.keep', mode: '100644', type: 'blob', content: '' },
      ],
    },
  });
  assert.equal(tree.status, 201);
  const tsha = (await tree.json()).sha;
  const commit = await api('git/commits', { method: 'POST', body: { message: 'перенос', tree: tsha, parents: [h.head] } });
  assert.equal(commit.status, 201);
  const c = await commit.json();
  assert.equal(c.tree.sha, tsha);
  // до сдвига ветки папка не тронута
  assert.ok(existsSync(join(dir, ...ART.split('/'))));
  const patch = await api('git/refs/heads/main', { method: 'PATCH', body: { sha: c.sha, force: false } });
  assert.equal(patch.status, 200);
  assert.equal((await patch.json()).object.sha, c.sha);
  assert.ok(!existsSync(join(dir, ...ART.split('/'))));
  assert.ok(!existsSync(join(dir, 'статьи', 'Марьям')), 'опустевшая папка убрана, как в git');
  assert.ok(readFileSync(join(dir, 'статьи', 'Перенесено', 'Можно ли проклинать грешника.md')).equals(before), 'байт в байт, арабский цел');
  assert.equal(readFileSync(join(dir, 'статьи', 'Пустая', '.keep'), 'utf8'), '');
  // вершина теперь — этот коммит
  assert.equal((await headOf(api)).head, c.sha);
});

test('git: сдвиг ветки не «вперёд» (папку успели поправить) — 422, папка не тронута; неизвестный blob — 422', async (t) => {
  const { dir, api } = await stand(t);
  const h = await headOf(api);
  const tsha = (await (await api('git/trees', { method: 'POST', body: { base_tree: h.tree, tree: [{ path: ART, mode: '100644', type: 'blob', sha: null }] } })).json()).sha;
  const c = await (await api('git/commits', { method: 'POST', body: { message: 'удалить', tree: tsha, parents: [h.head] } })).json();
  writeFileSync(join(dir, 'статьи', 'Марьям', 'О намерении.md'), 'правка ИИ мимо API\n'); // новая вершина
  const r = await api('git/refs/heads/main', { method: 'PATCH', body: { sha: c.sha, force: false } });
  assert.equal(r.status, 422);
  assert.match((await r.json()).message, /fast forward/);
  assert.ok(existsSync(join(dir, ...ART.split('/'))));
  assert.equal(readFileSync(join(dir, 'статьи', 'Марьям', 'О намерении.md'), 'utf8'), 'правка ИИ мимо API\n');
  const bad = await api('git/trees', { method: 'POST', body: { base_tree: h.tree, tree: [{ path: 'x.md', mode: '100644', type: 'blob', sha: 'f'.repeat(40) }] } });
  assert.equal(bad.status, 422);
  const both = await api('git/trees', { method: 'POST', body: { base_tree: h.tree, tree: [{ path: 'x.md', mode: '100644', type: 'blob', sha: h.files.get(ART), content: 'x' }] } });
  assert.equal(both.status, 422);
  // путь с «..» и .git — отказ
  for (const p of ['../взлом.md', 'статьи/.git/x']) {
    const r2 = await api('git/trees', { method: 'POST', body: { base_tree: h.tree, tree: [{ path: p, mode: '100644', type: 'blob', content: 'x' }] } });
    assert.ok([403, 422].includes(r2.status), `${p} → ${r2.status}`);
  }
  // неизвестный коммит и ветка без heads/ — нет
  assert.equal((await api('git/commits/' + '0'.repeat(40))).status, 404);
  assert.equal((await api('git/ref/main')).status, 404);
});

test('git: запросы Git Data API тоже требуют ключ; CORS пропускает POST и PATCH', async (t) => {
  const { s } = await stand(t);
  assert.equal((await fetch(`${s.url}/repos/о/р/git/ref/heads/main`)).status, 401);
  assert.equal((await fetch(`${s.url}/repos/о/р/git/trees`, { method: 'POST', body: '{}' })).status, 401);
  const pre = await fetch(`${s.url}/repos/о/р/git/refs/heads/main`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'PATCH' } });
  assert.match(pre.headers.get('access-control-allow-methods'), /PATCH/);
  assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
});
