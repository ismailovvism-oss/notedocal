#!/usr/bin/env node
// Стенд вычитки в браузере без GitHub: местный сервер, который отвечает как нужная часть REST API
// GitHub поверх обычной папки на диске (общая папка из docs/ВЫЧИТКА-ВЕБ.md, не bare-репозиторий).
// Страница вычитки ходит к нему вместо api.github.com, ИИ-команды (`вычитка.mjs --без-git`) правят
// ту же папку. Так весь путь проверяется без сети и без настоящих ключей.
//
//   node scripts/vychitka-stand.mjs посеять <папка>          создать демо-общую папку (если пуста)
//   node scripts/vychitka-stand.mjs <папка> [--порт 8787] [--токен test]   запустить стенд
//   (одно и то же: node scripts/vychitka-stand.mjs <папка> --посеять)
//
// Слушает только 127.0.0.1. Каждый запрос — с заголовком `Authorization: Bearer test`, иначе 401.
// Отвечает на:
//   GET    /repos/:owner/:repo/git/trees/:ветка?recursive=1   дерево: path, type, sha, size
//   GET    /repos/:owner/:repo/contents/<путь>?ref=…          { content (base64), encoding, sha, path }
//   PUT    /repos/:owner/:repo/contents/<путь>                { message, content (base64), sha? }
//   DELETE /repos/:owner/:repo/contents/<путь>                { message, sha }
// Запись: sha не совпал с текущим, или файл есть, а sha не дали, — 409. CORS — для страниц с
// http://localhost:* и http://127.0.0.1:*. `.git/` не отдаётся и не пишется; `..` — отказ.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY = 10 * 1024 * 1024;

/** sha как у git-blob: sha1 от «blob <длина>\0<содержимое>». */
export const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

// ── Демо-общая папка ───────────────────────────────────────────────────────────────────────────

/** Статья «до круга» из src/vychitka/demo.ts (BEFORE): четыре открытых замечания автора. */
const DEMO_ARTICLE = `## Вопрос

Можно ли проклинать мусульманина, который является грешником?

{>>[к словам: который является грешником] Тяжело читается, проще бы.<<}

## Ответ

Проклинать конкретного человека нельзя. Данный запрет является общим для всех мусульман.

{>>[к словам: Данный запрет является общим] Канцелярит, скажи живее.<<}

> قَالَ رَسُولُ اللَّهِ ﷺ: «لَعْنُ الْمُؤْمِنِ كَقَتْلِهِ»
>
> Посланник Аллаха ﷺ сказал: «Проклятие в отношении верующего подобно его убийству».[^1]

{>>Нужен ли здесь иснад хадиса — как он дошёл? Или хватит ссылки на сборник?<<}

Тот факт, что грех совершён, ещё не означает, что проклятие дозволено.

{>>[к словам: Тот факт, что грех совершён, ещё не означает] Тяжёлая конструкция.<<}

[^1]: аль-Бухари, № 6105.
`;
const DEMO_NOTE = '## Вопрос\n\nНужно ли произносить намерение вслух?\n\n## Ответ\n\nНамерение — в сердце; произносить его вслух не требуется.\n';

/** Создать в папке демо-общую папку: признак, статья Амины с замечаниями и простая заметка Марьям. */
export function seed(dir) {
  const put = (rel, text) => {
    const f = join(dir, ...rel.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  };
  put('.вычитка/хранилище.json', JSON.stringify({ версия: 1, статьи: 'статьи' }, null, 2) + '\n');
  put('статьи/Амина/Можно ли проклинать грешника.md', DEMO_ARTICLE);
  put('статьи/Марьям/О намерении.md', DEMO_NOTE);
}

// ── Файлы папки ────────────────────────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Путь из URL → [части], без `..`, `.git` и странностей. write — для записи отказ строже. */
function partsOf(raw, write) {
  let path;
  try {
    path = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Bad path encoding');
  }
  if (path.includes('\0') || path.includes('\\')) throw new HttpError(403, 'Forbidden path');
  const parts = path.split('/').filter((x) => x !== '');
  if (parts.some((x) => x === '..' || x === '.')) throw new HttpError(403, 'Forbidden path');
  if (parts.some((x) => x.toLowerCase() === '.git')) throw new HttpError(write ? 403 : 404, write ? 'Forbidden path' : 'Not Found');
  return parts;
}

/** Все файлы папки (без `.git`), пути с «/». Ссылки и всё, что не файл и не папка, пропускаются. */
function walk(root) {
  const out = [];
  const go = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name.toLowerCase() === '.git') continue;
      const a = join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) go(a, r);
      else if (e.isFile()) out.push(r);
    }
  };
  go(root, '');
  return out.sort();
}

