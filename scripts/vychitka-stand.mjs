#!/usr/bin/env node
// Стенд вычитки в браузере без GitHub: местный сервер, который отвечает как нужная часть REST API
// GitHub поверх обычной папки на диске (общая папка из docs/ВЫЧИТКА-ВЕБ.md, не bare-репозиторий).
// Страница вычитки ходит к нему вместо api.github.com, ИИ-команды (`вычитка.mjs --без-git`) правят
// ту же папку. Так весь путь проверяется без сети и без настоящих ключей.
//
//   node scripts/vychitka-stand.mjs посеять <папка>          создать демо-общую папку (если пуста)
//   node scripts/vychitka-stand.mjs <папка> [--порт 8787] [--токен test]   запустить стенд
//   Firestore и вход (вычитка под учётной записью Google) — на том же адресе, в памяти (ниже).
//   (одно и то же: node scripts/vychitka-stand.mjs <папка> --посеять)
//
// Слушает только 127.0.0.1. Каждый запрос — с заголовком `Authorization: Bearer test`, иначе 401.
// Отвечает на:
//   GET    /repos/:owner/:repo/git/trees/:ветка?recursive=1   дерево: path, type, sha, size
//   GET    /repos/:owner/:repo/contents/<путь>?ref=…          { content (base64), encoding, sha, path }
//   PUT    /repos/:owner/:repo/contents/<путь>                { message, content (base64), sha? }
//   DELETE /repos/:owner/:repo/contents/<путь>                { message, sha }
// и на запись одним коммитом (Git Data API — перенос и удаление папок в личной базе):
//   GET    /repos/:owner/:repo/git/ref/heads/:ветка           { object: { sha } } — вершина ветки
//   GET    /repos/:owner/:repo/git/commits/:sha               { sha, tree: { sha }, parents }
//   GET    /repos/:owner/:repo/git/trees/:sha?recursive=1     дерево коммита (по sha дерева)
//   POST   /repos/:owner/:repo/git/trees                      { base_tree, tree: [{ path, sha | null | content }] }
//   POST   /repos/:owner/:repo/git/commits                    { message, tree, parents }
//   PATCH  /repos/:owner/:repo/git/refs/heads/:ветка          { sha, force } — не «вперёд» от вершины — 422
// Запись: sha не совпал с текущим, или файл есть, а sha не дали, — 409. CORS — для страниц с
// http://localhost:* и http://127.0.0.1:*. `.git/` не отдаётся и не пишется; `..` — отказ.
//
// Папка на диске — это и есть вершина ветки: её дерево считается заново на каждый вопрос. Правка
// со стороны (ИИ-команды, редактор) — для стенда новый коммит поверх прежнего, поэтому PATCH от
// устаревшей вершины получает 422, как на GitHub. Деревья и коммиты, заведённые через API, живут
// в памяти стенда; PATCH раскладывает дерево коммита по папке (лишние файлы убирает).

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
/** Правила слоёв ИИ (короткие образцы): страница показывает их в «Слоях», правка уходит автору. */
export const DEMO_LAYERS = {
  'слои/оживлятор.md':
    '# Оживлятор\n\nСлой делает текст живым. Смысл не трогает — только то, как сказано.\n\n' +
    '| Приём | Было | Стало |\n|---|---|---|\n' +
    '| Глагол вместо существительного | осуществить проверку | проверить |\n' +
    '| Без слов-значков | данный запрет | этот запрет |\n',
  'слои/понятность.md':
    '# Понятность\n\nСлой проверяет, поймёт ли текст читатель без подготовки.\n\n' +
    '| Приём | Что делать |\n|---|---|\n' +
    '| Термин | объяснить при первом упоминании |\n' +
    '| Длинная фраза | разбить на две |\n',
};

/** Статья другой читательницы в коллекции: страница показывает её в «Статьях других», только читать. */
export const DEMO_OTHER = 'чужие/Марьям/О намерении.md';

