#!/usr/bin/env node
// Вычитка статьи в «Базе» — сторона Claude (вместо артефакта «Редактура»). Замечания автора
// лежат в самом файле статьи (`{>>…<<}` после абзаца, блок `%%замечания`), ответы пишутся туда же
// (src/lib/kb/remarks.ts). Запуск: `zametki вычитка …` (~/projects/apps/zametki/zametki).
//
//   zametki вычитка <файл.md>                 замечания, которые ждут Claude (открытые), с местом и перепиской
//   zametki вычитка все <файл.md>             все замечания с состоянием
//   zametki вычитка начать <файл.md>          взять статью в работу: снимок «до», полоска «Claude работает»
//                                             в окне, открытые замечания и что автор изменил сам с прошлого круга
//   zametki вычитка ответ <файл.md> <ключ> сделано|вопрос|не-принято "текст"
//   zametki вычитка причина <файл.md> <место> "приём — что изменено"
//                                             пояснение к правке слоя, сделанной без замечания автора:
//                                             у абзаца встаёт карточка «учтено» (место — номер строки или
//                                             первые слова абзаца)
//   zametki вычитка автору <файл.md> <место> "текст"
//                                             замечание автору к абзацу (`Автору · текст`): ИИ его не
//                                             выполняет, автор видит у себя (место — как у «причина»)
//   zametki вычитка готово <файл.md>          закончить круг: снимок «после», полоску убрать
//   zametki вычитка бросить <файл.md>         снять полоску без снимка (передумал править)
//
// Замечание автору (`Автору · …`, src/lib/kb/remarks.ts, forAuthor) пишет читательница: в общей папке и
// папке вычитки (у её ИИ) его нет в списке «ждут», ответить на него нельзя; в обычном файле (у автора)
// оно в списке, как любое, с пометкой «(читательница — автору)».
//
// Ключ замечания — как в списке (например k3f2a) или его номер. Снимки и замок —
// ~/.local/share/zametki/вычитка/<хеш пути>/ (до.md, после.md, lock, путь.txt): по ним окно красит
// абзацы, исправленные Claude, и показывает «как было».
//
// Общая папка (вычитка в браузере, docs/ВЫЧИТКА-ВЕБ.md): статья лежит в папке, у которой выше есть
// `.вычитка/хранилище.json`. Снимки — `<корень>/.вычитка/снимки/<путь статьи без .md>/` (до.md,
// после.md, замок), а «начать», «готово», «бросить» сами делают git pull / commit / push только своих
// файлов. Ключ `--без-git` (или VYCHITKA_BEZ_GIT=1) — без git: для стенда и тестов. Файл вне общей
// папки работает как раньше. Для общей папки скрипт собирается в один файл: npm run vychitka:cli.
//
// Папка вычитки под учётной записью Google (docs/ВЫЧИТКА-FIREBASE.md): выше статьи есть
// `.вычитка/firebase.json`. Папка — зеркало коллекции users/{uid}/vychitka в Firestore, без git:
//   войти <код> [папка]      код со страницы («Подключить помощника»): вход — в ~/.config/vychitka/вход.json
//                            (права 600), папка — скачать всю вычитку (по умолчанию текущая)
//   обновить [папка]         подтянуть всё, что изменилось на сервере
//   отправить <файл>         отправить один файл (слой, вопрос)
// а «начать», «готово», «бросить» сами подтягивают и отправляют только свои файлы (статья, её снимки,
// вопросы по ней). Встречную правку не затирают: сообщают, кладут чужой вариант в `.вычитка/встречные/`
// и останавливаются; свели правки — та же команда с ключом `--поверх`. Адреса Firestore и службы входа
// подменяются переменными VYCHITKA_FIRESTORE и VYCHITKA_SECURETOKEN (стенд), папка входа — VYCHITKA_CONFIG.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { apply, authorWords, buildInner, forAuthor, generalRange, LAYER_NOTE, parseRemarks, remarkWith, replyRemark, STATUS_LABEL, toAuthor } from '../src/lib/kb/remarks.ts';
import { diffBlocks } from '../src/lib/kb/blocks.ts';
import { FIRESTORE_API, SECURETOKEN_API, FirestoreRest, readCode, refreshIdToken } from '../src/vychitka/firestoreRest.ts';
import { StoreConflict, cleanPath } from '../src/vychitka/store.ts';

const HOME = process.env.ZAMETKI_REVIEW || join(homedir(), '.local/share/zametki/вычитка');
/** Как называть программу в подсказках: при сборке в один файл подставляется `node вычитка.mjs`. */
// eslint-disable-next-line no-undef
const PROG = typeof __VYCHITKA_PROG__ === 'undefined' ? 'zametki вычитка' : __VYCHITKA_PROG__;
const LOCK_TTL = 30 * 60 * 1000; // замок старше получаса не считается
/** Начало слов замечания-пояснения правки слоя: «Правка слоя · приём» (docs/ВЫЧИТКА-ВЕБ.md). */
const LAYER = LAYER_NOTE;

const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
const fileOf = (p) => {
  if (!p) fail('нужен путь к файлу .md');
  const full = resolve(p);
  if (!existsSync(full)) fail(`нет файла: ${full}`);
  return realpathSync(full);
};
/** Папка снимков статьи — по её полному пути (то же считает окно: baza.py). */
const dirOf = (file) => join(HOME, createHash('sha1').update(file).digest('hex').slice(0, 16));
const read = (f) => readFileSync(f, 'utf8');

// ── Общая папка ────────────────────────────────────────────────────────────────────────────────

/** Ошибка, после которой надо откатить начатое (а не просто выйти). */
class Oops extends Error {}

/** Корень общей папки: первая папка вверх от файла, где есть `.вычитка/хранилище.json`. */
function findShared(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const marker = join(dir, '.вычитка', 'хранилище.json');
    if (existsSync(marker)) return { root: dir, marker };
    if (dirname(dir) === dir) return null;
  }
}

// ── Папка вычитки под учётной записью Google (Firestore) ───────────────────────────────────────