const fileAbs = (root, parts) => join(root, ...parts);
const fileInfo = (abs) => {
  try {
    const st = lstatSync(abs);
    return st.isSymbolicLink() ? null : st;
  } catch {
    return null;
  }
};

/** GitHub делит base64 на строки по 60 знаков — повторяем, чтобы клиент это переносил. */
const wrap64 = (buf) => (buf.toString('base64').match(/.{1,60}/g) || []).join('\n') + '\n';

function tree(root) {
  const files = walk(root);
  const dirs = new Set();
  for (const f of files) {
    const p = f.split('/');
    for (let i = 1; i < p.length; i++) dirs.add(p.slice(0, i).join('/'));
  }
  const items = [
    ...[...dirs].map((path) => ({ path, mode: '040000', type: 'tree', sha: blobSha(Buffer.from('tree ' + path)), url: '' })),
    ...files.map((path) => {
      const buf = readFileSync(fileAbs(root, path.split('/')));
      return { path, mode: '100644', type: 'blob', sha: blobSha(buf), size: buf.length, url: '' };
    }),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sha: blobSha(Buffer.from(items.map((x) => x.sha).join())), url: '', tree: items, truncated: false };
}

function getContents(root, parts) {
  const abs = fileAbs(root, parts);
  const st = fileInfo(abs);
  if (!st) throw new HttpError(404, 'Not Found');
  const path = parts.join('/');
  if (st.isDirectory()) {
    return walk(abs)
      .filter((f) => !f.includes('/'))
      .map((name) => ({ type: 'file', name, path: `${path}/${name}`, sha: blobSha(readFileSync(join(abs, name))) }));
  }
  const buf = readFileSync(abs);
  return { type: 'file', name: parts[parts.length - 1], path, sha: blobSha(buf), size: buf.length, encoding: 'base64', content: wrap64(buf) };
}