/** Создать в папке демо-общую папку: признак, статья Амины с замечаниями, простая заметка Марьям и два слоя. */
export function seed(dir) {
  const put = (rel, text) => {
    const f = join(dir, ...rel.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  };
  put('.вычитка/хранилище.json', JSON.stringify({ версия: 1, статьи: 'статьи' }, null, 2) + '\n');
  put('статьи/Амина/Можно ли проклинать грешника.md', DEMO_ARTICLE);
  put('статьи/Марьям/О намерении.md', DEMO_NOTE);
  for (const [rel, text] of Object.entries(DEMO_LAYERS)) put(rel, text);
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

/** sha дерева по списку «путь → sha файла» (для стенда достаточно, чтобы одинаковое давало одинаковое). */
const treeShaOf = (map) => blobSha(Buffer.from('tree\n' + [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, sha]) => `${sha} ${p}`).join('\n')));

/** Содержимое папки сейчас: путь → sha; заодно все файлы — в хранилище blob'ов (для переноса по sha). */
function snapshot(root, blobs) {
  const map = new Map();
  for (const f of walk(root)) {
    const buf = readFileSync(fileAbs(root, f.split('/')));
    const sha = blobSha(buf);
    blobs.set(sha, buf);
    map.set(f, sha);
  }
  return map;
}

/** Ответ «дерево» как у GitHub: файлы (blob) и папки (tree), sha дерева — по списку файлов. */
function treeJson(map, blobs) {
  const dirs = new Set();
  for (const f of map.keys()) {
    const p = f.split('/');
    for (let i = 1; i < p.length; i++) dirs.add(p.slice(0, i).join('/'));
  }
  const items = [
    ...[...dirs].map((path) => ({ path, mode: '040000', type: 'tree', sha: blobSha(Buffer.from('tree ' + path)), url: '' })),
    ...[...map].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha, size: blobs.get(sha)?.length ?? 0, url: '' })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sha: treeShaOf(map), url: '', tree: items, truncated: false };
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
  writeAtomic(abs, buf);
  const sha = blobSha(buf);
  const path = parts.join('/');
  return { status: cur === null ? 201 : 200, json: { content: { name: parts[parts.length - 1], path, sha, size: buf.length, type: 'file' }, commit: { sha: blobSha(Buffer.from(sha + body.message)), message: body.message } } };
}

/** Убрать опустевшие папки над файлом (в git пустых папок нет), но не корень. */
function pruneUp(root, abs) {
  for (let d = dirname(abs); d !== root && d.startsWith(root + sep); d = dirname(d)) {
    try {
      rmdirSync(d);
    } catch {
      break;
    }
  }
}