const FB_MARK = ['.вычитка', 'firebase.json'];
const FB_STATE = ['.вычитка', 'сверка.json'];
const FB_OTHER = '.вычитка/встречные';
const FB_ARTICLES = 'статьи';
/** Вопросы автору по статье: `<папка>/<статья без .md>.md`. */
const FB_QUESTIONS = 'вопросы-автору';
/** Эти файлы ведёт только мост автора: берутся с сервера как есть и не отправляются. */
const FB_READONLY = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'README.md', 'вычитка.mjs', 'проверить.mjs', '.вычитка/читатель.json']);
/** Только на этом компьютере: не скачиваются и не отправляются. */
const fbLocalOnly = (rel) => rel === '.вычитка/firebase.json' || rel === '.вычитка/сверка.json' || rel === FB_OTHER || rel.startsWith(FB_OTHER + '/') || rel.startsWith('чужие/');
const confDir = () => process.env.VYCHITKA_CONFIG || join(homedir(), '.config', 'vychitka');
const fsApi = () => process.env.VYCHITKA_FIRESTORE || FIRESTORE_API;
const stApi = () => process.env.VYCHITKA_SECURETOKEN || process.env.VYCHITKA_FIRESTORE || SECURETOKEN_API;
const sha = (buf) => createHash('sha1').update(buf).digest('hex');
const absIn = (root, rel) => join(root, ...rel.split('/'));
const hashAt = (abs) => (existsSync(abs) ? sha(readFileSync(abs)) : null);
/** Записать через временный файл (обрыв посреди записи не оставит половину). */
function writeSafe(abs, data, mode) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${createHash('sha1').update(abs).digest('hex').slice(0, 8)}.tmp`);
  writeFileSync(tmp, data, mode ? { mode } : undefined);
  renameSync(tmp, abs);
  if (mode) chmodSync(abs, mode);
}

/** Встречная правка: чужое не затёрто, своё не отправлено. Выход с кодом 3. */
class FbConflict extends Error {
  constructor(paths, pulled) {
    const list = paths.map((p) => `  ${p}  (их вариант: ${FB_OTHER}/${p})`).join('\n');
    super(
      pulled
        ? `Встречная правка: эти файлы изменили и здесь, и на сервере — ничего не начато, ваши файлы не тронуты:\n${list}\nСведите правки в своём файле (их вариант сохранён рядом) и повторите команду с ключом --поверх.`
        : `Встречная правка: на сервере успели изменить — ничего не отправлено, ваши файлы не тронуты:\n${list}\nСведите правки в своём файле (их вариант сохранён рядом) и повторите команду с ключом --поверх: она отправит поверх именно того варианта, который вы видели.`,
    );
    this.paths = paths;
  }
}

/** Корень папки вычитки (Firebase): первая папка вверх, где есть `.вычитка/firebase.json`. */
function findFirebase(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const marker = join(dir, ...FB_MARK);
    if (existsSync(marker)) {
      let cfg;
      try {
        cfg = JSON.parse(readFileSync(marker, 'utf8'));
      } catch (e) {
        fail(`Не разобрать ${marker}: ${e.message}`);
      }
      if (typeof cfg?.uid !== 'string' || typeof cfg?.project !== 'string') fail(`В ${marker} нет uid и project — войдите заново: ${PROG} войти <код>`);
      return { root: dir, cfg: { uid: cfg.uid, project: cfg.project } };
    }
    if (dirname(dir) === dir) return null;
  }
}

const loginsFile = () => join(confDir(), 'вход.json');
function loadLogins() {
  try {
    const j = JSON.parse(readFileSync(loginsFile(), 'utf8'));
    return j && typeof j.входы === 'object' && j.входы ? j : { версия: 1, входы: {} };
  } catch {
    return { версия: 1, входы: {} };
  }
}
function saveLogin(uid, entry) {
  mkdirSync(confDir(), { recursive: true, mode: 0o700 });
  const all = loadLogins();
  all.входы[uid] = entry;
  writeSafe(loginsFile(), JSON.stringify(all, null, 2) + '\n', 0o600);
}

/** Клиент Firestore от имени читателя этой папки (вход — из вход.json). */
function fbClient(cfg) {
  const login = loadLogins().входы[cfg.uid];
  if (!login || login.project !== cfg.project || !login.rt) {
    throw new Error(`На этом компьютере нет входа для этой папки вычитки. Возьмите код на странице вычитки («Подключить помощника») и выполните: ${PROG} войти <код>`);
  }
  let rt = login.rt;
  let cur = null;
  const token = async (force) => {
    if (!force && cur && cur.expiresAt - Date.now() > 5 * 60 * 1000) return cur.idToken;
    cur = await refreshIdToken({ api: stApi(), apiKey: login.apiKey, refreshToken: rt });
    if (cur.uid && cur.uid !== cfg.uid) throw new Error('Вход на этом компьютере — от другой учётной записи. Войдите заново кодом со своей страницы вычитки.');
    if (cur.refreshToken !== rt) {
      rt = cur.refreshToken;
      saveLogin(cfg.uid, { ...login, rt });
    }
    return cur.idToken;
  };
  return new FirestoreRest({ api: fsApi(), project: cfg.project, token });
}

function loadState(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, ...FB_STATE), 'utf8'));
    if (j && typeof j.файлы === 'object' && j.файлы) return j;
  } catch {
    /* нет — первая сверка */
  }
  return { версия: 1, файлы: {} };
}
const saveState = (root, st) => writeSafe(join(root, ...FB_STATE), JSON.stringify(st, null, 1) + '\n');
const saveOther = (root, rel, text) => writeSafe(absIn(root, `${FB_OTHER}/${rel}`), text);

/** Путь с сервера, годный для диска (и на Windows); иначе null — такой файл пропускается. */
function diskRel(p) {
  try {
    const c = cleanPath(p);
    if (/[<>:"|?*\x00-\x1f]/.test(c) || c.split('/').some((x) => /[. ]$/.test(x))) return null;
    return c;
  } catch {
    return null;
  }
}

/** Подтянуть с сервера: only — только эти пути (batchGet), иначе всё (полный список с маской и
 *  тексты только изменённых — беречь чтения). Свой нетронутый файл заменяется, изменённый и здесь,
 *  и там — встречная правка (их вариант — в .вычитка/встречные/). */
async function fbPull(root, cfg, rest, only) {
  const coll = `users/${cfg.uid}/vychitka`;
  const st = loadState(root);
  let remote;
  if (only) remote = await rest.batchGet(coll, only);
  else {
    const list = await rest.list(coll, ['path']);
    const need = list.filter((f) => st.файлы[f.path]?.v !== f.version && !fbLocalOnly(f.path)).map((f) => f.path);
    const full = need.length ? await rest.batchGet(coll, need) : new Map();
    remote = new Map(list.map((f) => [f.path, full.get(f.path) ?? f]));
  }
  const rep = { got: [], removed: [], kept: [], conflicts: [], skipped: [] };
  for (const [rel, f] of remote) {
    if (fbLocalOnly(rel)) continue;
    if (diskRel(rel) !== rel) {
      rep.skipped.push(rel);
      continue;
    }
    const s = st.файлы[rel];
    if (s?.v === f.version || f.text === undefined) continue; // на сервере не менялся
    const abs = absIn(root, rel);
    const local = hashAt(abs);
    const h = sha(Buffer.from(f.text, 'utf8'));
    if (local !== null && local !== h && !(s?.v && local === s.h) && !FB_READONLY.has(rel)) {
      saveOther(root, rel, f.text);
      st.файлы[rel] = { ...(s ?? {}), seen: f.version };
      rep.conflicts.push(rel);
      continue;
    }
    if (local !== h) writeSafe(abs, f.text);
    st.файлы[rel] = { v: f.version, h };
    rep.got.push(rel);
  }
  // убранное на сервере: нетронутое здесь — убрать, изменённое — оставить (станет своим новым файлом)
  for (const rel of only ?? Object.keys(st.файлы)) {
    const s = st.файлы[rel];
    if (!s || remote.has(rel)) continue;
    if (!s.v) {
      if (s.seen) st.файлы[rel] = { ...s, seen: '' };
      continue;
    }
    const abs = absIn(root, rel);
    const local = hashAt(abs);
    if (local === null || local === s.h) {
      rmSync(abs, { force: true });
      rep.removed.push(rel);
    } else rep.kept.push(rel);
    delete st.файлы[rel];
  }
  saveState(root, st);
  return rep;
}

/** Отправить свои файлы одной атомарной записью (всё или ничего). Неизменённое с прошлой сверки не
 *  отправляется; нет файла здесь, а на сервере есть — удаляется. over — поверх встречного варианта,
 *  который видели (`seen`), а не прежней версии. Встречная правка — FbConflict. */
async function fbPush(root, cfg, rest, rels, over = false) {
  const coll = `users/${cfg.uid}/vychitka`;
  const st = loadState(root);
  const writes = [];
  const plan = [];
  for (const rel of rels) {
    if (FB_READONLY.has(rel) || fbLocalOnly(rel)) throw new Error(`«${rel}» отправлять нельзя: этот файл ведёт автор (или он только для этого компьютера).`);
    const s = st.файлы[rel];
    const useSeen = over && s && 'seen' in s;
    const pre = useSeen ? (s.seen ? { updateTime: s.seen } : { exists: false }) : s?.v ? { updateTime: s.v } : { exists: false };
    const abs = absIn(root, rel);
    if (existsSync(abs)) {
      const buf = readFileSync(abs);
      const h = sha(buf);
      if (!useSeen && s?.v && s.h === h) continue; // не менялся
      writes.push({ op: 'put', path: rel, text: buf.toString('utf8'), mtime: Date.now(), by: 'помощник', pre });
      plan.push({ rel, h });
    } else if ('updateTime' in pre) {
      writes.push({ op: 'delete', path: rel, pre });
      plan.push({ rel, h: null });
    } else if (s) delete st.файлы[rel]; // нет ни здесь, ни там
  }
  if (!writes.length) {
    saveState(root, st);
    return [];
  }
  let versions;
  try {
    versions = await rest.commit(coll, writes);
  } catch (e) {
    if (!(e instanceof StoreConflict)) throw e;
    // какие именно: сверить с сервером, их вариант — рядом
    const now = await rest.batchGet(coll, plan.map((x) => x.rel));
    const clash = [];
    for (const w of writes) {
      const f = now.get(w.path);
      const want = 'updateTime' in w.pre ? w.pre.updateTime : null;
      if ((f?.version ?? null) === want) continue;
      clash.push(w.path);
      if (f?.text !== undefined) saveOther(root, w.path, f.text);
      st.файлы[w.path] = { ...(st.файлы[w.path] ?? {}), seen: f?.version ?? '' };
    }
    saveState(root, st);
    throw new FbConflict(clash.length ? clash : plan.map((x) => x.rel), false);
  }
  plan.forEach((x, i) => {
    if (x.h === null) delete st.файлы[x.rel];
    else st.файлы[x.rel] = { v: versions[i], h: x.h };
  });
  saveState(root, st);
  return plan.map((x) => x.rel);
}

/** Ошибка Firebase-команды → понятное сообщение и выход (встречная правка — код 3); перед ним — откат. */
async function fbGuard(undo, fn) {
  try {
    return await fn();
  } catch (e) {
    try {
      undo?.();
    } catch {
      /* откат — по возможности */
    }
    if (e instanceof FbConflict) {
      console.error(e.message);
      process.exit(3);
    }
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** Свои файлы статьи в папке вычитки: статья, снимки, вопросы по ней. */
const fbOwn = (ctx) => [ctx.articleRel, `${ctx.snapRel}/до.md`, `${ctx.snapRel}/после.md`, `${ctx.snapRel}/замок`, ctx.questionsRel];

const say = (rep) =>
  [
    rep.got.length ? `получено ${rep.got.length}` : '',
    rep.removed.length ? `убрано ${rep.removed.length}` : '',
    rep.kept.length ? `убраны на сервере, но изменены здесь — оставлены: ${rep.kept.join(', ')}` : '',
    rep.skipped.length ? `пропущены (имя не годится для диска): ${rep.skipped.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ') || 'всё и так свежее';

/** Где что лежит для файла: общая папка (снимки в `.вычитка/снимки/…`) или прежний путь хозяина. */
function contextOf(file) {
  const fb = findFirebase(dirname(file));
  if (fb) {
    const artDir = join(fb.root, FB_ARTICLES);
    const inside = relative(existsSync(artDir) ? realpathSync(artDir) : artDir, file);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) fail(`Статья лежит в папке вычитки (${fb.root}), но не в папке «${FB_ARTICLES}»: ${file}`);
    const rel = inside.split(sep).join('/');
    const name = rel.replace(/\.md$/i, '');
    const snapRel = ['.вычитка', 'снимки', ...name.split('/')].join('/');
    return {
      shared: true,
      fb: true,
      root: fb.root,
      cfg: fb.cfg,
      name,
      dir: join(fb.root, ...snapRel.split('/')),
      snapRel,
      articleRel: `${FB_ARTICLES}/${rel}`,
      questionsRel: `${FB_QUESTIONS}/${name}.md`,
      lock: 'замок',
    };
  }
  const found = findShared(file);
  if (!found) return { shared: false, dir: dirOf(file), lock: 'lock' };
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(found.marker, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    fail(`Не разобрать ${found.marker}: ${e.message}`);
  }
  const folder = String(cfg?.статьи ?? 'статьи');
  if (!folder || isAbsolute(folder) || folder.split(/[\\/]/).includes('..')) fail(`В ${found.marker} поле «статьи» должно быть именем папки внутри общей папки, а там: «${folder}».`);
  const artDir = join(found.root, folder);
  const inside = relative(existsSync(artDir) ? realpathSync(artDir) : artDir, file);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
    fail(`Статья лежит в общей папке (${found.root}), но не в папке «${folder}»: ${file}\nСтатьи вычитки — только внутри «${folder}»; перенесите файл туда.`);
  }
  const name = inside.split(sep).join('/').replace(/\.md$/i, '');
  const snapRel = ['.вычитка', 'снимки', ...name.split('/')].join('/');
  return {
    shared: true,
    root: found.root,
    name,
    dir: join(found.root, ...snapRel.split('/')),
    snapRel,
    articleRel: `${folder}/${inside.split(sep).join('/')}`,
    lock: 'замок',
  };
}

