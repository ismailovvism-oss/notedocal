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
//   zametki вычитка готово <файл.md>          закончить круг: снимок «после», полоску убрать
//   zametki вычитка бросить <файл.md>         снять полоску без снимка (передумал править)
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

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { apply, buildInner, generalRange, parseRemarks, remarkWith, replyRemark, STATUS_LABEL } from '../src/lib/kb/remarks.ts';
import { diffBlocks } from '../src/lib/kb/blocks.ts';

const HOME = process.env.ZAMETKI_REVIEW || join(homedir(), '.local/share/zametki/вычитка');
/** Как называть программу в подсказках: при сборке в один файл подставляется `node вычитка.mjs`. */
// eslint-disable-next-line no-undef
const PROG = typeof __VYCHITKA_PROG__ === 'undefined' ? 'zametki вычитка' : __VYCHITKA_PROG__;
const LOCK_TTL = 30 * 60 * 1000; // замок старше получаса не считается
/** Начало слов замечания-пояснения правки слоя: «Правка слоя · приём» (docs/ВЫЧИТКА-ВЕБ.md). */
const LAYER = 'Правка слоя ·';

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

/** Где что лежит для файла: общая папка (снимки в `.вычитка/снимки/…`) или прежний путь хозяина. */
function contextOf(file) {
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

function show(file, onlyOpen, ctx = { shared: false }) {
  const [front, body] = split(load(file, ctx).text);
  const off = front.split('\n').length - 1;
  const all = parseRemarks(body);
  const list = onlyOpen ? all.filter((r) => r.status === 'open') : all;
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
    console.log(`── ${keyOf(r)} · №${r.n} · ${STATUS_LABEL[r.status]} · ${where}`);
    if (r.phrase) console.log(`К словам: «${r.phrase}»`);
    console.log(`Замечание: ${r.text}`);
    for (const m of r.thread) console.log(`  ${m.mark} ${m.by === 'claude' ? 'Claude' : 'автор'}: ${m.text}`);
  }
  if (onlyOpen) {
    const ask = all.filter((r) => r.status === 'ask').length;
    const done = all.filter((r) => r.status === 'done' || r.status === 'no').length;
    if (ask || done) console.log(`\nЖдут автора: вопросов — ${ask}, учтённых и «не принято» (ещё не приняты) — ${done}.`);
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
const [cmd, ...rest] = argv.filter((a) => a !== '--без-git');
if (!cmd) fail(`так: ${PROG} [все|начать|ответ|причина|готово|бросить] <файл.md> …`);

if (cmd === 'все') {
  const file = fileOf(rest[0]);
  show(file, false, contextOf(file));
} else if (cmd === 'начать') {
  const file = fileOf(rest[0]);
  const ctx = contextOf(file);
  if (!ctx.shared) {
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
  if (!ctx.shared) {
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
    const n = (st) => all.filter((r) => r.status === st).length;
    console.log(`Круг закончен. Замечаний: учтено ${n('done')}, вопросов ${n('ask')}, не принято ${n('no')}, осталось открытых ${n('open')}.`);
    console.log(ctx.shared ? `Исправленные абзацы на странице вычитки подсвечены${noGit ? '' : ' (всё отправлено в git)'}; автор принимает или возвращает.` : 'Исправленные абзацы в окне подсвечены; автор принимает или возвращает.');
  } else console.log(ctx.shared ? `Замок снят, снимок «до» убран${noGit ? '' : ' (отправлено в git)'}.` : 'Полоска снята, снимок «до» убран.');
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
} else {
  const file = fileOf(cmd);
  show(file, true, contextOf(file));
}