/** Записать файл через временный (как putContents). */
function writeAtomic(abs, buf) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${basename(abs)}.стенд.tmp`);
  writeFileSync(tmp, buf);
  renameSync(tmp, abs);
}

// ── Git Data API: деревья, коммиты, вершина ветки ──────────────────────────────────────────────

/** Состояние «репозитория» одного стенда: blob'ы, деревья и коммиты, заведённые через API, и
 *  последняя известная вершина. Вершина — от содержимого папки: папку правят и мимо API. */
function gitState(root) {
  const blobs = new Map(); // sha → Buffer
  const trees = new Map(); // sha дерева → Map(путь → sha файла)
  const commits = new Map(); // sha → { tree, parents, message }
  let last = null; // { tree, commit }
  let n = 0;

  /** Вершина ветки: дерево папки; изменилось мимо API — новый коммит поверх прежнего. */
  const head = () => {
    const map = snapshot(root, blobs);
    const tree = treeShaOf(map);
    trees.set(tree, map);
    if (last && last.tree === tree) return last.commit;
    const sha = blobSha(Buffer.from(`commit ${tree} ${last?.commit ?? ''} ${++n}`));
    commits.set(sha, { tree, parents: last ? [last.commit] : [], message: 'правка мимо API' });
    last = { tree, commit: sha };
    return sha;
  };

  const ancestor = (of, sha) => {
    const seen = new Set();
    const stack = [sha];
    while (stack.length) {
      const x = stack.pop();
      if (x === of) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...(commits.get(x)?.parents ?? []));
    }
    return false;
  };

  return {
    blobs,
    getRef: (branch) => ({ ref: `refs/heads/${branch}`, object: { sha: head(), type: 'commit', url: '' }, url: '' }),
    getCommit: (sha) => {
      const c = commits.get(sha);
      if (!c) throw new HttpError(404, 'Not Found');
      return { sha, tree: { sha: c.tree, url: '' }, parents: c.parents.map((p) => ({ sha: p, url: '', html_url: '' })), message: c.message, url: '', html_url: '' };
    },
    /** Дерево по sha (заведённое или вершины); не sha — значит имя ветки: дерево папки сейчас. */
    getTree: (ref) => (trees.has(ref) ? treeJson(trees.get(ref), blobs) : treeJson(snapshot(root, blobs), blobs)),
    postTree: (body) => {
      if (!Array.isArray(body?.tree)) throw new HttpError(422, 'Invalid request: tree is required');
      let map = new Map();
      if (body.base_tree !== undefined) {
        if (!trees.has(body.base_tree)) throw new HttpError(422, 'Invalid request: base_tree is not a valid tree');
        map = new Map(trees.get(body.base_tree));
      }
      for (const e of body.tree) {
        if (typeof e?.path !== 'string') throw new HttpError(422, 'Invalid request: path is required');
        const path = partsOf(e.path, true).join('/');
        if (!path) throw new HttpError(422, 'Invalid request: empty path');
        if (e.type !== undefined && e.type !== 'blob') throw new HttpError(422, 'Invalid request: стенд знает только blob');
        const hasSha = 'sha' in e;
        const hasContent = typeof e.content === 'string';
        if (hasSha && hasContent) throw new HttpError(422, 'Invalid request: use either sha or content');
        if (hasSha && e.sha === null) {
          for (const p of [...map.keys()]) if (p === path || p.startsWith(path + '/')) map.delete(p);
        } else if (hasContent) {
          const buf = Buffer.from(e.content, 'utf8');
          const sha = blobSha(buf);
          blobs.set(sha, buf);
          map.set(path, sha);
        } else if (hasSha && typeof e.sha === 'string') {
          if (!blobs.has(e.sha)) throw new HttpError(422, `Invalid tree info: ${e.sha} is not a valid blob`);
          map.set(path, e.sha);
        } else throw new HttpError(422, 'Invalid request: sha or content is required');
      }
      // путь не может быть и файлом, и папкой
      for (const p of map.keys()) {
        const parts = p.split('/');
        for (let i = 1; i < parts.length; i++) if (map.has(parts.slice(0, i).join('/'))) throw new HttpError(422, `Invalid tree info: ${p} under a file`);
      }
      const sha = treeShaOf(map);
      trees.set(sha, map);
      return treeJson(map, blobs);
    },
    postCommit: (body) => {
      if (typeof body?.message !== 'string' || typeof body.tree !== 'string') throw new HttpError(422, 'Invalid request: message and tree are required');
      if (!trees.has(body.tree)) throw new HttpError(422, 'Tree SHA does not exist');
      const parents = Array.isArray(body.parents) ? body.parents.map(String) : [];
      for (const p of parents) if (!commits.has(p)) throw new HttpError(422, 'Parent SHA does not exist or is not a commit object');
      const sha = blobSha(Buffer.from(`commit ${body.tree} ${parents.join(',')} ${body.message} ${++n}`));
      commits.set(sha, { tree: body.tree, parents, message: body.message });
      return { sha, tree: { sha: body.tree, url: '' }, parents: parents.map((p) => ({ sha: p, url: '', html_url: '' })), message: body.message, url: '', html_url: '' };
    },
    patchRef: (branch, body) => {
      const c = typeof body?.sha === 'string' ? commits.get(body.sha) : undefined;
      if (!c) throw new HttpError(422, 'Object does not exist');
      const cur = head();
      if (!body.force && !ancestor(cur, body.sha)) throw new HttpError(422, 'Update is not a fast forward');
      // разложить дерево коммита по папке: лишнее убрать, недостающее и изменённое записать
      const want = trees.get(c.tree);
      const have = snapshot(root, blobs);
      for (const p of have.keys()) {
        if (want.has(p)) continue;
        const abs = fileAbs(root, p.split('/'));
        rmSync(abs);
        pruneUp(root, abs);
      }
      for (const [p, sha] of want) if (have.get(p) !== sha) writeAtomic(fileAbs(root, p.split('/')), blobs.get(sha));
      last = { tree: c.tree, commit: body.sha };
      return { ref: `refs/heads/${branch}`, object: { sha: body.sha, type: 'commit', url: '' }, url: '' };
    },
  };
}

function deleteContents(root, parts, body) {
  if (typeof body?.message !== 'string' || typeof body.sha !== 'string') throw new HttpError(422, 'Invalid request: message and sha are required');
  const abs = fileAbs(root, parts);
  const st = fileInfo(abs);
  if (!st || st.isDirectory()) throw new HttpError(404, 'Not Found');
  if (blobSha(readFileSync(abs)) !== body.sha) throw new HttpError(409, `${parts.join('/')} does not match ${body.sha}`);
  rmSync(abs);
  pruneUp(root, abs); // в git пустых папок нет — убираем опустевшие, но не корень
  return { content: null, commit: { sha: blobSha(Buffer.from(body.sha + body.message)), message: body.message } };
}

// ── Подделка Firestore REST и securetoken (вычитка под учётной записью Google) ─────────────────
//
// Нужное подмножество (docs/ВЫЧИТКА-FIREBASE.md): список коллекции (pageSize, pageToken, маска), чтение
// документа, PATCH и DELETE с предусловиями currentDocument.updateTime / exists, documents:batchGet,
// documents:commit (атомарно), runQuery с фильтром по полю (GREATER_THAN_OR_EQUAL и др.) и select.
// Правила — как у проекта: вошедший видит только users/{свой uid}/…. Вход — POST /v1/token
// (как securetoken.googleapis.com): известный refresh token → ID token на час. Всё в памяти стенда.
// Ошибки — как у Firestore: { error: { code, message, status } }; предусловие exists=false на
// существующем — 409 ALREADY_EXISTS, exists=true на отсутствующем — 404 NOT_FOUND, updateTime не тот —
// 400 FAILED_PRECONDITION. Чтения считаются (reads) — тесты проверяют, что опрос бережёт их.

/** Учётные записи стенда: Амина подключена (есть читатель.json), Марьям — ещё нет. */
export const STAND_USERS = [
  { rt: 'test-rt', uid: 'stand-amina', email: 'amina@example.test', name: 'Амина', connected: true },
  { rt: 'test-rt-2', uid: 'stand-maryam', email: 'maryam@example.test', name: 'Марьям', connected: false },
];

const fsErr = (status, code, message) => Object.assign(new HttpError(status, message), { fsCode: code });

/** Время Firestore: RFC 3339 с микросекундами, строго растёт. */
function clockUs() {
  let last = 0;
  return () => {
    let us = Date.now() * 1000;
    if (us <= last) us = last + 1;
    last = us;
    return new Date(Math.floor(us / 1000)).toISOString().slice(0, -1) + String(us % 1000).padStart(3, '0') + 'Z';
  };
}

/** Часть адреса после /documents → части пути. Как у Google: %2F внутри части не раскрывается. */
const segsOf = (raw) =>
  raw
    .split('/')
    .filter((x) => x !== '')
    .map((s) => {
      try {
        return decodeURIComponent(s.replace(/%2F/gi, '%252F'));
      } catch {
        throw fsErr(400, 'INVALID_ARGUMENT', 'Bad path encoding');
      }
    });

export function firestoreState({ seed: doSeed = true, tokenTtl = 3600 } = {}) {
  const docs = new Map(); // 'users/uid/coll/id' → { fields, createTime, updateTime }
  const ids = new Map(); // ID token → { uid, exp }
  const users = new Map(STAND_USERS.map((u) => [u.rt, { ...u }]));
  const stamp = clockUs();
  const counter = { reads: 0, n: 0 };
  let project = 'notedocal';
  const nameOf = (key) => `projects/${project}/databases/(default)/documents/${key}`;
  const keyOf = (uid, coll, path) => `users/${uid}/${coll}/${encodeURIComponent(path)}`;

  const view = (key, d, mask) => {
    const fields = mask ? Object.fromEntries(Object.entries(d.fields).filter(([k]) => mask.includes(k))) : d.fields;
    return { name: nameOf(key), fields, createTime: d.createTime, updateTime: d.updateTime };
  };
  const allow = (uid, segs) => {
    if (segs[0] !== 'users' || segs[1] !== uid) throw fsErr(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions.');
  };
  /** Предусловие против текущего состояния. */
  const check = (key, pre) => {
    if (!pre) return;
    const d = docs.get(key);
    if (pre.exists === false && d) throw fsErr(409, 'ALREADY_EXISTS', `Document already exists: ${nameOf(key)}`);
    if (pre.exists === true && !d) throw fsErr(404, 'NOT_FOUND', `No document to update: ${nameOf(key)}`);
    if (pre.updateTime !== undefined && (!d || d.updateTime !== pre.updateTime)) throw fsErr(400, 'FAILED_PRECONDITION', 'the stored version does not match the required base version.');
  };
  const preFromQuery = (q) => {
    const ut = q.get('currentDocument.updateTime');
    const ex = q.get('currentDocument.exists');
    return ut !== null ? { updateTime: ut } : ex !== null ? { exists: ex === 'true' } : null;
  };
  /** Имя документа из тела (batchGet, commit) → ключ; id в имени — как есть. */
  const keyFromName = (uid, name) => {
    const prefix = `projects/${project}/databases/(default)/documents/`;
    if (typeof name !== 'string' || !name.startsWith(prefix)) throw fsErr(400, 'INVALID_ARGUMENT', `bad document name: ${name}`);
    const key = name.slice(prefix.length);
    const segs = key.split('/');
    if (segs.length % 2 !== 0 || segs.some((s) => !s)) throw fsErr(400, 'INVALID_ARGUMENT', `bad document name: ${name}`);
    allow(uid, segs);
    return key;
  };
  const fieldsOk = (f) => {
    if (!f || typeof f !== 'object') throw fsErr(400, 'INVALID_ARGUMENT', 'fields required');
    return f;
  };
  const valueOf = (v) => (v?.integerValue !== undefined ? Number(v.integerValue) : v?.doubleValue ?? v?.stringValue ?? v?.booleanValue ?? null);
  const cmp = { GREATER_THAN_OR_EQUAL: (a, b) => a >= b, GREATER_THAN: (a, b) => a > b, LESS_THAN: (a, b) => a < b, LESS_THAN_OR_EQUAL: (a, b) => a <= b, EQUAL: (a, b) => a === b };

  const api = {
    get project() {
      return project;
    },
    get reads() {
      return counter.reads;
    },
    resetReads: () => void (counter.reads = 0),
    /** Записать файл мимо правил (как мост автора через Admin SDK). Ответ — новая версия. */
    put(uid, coll, path, text, { by = 'мост', mtime = Date.now() } = {}) {
      const key = keyOf(uid, coll, path);
      const t = stamp();
      const old = docs.get(key);
      docs.set(key, { fields: { path: { stringValue: path }, text: { stringValue: text }, mtime: { integerValue: String(mtime) }, by: { stringValue: by } }, createTime: old?.createTime ?? t, updateTime: t });
      return t;
    },
    /** Файл как есть: { text, version, by, mtime } или null. */
    get(uid, coll, path) {
      const d = docs.get(keyOf(uid, coll, path));
      return d ? { text: d.fields.text?.stringValue, version: d.updateTime, by: d.fields.by?.stringValue, mtime: Number(d.fields.mtime?.integerValue ?? 0) } : null;
    },
    remove: (uid, coll, path) => void docs.delete(keyOf(uid, coll, path)),
    /** Пути коллекции. */
    paths: (uid, coll) =>
      [...docs.keys()]
        .filter((k) => k.startsWith(`users/${uid}/${coll}/`) && k.split('/').length === 4)
        .map((k) => docs.get(k).fields.path?.stringValue)
        .sort(),
    /** Отозвать refresh token (и выданные по нему ID token). */
    revoke(rt) {
      const u = users.get(rt);
      users.delete(rt);
      if (u) for (const [k, v] of ids) if (v.uid === u.uid) ids.delete(k);
    },
    /** Все выданные ID token — просрочены (проверка обновления). */
    expireTokens: () => void ids.clear(),

    /** POST /v1/token (securetoken). */
    token(form) {
      const p = new URLSearchParams(form);
      if (p.get('grant_type') !== 'refresh_token') throw fsErr(400, 'INVALID_ARGUMENT', 'INVALID_GRANT_TYPE');
      const u = users.get(p.get('refresh_token') ?? '');
      if (!u) throw fsErr(400, 'INVALID_ARGUMENT', 'INVALID_REFRESH_TOKEN');
      // как у Firebase — JWT (без подписи): из него страница берёт почту вошедшего
      const exp = Date.now() + tokenTtl * 1000;
      const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const id = `${part({ alg: 'none', typ: 'JWT' })}.${part({ user_id: u.uid, sub: u.uid, email: u.email, exp: Math.floor(exp / 1000), n: ++counter.n })}.stand`;
      ids.set(id, { uid: u.uid, exp });
      return { access_token: id, expires_in: String(tokenTtl), token_type: 'Bearer', refresh_token: u.rt, id_token: id, user_id: u.uid, project_id: '0' };
    },
    /** Кто вошёл по заголовку; нет заголовка — 403 (как правила без входа), чужой/просроченный — 401. */
    whoIs(auth) {
      if (!auth) throw fsErr(403, 'PERMISSION_DENIED', 'Missing or insufficient permissions.');
      const t = ids.get(String(auth).replace(/^Bearer\s+/i, ''));
      if (!t || t.exp < Date.now()) throw fsErr(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
      return t.uid;
    },

    /** Запрос к /v1/projects/{p}/databases/(default)/documents{rest}. */
    handle(method, proj, rest, query, body, uid) {
      project = proj;
      const colon = rest.match(/^(.*):(batchGet|commit|runQuery)$/);
      if (colon) {
        const [, parentRaw, op] = colon;
        if (method !== 'POST') throw fsErr(404, 'NOT_FOUND', 'Not Found');
        if (op === 'batchGet') {
          const mask = Array.isArray(body?.mask?.fieldPaths) ? body.mask.fieldPaths : null;
          const names = Array.isArray(body?.documents) ? body.documents : [];
          const readTime = stamp();
          counter.reads += names.length;
          return names.map((n) => {
            const key = keyFromName(uid, n);
            const d = docs.get(key);
            return d ? { found: view(key, d, mask), readTime } : { missing: n, readTime };
          });
        }
        if (op === 'commit') {
          const writes = Array.isArray(body?.writes) ? body.writes : [];
          const plan = writes.map((w) => {
            const del = typeof w.delete === 'string';
            const key = keyFromName(uid, del ? w.delete : w.update?.name);
            return { key, del, fields: del ? null : fieldsOk(w.update.fields), pre: w.currentDocument ?? null };
          });
          if (new Set(plan.map((p) => p.key)).size !== plan.length) throw fsErr(400, 'INVALID_ARGUMENT', 'A document cannot be written because it exists in the same transaction more than once.');
          for (const p of plan) check(p.key, p.pre); // все предусловия — до записи: всё или ничего
          const t = stamp();
          for (const p of plan) {
            if (p.del) docs.delete(p.key);
            else docs.set(p.key, { fields: p.fields, createTime: docs.get(p.key)?.createTime ?? t, updateTime: t });
          }
          return { writeResults: plan.map((p) => (p.del ? {} : { updateTime: t })), commitTime: t };
        }
        // runQuery: родитель — users/{uid}, коллекция — from[0].collectionId
        const parent = segsOf(parentRaw);
        allow(uid, parent);
        const q = body?.structuredQuery ?? {};
        const coll = q.from?.[0]?.collectionId;
        if (typeof coll !== 'string' || parent.length !== 2) throw fsErr(400, 'INVALID_ARGUMENT', 'bad query');
        const f = q.where?.fieldFilter;
        const test = f ? cmp[f.op] : null;
        if (f && !test) throw fsErr(400, 'INVALID_ARGUMENT', `стенд не знает оператор ${f.op}`);
        const mask = Array.isArray(q.select?.fields) ? q.select.fields.map((x) => x.fieldPath) : null;
        const pre = `users/${parent[1]}/${coll}/`;
        const hits = [...docs]
          .filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/'))
          .filter(([, d]) => !f || (d.fields[f.field?.fieldPath] !== undefined && test(valueOf(d.fields[f.field.fieldPath]), valueOf(f.value))))
          .sort(([a], [b]) => (a < b ? -1 : 1));
        counter.reads += Math.max(1, hits.length);
        const readTime = stamp();
        return hits.length ? hits.map(([k, d]) => ({ document: view(k, d, mask), readTime })) : [{ readTime }];
      }
      const segs = segsOf(rest);
      allow(uid, segs);
      if (segs.length === 3 && method === 'GET') {
        // список коллекции: по id, постранично
        const pre = segs.join('/') + '/';
        const all = [...docs.keys()].filter((k) => k.startsWith(pre) && !k.slice(pre.length).includes('/')).sort();
        const size = Math.min(Math.max(Number(query.get('pageSize')) || 100, 1), 300);
        const from = Number(query.get('pageToken') || 0) || 0;
        const page = all.slice(from, from + size);
        const mask = query.getAll('mask.fieldPaths');
        counter.reads += Math.max(1, page.length);
        return { documents: page.map((k) => view(k, docs.get(k), mask.length ? mask : null)), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) };
      }
      if (segs.length !== 4) throw fsErr(400, 'INVALID_ARGUMENT', 'стенд знает только users/{uid}/{коллекция}/{документ}');
      const key = segs.join('/');
      if (method === 'GET') {
        counter.reads++;
        const d = docs.get(key);
        if (!d) throw fsErr(404, 'NOT_FOUND', `Document "${nameOf(key)}" not found.`);
        return view(key, d, query.getAll('mask.fieldPaths').length ? query.getAll('mask.fieldPaths') : null);
      }
      if (method === 'PATCH') {
        const fields = fieldsOk(body?.fields);
        check(key, preFromQuery(query));
        const t = stamp();
        const d = { fields, createTime: docs.get(key)?.createTime ?? t, updateTime: t };
        docs.set(key, d);
        return view(key, d, null);
      }
      if (method === 'DELETE') {
        check(key, preFromQuery(query));
        docs.delete(key);
        return {};
      }
      throw fsErr(404, 'NOT_FOUND', 'Not Found');
    },
  };

  if (doSeed) {
    for (const u of STAND_USERS) {
      if (u.connected) {
        api.put(u.uid, 'vychitka', '.вычитка/читатель.json', JSON.stringify({ имя: u.name }, null, 2) + '\n');
        api.put(u.uid, 'vychitka', 'статьи/Можно ли проклинать грешника.md', DEMO_ARTICLE);
        api.put(u.uid, 'vychitka', 'AGENTS.md', '# Вычитка (стенд)\n\nКоманды — node вычитка.mjs без слов.\n');
        for (const [rel, text] of Object.entries(DEMO_LAYERS)) api.put(u.uid, 'vychitka', rel, text);
        api.put(u.uid, 'vychitka', DEMO_OTHER, DEMO_NOTE); // статья другой читательницы: только читать
      }
      api.put(u.uid, 'zametki', 'О намерении.md', DEMO_NOTE);
      api.put(u.uid, 'zametki', 'Входящие/Первая заметка.md', '# Первая заметка\n\nПроба личной базы.\n');
    }
  }
  return api;
}

// ── Сервер ─────────────────────────────────────────────────────────────────────────────────────

const ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const FS_PATH = /^\/v1\/projects\/([^/]+)\/databases\/(?:\(default\)|%28default%29)\/documents(.*)$/;

/** Запустить стенд над папкой. port 0 — любой свободный. Возвращает { server, port, url, close, firestore }.
 *  firestore — подделка Firestore (в памяти, с демо-учётными записями STAND_USERS). */
export function startStand({ dir, port = 8787, token = 'test', firestore: fsOpts = {} }) {
  const root = resolve(dir);
  if (!existsSync(root)) throw new Error(`нет папки: ${root}`);
  const git = gitState(root);
  const fs = firestoreState(fsOpts);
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
        const h = { 'access-control-allow-methods': 'GET, PUT, DELETE, POST, PATCH, OPTIONS', 'access-control-allow-headers': 'Authorization, Content-Type, Accept, X-GitHub-Api-Version', 'access-control-max-age': '600' };
        if (origin && ORIGIN.test(origin)) {
          h['access-control-allow-origin'] = origin;
          h.vary = 'Origin';
        }
        res.writeHead(204, h);
        return res.end();
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      // вход (securetoken) и Firestore — свои пути, свой вход и свои ответы об ошибках
      const fsm = url.pathname.match(FS_PATH);
      if (fsm || (url.pathname === '/v1/token' && req.method === 'POST')) {
        const sendFs = (e) => {
          if (e instanceof HttpError) {
            const code = e.fsCode ?? (e.status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT');
            // ошибка входа у securetoken — в поле message (как у Google: INVALID_REFRESH_TOKEN)
            return send(e.status, { error: { code: e.status, message: e.message, status: code } });
          }
          send(500, { error: { code: 500, message: String(e?.message || e), status: 'INTERNAL' } });
        };
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('error', () => {});
        req.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!fsm) return send(200, fs.token(raw));
            let body = {};
            if (raw) {
              try {
                body = JSON.parse(raw);
              } catch {
                throw fsErr(400, 'INVALID_ARGUMENT', 'Invalid JSON payload received.');
              }
            }
            const uid = fs.whoIs(req.headers.authorization);
            // путь — сырой (без раскрытия %XX): части раскрываются по одной
            const rawPath = req.url.split('?')[0].match(FS_PATH)[2];
            send(200, fs.handle(req.method, fsm[1], rawPath, url.searchParams, body, uid));
          } catch (e) {
            sendFs(e);
          }
        });
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });
      const m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/(git\/trees|git\/commits|git\/refs?|contents)(?:\/(.*))?$/);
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
          if (kind !== 'contents') {
            let ref = '';
            try {
              ref = decodeURIComponent(rest);
            } catch {
              throw new HttpError(400, 'Bad path encoding');
            }
            if (kind === 'git/trees' && req.method === 'GET' && ref) return send(200, git.getTree(ref));
            if (kind === 'git/trees' && req.method === 'POST' && !ref) return send(201, git.postTree(body));
            if (kind === 'git/commits' && req.method === 'GET' && ref) return send(200, git.getCommit(ref));
            if (kind === 'git/commits' && req.method === 'POST' && !ref) return send(201, git.postCommit(body));
            const branch = ref.startsWith('heads/') ? ref.slice(6) : null;
            if ((kind === 'git/ref' || kind === 'git/refs') && req.method === 'GET' && branch) return send(200, git.getRef(branch));
            if (kind === 'git/refs' && req.method === 'PATCH' && branch) return send(200, git.patchRef(branch, body));
            throw new HttpError(404, 'Not Found');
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
      ok({ server, port: p, url: `http://127.0.0.1:${p}`, firestore: fs, close: () => new Promise((r) => (server.close(r), server.closeAllConnections?.())) });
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
  console.log(
    `Стенд GitHub API: ${s.url}  (папка ${resolve(dir)}, ключ «Bearer ${token}»)\nВ странице: репозиторий any/any, адрес API ${s.url}.\n` +
      `Firestore и вход (в памяти): страница ?api=${s.url} → «Тестовый вход (стенд)» (${STAND_USERS[0].name}, подключена; ?rt=${STAND_USERS[1].rt} — ${STAND_USERS[1].name}, не подключена).\n` +
      `Помощник: VYCHITKA_FIRESTORE=${s.url} node вычитка.mjs войти <код со страницы>. Остановить — Ctrl+C.`,
  );
}