/** Файл статьи: в общей папке — с переводом строк и меткой BOM, как у владельца файла (Windows). */
function load(file, ctx) {
  const raw = read(file);
  if (!ctx.shared) return { raw, text: raw, enc: null };
  const bom = raw.startsWith('\uFEFF');
  const t = bom ? raw.slice(1) : raw;
  // CRLF — только когда им кончается каждая строка: смешанный файл не трогаем
  const crlf = /\r\n/.test(t) && !/(^|[^\r])\n/.test(t);
  return { raw, text: crlf ? t.replace(/\r\n/g, '\n') : t, enc: { bom, crlf } };
}
/** Обратно в вид файла. */
const dump = (text, enc) => (enc ? (enc.bom ? '\uFEFF' : '') + (enc.crlf ? text.replace(/\n/g, '\r\n') : text) : text);

const lockFresh = (f) => existsSync(f) && Date.now() - Number(read(f).trim()) < LOCK_TTL;
const noGitFlag = () => /^(1|true|да|yes)$/i.test(process.env.VYCHITKA_BEZ_GIT || '');

/** Запустить git в корне общей папки. */
function git(root, ...args) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 120000,
    windowsHide: true,
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new Oops('Не нашёл программу git: её нет в PATH. Установите git и повторите.');
    throw new Oops(`git ${args[0]}: ${r.error.message}`);
  }
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const must = (r, what) => {
  if (!r.ok) throw new Oops(`${what}${r.err || r.out ? `:\n${r.err || r.out}` : ''}`);
  return r.out;
};