function putContents(root, parts, body) {
  if (!parts.length) throw new HttpError(404, 'Not Found');
  if (typeof body?.message !== 'string' || typeof body.content !== 'string') throw new HttpError(422, 'Invalid request: message and content are required');
  const abs = fileAbs(root, parts);
  const st = fileInfo(abs);
  if (st?.isDirectory()) throw new HttpError(422, 'Invalid request: path is a directory');
  // родитель не должен быть файлом
  for (let i = 1; i < parts.length; i++) if (fileInfo(fileAbs(root, parts.slice(0, i)))?.isFile()) throw new HttpError(422, 'Invalid request: parent is a file');
  const cur = st ? blobSha(readFileSync(abs)) : null;
  if (cur !== null && !body.sha) throw new HttpError(409, `${parts.join('/')} does not match: sha wasn't supplied`);
  if (body.sha && body.sha !== cur) throw new HttpError(409, `${parts.join('/')} does not match ${body.sha}`);
  const buf = Buffer.from(body.content.replace(/\s+/g, ''), 'base64');
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${basename(abs)}.стенд.tmp`);
  writeFileSync(tmp, buf);
  renameSync(tmp, abs);
  const sha = blobSha(buf);
  const path = parts.join('/');
  return { status: cur === null ? 201 : 200, json: { content: { name: parts[parts.length - 1], path, sha, size: buf.length, type: 'file' }, commit: { sha: blobSha(Buffer.from(sha + body.message)), message: body.message } } };
}

function deleteContents(root, parts, body) {
  if (typeof body?.message !== 'string' || typeof body.sha !== 'string') throw new HttpError(422, 'Invalid request: message and sha are required');
  const abs = fileAbs(root, parts);
  const st = fileInfo(abs);
  if (!st || st.isDirectory()) throw new HttpError(404, 'Not Found');
  if (blobSha(readFileSync(abs)) !== body.sha) throw new HttpError(409, `${parts.join('/')} does not match ${body.sha}`);
  rmSync(abs);
  // в git пустых папок нет — убираем опустевшие, но не корень
  for (let d = dirname(abs); d !== root && d.startsWith(root + sep); d = dirname(d)) {
    try {
      rmdirSync(d);
    } catch {
      break;
    }
  }
  return { content: null, commit: { sha: blobSha(Buffer.from(body.sha + body.message)), message: body.message } };
}

// ── Сервер ─────────────────────────────────────────────────────────────────────────────────────

const ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/** Запустить стенд над папкой. port 0 — любой свободный. Возвращает { server, port, url, close }. */
export function startStand({ dir, port = 8787, token = 'test' }) {
  const root = resolve(dir);
  if (!existsSync(root)) throw new Error(`нет папки: ${root}`);
  const server = createServer((req, res) => {
    const origin = req.headers.origin;
    const send = (status, json) => {
      const buf = Buffer.from(JSON.stringify(json));
      const h = { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store' };
      if (origin && ORIGIN.test(origin)) {
        h['access-control-allow-origin'] = origin;
        h.vary = 'Origin';
      }
      res.writeHead(status, h);
      res.end(buf);
    };
    const fail = (e) => (e instanceof HttpError ? send(e.status, { message: e.message }) : send(500, { message: String(e?.message || e) }));
    try {
      if (req.method === 'OPTIONS') {
        const h = { 'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS', 'access-control-allow-headers': 'Authorization, Content-Type, Accept, X-GitHub-Api-Version', 'access-control-max-age': '600' };
        if (origin && ORIGIN.test(origin)) {
          h['access-control-allow-origin'] = origin;
          h.vary = 'Origin';
        }
        res.writeHead(204, h);
        return res.end();
      }
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });
      const url = new URL(req.url, 'http://127.0.0.1');
      const m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/(git\/trees|contents)(?:\/(.*))?$/);
      if (!m) return send(404, { message: 'Not Found' });
      const [, , , kind, rest = ''] = m;
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on('error', () => {});
      req.on('end', () => {
        try {
          let body = {};
          if (chunks.length) {
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              throw new HttpError(400, 'Problems parsing JSON');
            }
          }
          if (kind === 'git/trees') {
            if (req.method !== 'GET') throw new HttpError(404, 'Not Found');
            return send(200, tree(root));
          }
          const parts = partsOf(rest, req.method !== 'GET');
          if (req.method === 'GET') return send(200, getContents(root, parts));
          if (req.method === 'PUT') {
            const r = putContents(root, parts, body);
            return send(r.status, r.json);
          }
          if (req.method === 'DELETE') return send(200, deleteContents(root, parts, body));
          throw new HttpError(404, 'Not Found');
        } catch (e) {
          fail(e);
        }
      });
    } catch (e) {
      fail(e);
    }
  });
  return new Promise((ok, bad) => {
    server.once('error', bad);
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port;
      ok({ server, port: p, url: `http://127.0.0.1:${p}`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections?.())) });
    });
  });
}

// ── Запуск из командной строки ─────────────────────────────────────────────────────────────────

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (name, def) => {
    const i = args.indexOf(name);
    if (i < 0) return def;
    const v = args[i + 1];
    args.splice(i, 2);
    return v ?? def;
  };
  const port = Number(opt('--порт', opt('--port', '8787')));
  const token = opt('--токен', 'test');
  const want = args.includes('--посеять') || args[0] === 'посеять';
  const dir = args.filter((a) => a !== '--посеять' && a !== 'посеять')[0];
  if (!dir) {
    console.error('так: node scripts/vychitka-stand.mjs [посеять] <папка> [--порт 8787] [--токен test]');
    process.exit(2);
  }
  if (want) {
    mkdirSync(dir, { recursive: true });
    if (existsSync(join(dir, '.вычитка'))) {
      console.error(`В ${dir} уже есть .вычитка — демо не сею, чтобы не затереть.`);
      process.exit(2);
    }
    seed(dir);
    console.log(`Демо-папка создана: ${resolve(dir)}`);
    if (args[0] === 'посеять') process.exit(0);
  }
  const s = await startStand({ dir, port, token }).catch((e) => {
    console.error(`Не запустился: ${e.message}`);
    process.exit(1);
  });
  console.log(`Стенд GitHub API: ${s.url}  (папка ${resolve(dir)}, ключ «Bearer ${token}»)\nВ странице: репозиторий any/any, адрес API ${s.url}. Остановить — Ctrl+C.`);
}