/** Репозиторий на месте, есть удалённый и хотя бы один коммит. */
function gitReady(ctx) {
  const inside = git(ctx.root, 'rev-parse', '--is-inside-work-tree');
  if (!inside.ok || inside.out !== 'true') throw new Oops(`Общая папка ${ctx.root} — не репозиторий git (нет .git). Склонируйте её командой git clone или запустите с ключом --без-git.`);
  if (!must(git(ctx.root, 'remote'), 'git remote не сработал')) throw new Oops(`У репозитория ${ctx.root} нет удалённого адреса (git remote пуст) — отправлять некуда. Подключите его или запустите с ключом --без-git.`);
  if (!git(ctx.root, 'rev-parse', '--verify', '-q', 'HEAD').ok) throw new Oops('В репозитории нет ни одного коммита.');
}
function gitPull(ctx) {
  const r = git(ctx.root, 'pull', '--ff-only');
  if (!r.ok) {
    const diverged = /fast-forward|diverg|not possible|разошл/i.test(r.err);
    throw new Oops(
      `Не удалось подтянуть чужие правки (git pull --ff-only)${diverged ? ': у вас есть свои неотправленные коммиты или история разошлась' : ''}.\n${r.err || r.out}\nРазберитесь с папкой (git status) и повторите; ничего не начато.`,
    );
  }
}
/** Какие из путей есть на диске или уже в git (иначе git add ругается на пустое имя). */
const known = (ctx, paths) => paths.filter((p) => existsSync(join(ctx.root, ...p.split('/'))) || git(ctx.root, 'ls-files', '--error-unmatch', '--', p).ok);
/** Закоммитить только эти пути и отправить. Возвращает true, если коммит сделан. */
function gitSave(ctx, paths, message) {
  const list = known(ctx, paths);
  if (list.length) must(git(ctx.root, 'add', '--', ...list), 'git add не сработал');
  let committed = false;
  if (list.length && !git(ctx.root, 'diff', '--cached', '--quiet', '--', ...list).ok) {
    must(git(ctx.root, 'commit', '-q', '-m', message, '--only', '--', ...list), 'git commit не сработал (если просит имя и почту — git config user.name / user.email)');
    committed = true;
  }
  return committed;
}
function gitPush(ctx, committed) {
  // ничего нового и ничего неотправленного — не трогаем сеть
  const ahead = git(ctx.root, 'rev-list', '--count', '@{u}..HEAD');
  if (!committed && ahead.ok && ahead.out === '0') return;
  let r = git(ctx.root, 'push');
  if (!r.ok) {
    // пока шёл круг, в общую папку что-то легло (другая статья) — подтянуть своё поверх и повторить
    const re = git(ctx.root, 'pull', '--rebase', '--autostash');
    if (!re.ok) {
      git(ctx.root, 'rebase', '--abort');
      throw new Oops(`Не удалось отправить (git push):\n${r.err || r.out}\nИ подтянуть чужие правки тоже не вышло:\n${re.err || re.out}`);
    }
    r = git(ctx.root, 'push');
    if (!r.ok) throw new Oops(`Не удалось отправить (git push):\n${r.err || r.out}`);
  }
}
/** Убрать пустые папки снимков вверх до `.вычитка/снимки`. */
function pruneSnap(ctx) {
  const stop = join(ctx.root, '.вычитка', 'снимки');
  for (let d = ctx.dir; d.startsWith(stop + sep); d = dirname(d)) {
    try {
      rmdirSync(d);
    } catch {
      return;
    }
  }
}
/** Заголовок файла (frontmatter) — отдельно: места замечаний считаются по тексту без него, как в окне. */
function split(text) {
  const m = text.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  return m ? [m[0], text.slice(m[0].length)] : ['', text];
}
/** Короткий ключ замечания: не зависит от номера (номера сдвигаются, когда автор добавляет свои). */
const keyOf = (r) => 'k' + createHash('sha1').update(`${r.kind}|${r.phrase ?? ''}|${r.text}`).digest('hex').slice(0, 4);
const lineOf = (text, pos) => text.slice(0, pos).split('\n').length;
const short = (s, n = 160) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

/** Замечание не для этого ИИ: у читательницы (общая папка, папка вычитки) — замечание автору. */
const notMine = (r, ctx) => !!ctx.shared && forAuthor(r);

function show(file, onlyOpen, ctx = { shared: false }) {
  const [front, body] = split(load(file, ctx).text);
  const off = front.split('\n').length - 1;
  const all = parseRemarks(body);
  const ours = all.filter((r) => !notMine(r, ctx));
  const list = onlyOpen ? ours.filter((r) => r.status === 'open') : all;
  if (!list.length) {
    console.log(onlyOpen ? 'Открытых замечаний нет.' : 'Замечаний нет.');
  }
  for (const r of list) {
    const where =
      r.kind === 'gen'
        ? r.gone
          ? `к удалённому абзацу «${r.gone}»`
          : 'общее, ко всему тексту'
        : `строка ${lineOf(body, r.anchorAt ?? r.from) + off}: «${short(r.anchor ?? '', 120)}»`;
    const to = forAuthor(r) ? (ctx.shared ? ' · автору — ИИ не выполняет' : ' · (читательница — автору)') : '';
    console.log(`── ${keyOf(r)} · №${r.n} · ${STATUS_LABEL[r.status]}${to} · ${where}`);
    if (r.phrase) console.log(`К словам: «${r.phrase}»`);
    console.log(`Замечание: ${r.text}`);
    for (const m of r.thread) console.log(`  ${m.mark} ${m.by === 'claude' ? 'Claude' : 'автор'}: ${m.text}`);
  }
  if (onlyOpen) {
    const ask = ours.filter((r) => r.status === 'ask').length;
    const done = ours.filter((r) => r.status === 'done' || r.status === 'no').length;
    if (ask || done) console.log(`\nЖдут автора: вопросов — ${ask}, учтённых и «не принято» (ещё не приняты) — ${done}.`);
    const toAu = all.length - ours.length;
    if (toAu) console.log(`Замечаний автору — ${toAu}: их решает автор, ИИ их не выполняет и не отвечает на них (видны в «${PROG} все …»).`);
  }
  return list.length;
}

function authorChanges(file, ctx) {
  const after = join(ctx.dir, 'после.md');
  if (!existsSync(after)) return;
  const d = diffBlocks(split(load(after, ctx).text)[1], split(load(file, ctx).text)[1]);
  const lines = [];
  d.now.forEach((b) => {
    if (b.kind === 'changed') lines.push(`  ✎ переписал: «${short(b.was, 90)}» → «${short(b.raw, 90)}»`);
    else if (b.kind === 'added') lines.push(`  ＋ добавил: «${short(b.raw, 120)}»`);
    else if (b.kind === 'moved') lines.push(`  ⇅ переставил: «${short(b.raw, 100)}»`);
  });
  for (const r of d.removed) lines.push(`  − убрал: «${short(r.raw, 120)}»`);
  console.log(`\nЧто автор изменил сам с прошлого круга (${lines.length}) — не возвращать назад:`);
  console.log(lines.length ? lines.join('\n') : '  ничего');
}

/** Строка статьи, к которой относится `<место>`: номер строки файла или первые слова абзаца. */
function placeOf(body, off, where) {
  const rows = [];
  let p = 0;
  for (const text of body.split('\n')) {
    rows.push({ text, from: p });
    p += text.length + 1;
  }
  const gen = generalRange(body);
  const isText = (r) => {
    const t = r.text.replace(/^[\s>]*/, '');
    return t && !t.startsWith('{>>') && !t.startsWith('%%') && !(gen && r.from >= gen.from && r.from < gen.to);
  };
  if (/^\d+$/.test(where)) {
    const row = rows[Number(where) - off - 1];
    if (!row || !isText(row)) fail(`В строке ${where} нет текста статьи (пустая, замечание или за пределами файла). Покажи строки: ${PROG} все <файл.md> или откройте файл.`);
    return row.from;
  }
  const key = (t) => t.replace(/\s+/g, ' ').trim();
  const words = key(where);
  const head = (r) => key(r.text.replace(/^[\s>]*(?:(?:[-*+•]|\d+[.)])\s+)?(?:#{1,6}\s+)?/, ''));
  const hit = rows.filter((r) => isText(r) && head(r).startsWith(words));
  if (!hit.length) fail(`Нет абзаца, который начинается со слов «${words}». Дайте номер строки или первые слова точнее.`);
  if (hit.length > 1) {
    fail(
      `Слова «${words}» подходят к нескольким местам — дайте номер строки или больше слов:\n` +
        hit.map((r) => `  строка ${body.slice(0, r.from).split('\n').length + off}: «${short(head(r), 90)}»`).join('\n'),
    );
  }
  return hit[0].from;
}

/** Окончание «Oops» → понятное сообщение и выход; перед ним — откат, если он нужен. */
function guard(undo, fn) {
  try {
    return fn();
  } catch (e) {
    if (!(e instanceof Oops)) throw e;
    try {
      undo?.();
    } catch {
      /* откат — по возможности */
    }
    return fail(e.message);
  }
}

const argv = process.argv.slice(2);
const noGit = argv.includes('--без-git') || noGitFlag();
const over = argv.includes('--поверх');
const ALIAS = { login: 'войти', pull: 'обновить', push: 'отправить' };
const [cmd0, ...rest] = argv.filter((a) => a !== '--без-git' && a !== '--поверх');
const cmd = ALIAS[cmd0] ?? cmd0;
if (!cmd) fail(`так: ${PROG} [все|начать|ответ|причина|автору|готово|бросить] <файл.md> …\nпапка вычитки под учётной записью: ${PROG} войти <код> | обновить | отправить <файл>`);

if (cmd === 'войти') {
  const code = guard(null, () => {
    try {
      return readCode(rest[0]);
    } catch (e) {
      throw new Oops(e.message);
    }
  });
  const dir = resolve(rest[1] ?? '.');
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, '.вычитка', 'хранилище.json'))) fail(`${dir} — общая папка с git (.вычитка/хранилище.json). Для входа по коду возьмите отдельную папку.`);
  const marker = join(dir, ...FB_MARK);
  if (existsSync(marker)) {
    const was = findFirebase(dir);
    if (was && was.root === dir && was.cfg.uid !== code.uid) fail(`В ${dir} уже лежит вычитка другой учётной записи. Войдите в другой, пустой папке.`);
  }
  await fbGuard(null, async () => {
    const tok = await refreshIdToken({ api: stApi(), apiKey: code.apiKey, refreshToken: code.rt });
    if (tok.uid && tok.uid !== code.uid) throw new Error('Код не сходится с учётной записью. Возьмите новый код на странице вычитки.');
    saveLogin(code.uid, { project: code.project, apiKey: code.apiKey, rt: tok.refreshToken, когда: new Date().toISOString() });
    const cfg = { uid: code.uid, project: code.project };
    writeSafe(marker, JSON.stringify(cfg, null, 2) + '\n');
    const rep = await fbPull(dir, cfg, fbClient(cfg), null);
    console.log(`Вход сохранён на этом компьютере (${loginsFile()}).\nПапка вычитки: ${dir} — ${say(rep)}.`);
    if (rep.conflicts.length) throw new FbConflict(rep.conflicts, true);
    console.log(`Статьи — в папке «${FB_ARTICLES}». Круг правок: ${PROG} начать "${FB_ARTICLES}/<статья>.md" … ${PROG} готово "${FB_ARTICLES}/<статья>.md"; подтянуть всё — ${PROG} обновить.`);
  });
} else if (cmd === 'обновить') {
  const fb = findFirebase(resolve(rest[0] ?? '.'));
  if (!fb) fail(`Здесь нет папки вычитки (.вычитка/firebase.json). Сначала: ${PROG} войти <код> — в папке, где будет вычитка.`);
  await fbGuard(null, async () => {
    const rep = await fbPull(fb.root, fb.cfg, fbClient(fb.cfg), null);
    console.log(`Папка вычитки ${fb.root}: ${say(rep)}.`);
    if (rep.conflicts.length) throw new FbConflict(rep.conflicts, true);
  });
} else if (cmd === 'отправить') {
  const file = fileOf(rest[0]);
  const fb = findFirebase(dirname(file));
  if (!fb) fail(`Файл не в папке вычитки (нет .вычитка/firebase.json выше): ${file}`);
  const rel = relative(fb.root, file).split(sep).join('/');
  await fbGuard(null, async () => {
    const sent = await fbPush(fb.root, fb.cfg, fbClient(fb.cfg), [rel], over);
    console.log(sent.length ? `Отправлено: ${rel}` : `Не менялся с прошлой сверки — отправлять нечего: ${rel}`);
  });
} else if (cmd === 'все') {
  const file = fileOf(rest[0]);
  show(file, false, contextOf(file));
} else if (cmd === 'начать') {
  const file = fileOf(rest[0]);
  const ctx = contextOf(file);
  if (ctx.fb) {
    const snaps = ['до.md', ctx.lock].map((n) => join(ctx.dir, n));
    const made = !existsSync(ctx.dir);
    let prev = null;
    const undo = () => {
      // как было до «начать»: ни замка, ни нового «до»
      if (prev) snaps.forEach((f, i) => (prev[i] === null ? rmSync(f, { force: true }) : writeFileSync(f, prev[i])));
      if (made) {
        rmSync(ctx.dir, { recursive: true, force: true });
        pruneSnap(ctx);
      }
    };
    await fbGuard(undo, async () => {
      const rest2 = fbClient(ctx.cfg);
      const rep = await fbPull(ctx.root, ctx.cfg, rest2, fbOwn(ctx));
      if (rep.conflicts.length) throw new FbConflict(rep.conflicts, true);
      if (!existsSync(file)) throw new Error(`Статьи уже нет на сервере (её убрали): ${file}`);
      const lock = join(ctx.dir, ctx.lock);
      if (lockFresh(lock)) throw new Error(`Статью уже правят: стоит замок (поставлен ${new Date(Number(read(lock).trim())).toLocaleString('ru-RU')}). Если это не так — «${PROG} бросить ${rest[0]}» или подождите: замок старше 30 минут не считается.`);
      prev = snaps.map((f) => (existsSync(f) ? readFileSync(f) : null));
      mkdirSync(ctx.dir, { recursive: true });
      copyFileSync(file, join(ctx.dir, 'до.md'));
      writeFileSync(lock, String(Date.now()));
      await fbPush(ctx.root, ctx.cfg, rest2, [ctx.articleRel, `${ctx.snapRel}/до.md`, `${ctx.snapRel}/замок`], over);
    });
    console.log(`В работе: ${file}\nВычитка: снимок «до» и замок отправлены; страница вычитки покажет «Claude правит», пока не будет «готово».\n`);
  } else if (!ctx.shared) {
    mkdirSync(ctx.dir, { recursive: true });
    writeFileSync(join(ctx.dir, 'путь.txt'), file);
    writeFileSync(join(ctx.dir, 'до.md'), read(file));
    writeFileSync(join(ctx.dir, ctx.lock), String(Date.now()));
    console.log(`В работе: ${file}\nВ окне «База» у статьи полоска «Claude работает» — автор не правит, пока не будет «готово».\n`);
  } else {
    const useGit = !noGit;
    const snaps = ['до.md', ctx.lock].map((n) => join(ctx.dir, n));
    const made = !existsSync(ctx.dir);
    let prev = null;
    let head = null;
    let staged = false;
    const undo = () => {
      // вернуть всё, как было до «начать»: ни замка, ни нового «до»
      if (head) git(ctx.root, 'reset', '-q', '--soft', head);
      if (staged) git(ctx.root, 'reset', '-q', 'HEAD', '--', ...known(ctx, [`${ctx.snapRel}/до.md`, `${ctx.snapRel}/замок`, ctx.articleRel]));
      if (prev) snaps.forEach((f, i) => (prev[i] === null ? rmSync(f, { force: true }) : writeFileSync(f, prev[i])));
      if (made) {
        rmSync(ctx.dir, { recursive: true, force: true });
        pruneSnap(ctx);
      }
    };
    guard(undo, () => {
      if (useGit) {
        gitReady(ctx);
        gitPull(ctx);
      }
      const lock = join(ctx.dir, ctx.lock);
      if (lockFresh(lock)) throw new Oops(`Статью уже правят: стоит замок (поставлен ${new Date(Number(read(lock).trim())).toLocaleString('ru-RU')}). Если это не так — «${PROG} бросить ${rest[0]}» или подождите: замок старше 30 минут не считается.`);
      prev = snaps.map((f) => (existsSync(f) ? readFileSync(f) : null));
      mkdirSync(ctx.dir, { recursive: true });
      copyFileSync(file, join(ctx.dir, 'до.md'));
      writeFileSync(lock, String(Date.now()));
      if (useGit) {
        head = must(git(ctx.root, 'rev-parse', 'HEAD'), 'git rev-parse не сработал');
        staged = true;
        const committed = gitSave(ctx, [ctx.articleRel, `${ctx.snapRel}/до.md`, `${ctx.snapRel}/замок`], `Вычитка: начат круг — ${ctx.name}`);
        if (!committed) head = null;
        gitPush(ctx, committed);
      }
    });
    console.log(`В работе: ${file}\nОбщая папка: снимок «до» и замок ${useGit ? 'отправлены в git' : 'записаны (без git)'}; страница вычитки покажет «Claude правит», пока не будет «готово».\n`);
  }
  show(file, true, ctx);
  authorChanges(file, ctx);
} else if (cmd === 'готово' || cmd === 'бросить') {
  const file = fileOf(rest[0]);
  const ctx = contextOf(file);
  const lock = join(ctx.dir, ctx.lock);
  if (ctx.fb) {
    if (cmd === 'готово') {
      mkdirSync(ctx.dir, { recursive: true });
      copyFileSync(file, join(ctx.dir, 'после.md'));
    } else rmSync(join(ctx.dir, 'до.md'), { force: true });
    rmSync(lock, { force: true });
    if (cmd === 'бросить') pruneSnap(ctx);
    // файлы уже в нужном виде; не отправилось — повторите ту же команду, она безопасна
    await fbGuard(null, async () => {
      const paths = [`${ctx.snapRel}/до.md`, `${ctx.snapRel}/после.md`, `${ctx.snapRel}/замок`];
      await fbPush(ctx.root, ctx.cfg, fbClient(ctx.cfg), cmd === 'готово' ? [ctx.articleRel, ...paths, ctx.questionsRel] : [`${ctx.snapRel}/до.md`, `${ctx.snapRel}/замок`], over);
    });
  } else if (!ctx.shared) {
    mkdirSync(ctx.dir, { recursive: true });
    if (cmd === 'готово') {
      writeFileSync(join(ctx.dir, 'путь.txt'), file);
      writeFileSync(join(ctx.dir, 'после.md'), read(file));
    } else rmSync(join(ctx.dir, 'до.md'), { force: true });
    rmSync(lock, { force: true });
  } else {
    if (cmd === 'готово') {
      mkdirSync(ctx.dir, { recursive: true });
      copyFileSync(file, join(ctx.dir, 'после.md'));
    } else rmSync(join(ctx.dir, 'до.md'), { force: true });
    rmSync(lock, { force: true });
    if (cmd === 'бросить') pruneSnap(ctx);
    if (!noGit) {
      // файлы уже в нужном виде; если git не вышел — повторите ту же команду, она безопасна
      guard(null, () => {
        gitReady(ctx);
        const paths = [`${ctx.snapRel}/до.md`, `${ctx.snapRel}/после.md`, `${ctx.snapRel}/замок`];
        const committed = gitSave(ctx, cmd === 'готово' ? [ctx.articleRel, ...paths] : paths, cmd === 'готово' ? `Вычитка: круг готов — ${ctx.name}` : `Вычитка: круг брошен — ${ctx.name}`);
        gitPush(ctx, committed);
      });
    }
  }
  if (cmd === 'готово') {
    const all = parseRemarks(split(load(file, ctx).text)[1]);
    const ours = all.filter((r) => !notMine(r, ctx));
    const n = (st) => ours.filter((r) => r.status === st).length;
    const toAu = all.length - ours.length;
    console.log(`Круг закончен. Замечаний: учтено ${n('done')}, вопросов ${n('ask')}, не принято ${n('no')}, осталось открытых ${n('open')}${toAu ? `; автору (их решает автор) — ${toAu}` : ''}.`);
    const sent = ctx.fb ? ' (всё отправлено)' : noGit ? '' : ' (всё отправлено в git)';
    console.log(ctx.shared ? `Исправленные абзацы на странице вычитки подсвечены${sent}; автор принимает или возвращает.` : 'Исправленные абзацы в окне подсвечены; автор принимает или возвращает.');
  } else console.log(ctx.shared ? `Замок снят, снимок «до» убран${ctx.fb ? ' (отправлено)' : noGit ? '' : ' (отправлено в git)'}.` : 'Полоска снята, снимок «до» убран.');
} else if (cmd === 'ответ') {
  const [p, key, kind, ...words] = rest;
  const file = fileOf(p);
  const ctx = contextOf(file);
  const mark = { сделано: '✓', done: '✓', вопрос: '❓', ask: '❓', уточнить: '❓', 'не-принято': '✗', no: '✗', 'не-буду': '✗' }[kind];
  const text = words.join(' ').trim();
  if (!key || !mark || !text) fail(`так: ${PROG} ответ <файл.md> <ключ> сделано|вопрос|не-принято "что сделано / что уточнить / почему нет"`);
  const { raw, text: doc, enc } = load(file, ctx);
  const [front, body] = split(doc);
  const all = parseRemarks(body);
  const hit = all.filter((r) => keyOf(r) === key || String(r.n) === key.replace(/^[№#]/, ''));
  if (hit.length !== 1) fail(hit.length ? `ключ ${key} подходит к нескольким замечаниям — возьми ключ вида kxxxx из списка` : `замечания ${key} нет (список: ${PROG} ${p})`);
  if (notMine(hit[0], ctx)) fail(`Замечание ${key} — читательницы автору («${short(authorWords(hit[0].text), 80)}»): ИИ его не выполняет и не отвечает на него, его решает автор. Отвечайте только на замечания из списка «${PROG} ${p}».`);
  const out = dump(front + apply(body, replyRemark(body, hit[0], mark, text)), enc);
  // файл мог поменяться, пока считали (автор сохранил правку) — не затирать
  if (read(file) !== raw) fail('файл изменился, пока готовился ответ, — повтори команду');
  writeFileSync(file, out);
  console.log(`${keyOf(hit[0])}: ${{ '✓': 'учтено', '❓': 'вопрос автору', '✗': 'не принято' }[mark]}`);
} else if (cmd === 'причина') {
  const [p, where, ...words] = rest;
  const file = fileOf(p);
  const ctx = contextOf(file);
  const say = words.join(' ').trim();
  const cut = say.match(/^(.+?)\s+[—–]\s+(.+)$/s) || say.match(/^(.+?)\s+-\s+(.+)$/s);
  if (!where || !cut) fail(`так: ${PROG} причина <файл.md> <место> "приём — что изменено"\nместо — номер строки или первые слова абзаца; приём — например «норализатор: слово-значок „данный“».`);
  const { raw, text: doc, enc } = load(file, ctx);
  const [front, body] = split(doc);
  const off = front.split('\n').length - 1;
  const pos = guard(null, () => placeOf(body, off, where.trim()));
  const inner = buildInner({ text: `${LAYER} ${cut[1].trim()}`, thread: [{ by: 'claude', mark: '✓', text: cut[2].trim() }] });
  let next;
  try {
    next = apply(body, remarkWith(body, pos, inner));
  } catch (e) {
    fail(`Не вышло поставить пояснение: ${e.message}`);
  }
  // проверка: появилось ровно одно новое замечание — наше, в состоянии «учтено»
  const before = parseRemarks(body);
  const now = parseRemarks(next);
  const same = (list) => list.filter((r) => r.raw === inner);
  const mine = same(now).find((r) => r.kind === 'par' && r.anchorAt !== undefined && pos >= r.anchorAt && pos <= r.anchorTo) ?? null;
  if (now.length !== before.length + 1 || same(now).length !== same(before).length + 1 || !mine || mine.status !== 'done') fail('Пояснение встало не так, как задумано, — файл не тронут. Скажите об этом хозяину программы.');
  if (read(file) !== raw) fail('файл изменился, пока готовилось пояснение, — повтори команду');
  writeFileSync(file, dump(front + next, enc));
  const line = body.slice(0, pos).split('\n').length + off;
  console.log(`${keyOf(mine)}: пояснение правки слоя (учтено) — к строке ${line}: «${short(body.slice(pos).split('\n')[0], 80)}»`);
} else if (cmd === 'автору') {
  const [p, where, ...words] = rest;
  const file = fileOf(p);
  const ctx = contextOf(file);
  const say = authorWords(words.join(' ').replace(/\s+/g, ' ').trim());
  if (!where || !say) fail(`так: ${PROG} автору <файл.md> <место> "текст замечания автору"\nместо — номер строки или первые слова абзаца. ИИ такие замечания не выполняет — их видит и решает автор.`);
  const { raw, text: doc, enc } = load(file, ctx);
  const [front, body] = split(doc);
  const off = front.split('\n').length - 1;
  const pos = guard(null, () => placeOf(body, off, where.trim()));
  const inner = buildInner({ text: toAuthor(say) });
  let next;
  try {
    next = apply(body, remarkWith(body, pos, inner));
  } catch (e) {
    fail(`Не вышло поставить замечание: ${e.message}`);
  }
  // проверка: появилось ровно одно новое замечание — наше, открытое, автору
  const before = parseRemarks(body);
  const now = parseRemarks(next);
  const same = (list) => list.filter((r) => r.raw === inner);
  const mine = same(now).find((r) => r.kind === 'par' && r.anchorAt !== undefined && pos >= r.anchorAt && pos <= r.anchorTo) ?? null;
  if (now.length !== before.length + 1 || same(now).length !== same(before).length + 1 || !mine || mine.status !== 'open' || !forAuthor(mine)) fail('Замечание встало не так, как задумано, — файл не тронут. Скажите об этом хозяину программы.');
  if (read(file) !== raw) fail('файл изменился, пока готовилось замечание, — повтори команду');
  writeFileSync(file, dump(front + next, enc));
  const line = body.slice(0, pos).split('\n').length + off;
  console.log(`${keyOf(mine)}: замечание автору — к строке ${line}: «${short(body.slice(pos).split('\n')[0], 80)}»`);
  if (ctx.fb) console.log(`Автор увидит его, когда статья уйдёт на сервер: с «готово» круга, а вне круга — ${PROG} отправить "${p}".`);
  else if (ctx.shared) console.log('Автор увидит его, когда статья уйдёт в общую папку (с «готово» круга).');
} else {
  const file = fileOf(cmd);
  show(file, true, contextOf(file));
}
