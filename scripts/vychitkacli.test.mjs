// Тесты стороны ИИ вычитки: общая папка (снимки в .вычитка/, git), команда «причина», обычный файл
// вне общей папки (путь снимков прежний), сборка в один файл. npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRemarks } from '../src/lib/kb/remarks.ts';
import { seed } from './vychitka-stand.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'vychitka.mjs');
const BUILD = join(HERE, 'vychitka-cli-build.mjs');
const REL = 'статьи/Амина/Можно ли проклинать грешника.md';
const SNAP = '.вычитка/снимки/Амина/Можно ли проклинать грешника';

const made = [];
process.on('exit', () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'vychitka-test-'));
  made.push(d);
  return d;
};
/** Запуск команды стороны ИИ; review — куда «прежний» путь снимков (ZAMETKI_REVIEW), чтобы не трогать домашнюю папку. */
const run = (args, { script = SCRIPT, review, env = {} } = {}) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ZAMETKI_REVIEW: review ?? join(tmp(), 'home'), ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const ok = (r) => assert.equal(r.code, 0, r.err || r.out);
const body = (f) => readFileSync(f, 'utf8');
const states = (f) => parseRemarks(body(f)).map((r) => [r.text, r.status]);

/** Демо-общая папка без git и путь к статье. */
const shared = () => {
  const root = join(tmp(), 'общая');
  seed(root);
  return { root, file: join(root, ...REL.split('/')) };
};

const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Т', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Т', GIT_COMMITTER_EMAIL: 't@example.test', GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
/** «Удалённый» (bare) + два клона с демо-папкой внутри. */
const gitWorld = () => {
  const base = tmp();
  const remote = join(base, 'удалённый.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  const seedDir = join(base, 'посев');
  seed(seedDir);
  git(base, 'init', '-q', '-b', 'main', seedDir);
  git(seedDir, 'add', '.');
  git(seedDir, 'commit', '-q', '-m', 'посев');
  git(seedDir, 'push', '-q', remote, 'main');
  git(base, 'clone', '-q', remote, 'А');
  git(base, 'clone', '-q', remote, 'Б');
  const side = (d) => ({ dir: join(base, d), file: join(base, d, ...REL.split('/')) });
  return { base, remote, A: side('А'), B: side('Б') };
};
const tree = (remote) => git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n');

// ── общая папка, без git ───────────────────────────────────────────────────────────────────────

test('общая папка --без-git: начать → ответ ×2 → причина → готово; снимки на своих местах', () => {
  const { root, file } = shared();
  const home = join(tmp(), 'home');
  const original = body(file);
  ok(run(['начать', file, '--без-git'], { review: home }));
  assert.equal(body(join(root, SNAP, 'до.md')), original);
  assert.ok(Math.abs(Date.now() - Number(body(join(root, SNAP, 'замок')))) < 60000, 'в замке — время в мс');
  assert.ok(!existsSync(home), 'прежний путь снимков не тронут');

  ok(run(['ответ', file, '1', 'сделано', 'Заменил на «если он грешит»', '--без-git']));
  ok(run(['ответ', file, '3', 'вопрос', 'Оставить только сборник?', '--без-git']));
  const r = run(['причина', file, 'Проклинать конкретного', 'норализатор: слово-значок «данный» — заменил на «этот»', '--без-git']);
  ok(r);
  assert.match(r.out, /учтено/);
  ok(run(['готово', file, '--без-git']));

  assert.ok(!existsSync(join(root, SNAP, 'замок')));
  assert.equal(body(join(root, SNAP, 'после.md')), body(file));
  assert.equal(body(join(root, SNAP, 'до.md')), original);
  assert.ok(!existsSync(home), 'и после готово — ничего в прежнем месте');

  const list = parseRemarks(body(file));
  const layer = list.find((x) => x.text.startsWith('Правка слоя ·'));
  assert.ok(layer, 'пояснение правки слоя есть');
  assert.equal(layer.status, 'done');
  assert.equal(layer.text, 'Правка слоя · норализатор: слово-значок «данный»');
  assert.deepEqual(layer.thread.map((m) => [m.mark, m.text]), [['✓', 'заменил на «этот»']]);
  assert.equal(layer.anchor.startsWith('Проклинать конкретного человека нельзя.'), true);
  assert.deepEqual(list.filter((x) => x.status === 'done').length, 2);
  assert.deepEqual(list.filter((x) => x.status === 'ask').length, 1);
  assert.equal(list.filter((x) => x.status === 'open').length, 2);
});

test('«показать»: пояснение слоя не выдаётся за замечание автора, которое ждёт ИИ', () => {
  const { file } = shared();
  ok(run(['причина', file, 'Тот факт', 'антиии — убрал канцелярит', '--без-git']));
  const r = run([file, '--без-git']);
  ok(r);
  assert.ok(!r.out.includes('Правка слоя'));
  assert.match(r.out, /Открытых.*|Замечание: Тяжёлая конструкция/s);
  assert.match(r.out, /учтённых и «не принято» \(ещё не приняты\) — 1/);
  assert.match(run(['все', file, '--без-git']).out, /учтено.*\n.*Замечание: Правка слоя · антиии\n.*✓ Claude: убрал канцелярит/);
});

// ── замечание автору (`Автору · …`): ИИ читательницы его не выполняет ─────────────────────────

test('автору: ставит замечание автору к абзацу; в «ждут» его нет, ответить нельзя, «готово» его не считает открытым', () => {
  const { file } = shared();
  const r = run(['автору', file, 'Проклинать конкретного', 'тут довод непонятен, переделайте', '--без-git']);
  ok(r);
  assert.match(r.out, /замечание автору — к строке 9/);
  const au = parseRemarks(body(file)).find((x) => x.text.startsWith('Автору ·'));
  assert.ok(au, 'замечание автору есть');
  assert.deepEqual([au.kind, au.status, au.text], ['par', 'open', 'Автору · тут довод непонятен, переделайте']);
  assert.ok(au.anchor.startsWith('Проклинать конкретного человека нельзя.'));
  // и общее «Сдано» со страницы — тоже не для ИИ
  writeFileSync(file, body(file) + '\n%%замечания\n1. Автору · Сдано: всё приняла\n%%\n');

  const waits = run([file, '--без-git']);
  ok(waits);
  assert.ok(!waits.out.includes('довод непонятен') && !waits.out.includes('Сдано'), waits.out);
  assert.equal((waits.out.match(/^── /gm) ?? []).length, 4, 'ждут ИИ — четыре замечания из посева');
  assert.match(waits.out, /Замечаний автору — 2/);
  assert.match(run(['все', file, '--без-git']).out, /автору — ИИ не выполняет · строка 9: .*\nЗамечание: Автору · тут довод непонятен/);

  const was = body(file);
  const n = parseRemarks(was).find((x) => x.text.startsWith('Автору · тут')).n;
  for (const key of [String(n), 'k' + createHash('sha1').update(`par||${au.text}`).digest('hex').slice(0, 4)]) {
    const no = run(['ответ', file, key, 'сделано', 'переделал', '--без-git']);
    assert.notEqual(no.code, 0, key);
    assert.match(no.err, /читательницы автору.*ИИ его не выполняет/s);
  }
  assert.equal(body(file), was, 'отказ — файл не тронут');

  const start = run(['начать', file, '--без-git']);
  ok(start);
  assert.ok(!start.out.includes('довод непонятен'));
  const done = run(['готово', file, '--без-git']);
  ok(done);
  assert.match(done.out, /осталось открытых 4; автору \(их решает автор\) — 2\./);
});

test('автору: без текста — подсказка; место неоднозначное — ошибка; «Автору ·» в тексте не удваивается', () => {
  const { file } = shared();
  const none = run(['автору', file, '9', '', '--без-git']);
  assert.notEqual(none.code, 0);
  assert.match(none.err, /автору <файл\.md> <место>/);
  const nowhere = run(['автору', file, 'Нет такого абзаца', 'текст', '--без-git']);
  assert.notEqual(nowhere.code, 0);
  assert.match(nowhere.err, /Нет абзаца/);
  ok(run(['автору', file, 'Тот факт', 'Автору · учтите сноску\nпро Бухари', '--без-git']));
  assert.ok(parseRemarks(body(file)).some((x) => x.text === 'Автору · учтите сноску про Бухари'));
});

test('обычный файл (у автора): замечание читательницы автору — в списке с пометкой, ответить можно', () => {
  const dir = tmp();
  const f = join(dir, 'статья.md');
  writeFileSync(f, 'Абзац.\n\n{>>Автору · довод непонятен<<}\n\nВторой.\n\n{>>слабо<<}\n\n%%замечания\n1. Автору · Сдано: всё\n%%\n');
  const home = join(tmp(), 'rev');
  const r = run([f], { review: home });
  ok(r);
  assert.match(r.out, /открыто · \(читательница — автору\) · строка 1: «Абзац\.»\nЗамечание: Автору · довод непонятен/);
  assert.match(r.out, /открыто · \(читательница — автору\) · общее, ко всему тексту\nЗамечание: Автору · Сдано: всё/);
  assert.match(r.out, /Замечание: слабо/);
  assert.ok(!r.out.includes('Замечаний автору —'));
  ok(run(['ответ', f, '2', 'вопрос', 'Что именно непонятно?'], { review: home }));
  assert.deepEqual(states(f), [['Автору · Сдано: всё', 'open'], ['Автору · довод непонятен', 'ask'], ['слабо', 'open']]);
});

test('причина: место по номеру строки; неоднозначное и несуществующее — ошибка со списком', () => {
  const { file } = shared();
  const a = run(['причина', file, '9', 'приём — сделал', '--без-git']);
  ok(a);
  assert.match(a.out, /к строке 9/);
  const amb = run(['причина', file, 'Т', 'приём — сделал', '--без-git']);
  assert.equal(amb.code, 0, 'единственное совпадение по первым словам — годится');
  // два абзаца с одинаковым началом — ошибка со списком кандидатов
  writeFileSync(file, body(file) + '\nПовтор слов.\n\nПовтор слов ещё раз.\n');
  const two = run(['причина', file, 'Повтор слов', 'приём — сделал', '--без-git']);
  assert.notEqual(two.code, 0);
  assert.match(two.err, /нескольким местам/);
  assert.match(two.err, /строка \d+: «Повтор слов\.»/);
  assert.match(two.err, /строка \d+: «Повтор слов ещё раз\.»/);
  const none = run(['причина', file, 'Нет такого абзаца', 'приём — сделал', '--без-git']);
  assert.notEqual(none.code, 0);
  assert.match(none.err, /Нет абзаца/);
  const blank = run(['причина', file, '2', 'приём — сделал', '--без-git']);
  assert.notEqual(blank.code, 0);
  const bad = run(['причина', file, '9', 'без тире', '--без-git']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /приём — что изменено/);
});

test('причина: пункт списка и абзац цитаты — замечание на своём месте, «учтено»', () => {
  const root = join(tmp(), 'общая');
  seed(root);
  const f = join(root, 'статьи', 'Марьям', 'Список.md');
  writeFileSync(f, '# Список\n\n- первый пункт\n- второй пункт\n\n> цитата выноски\n\nКонец.\n');
  ok(run(['причина', f, 'второй пункт', 'приём — правка', '--без-git']));
  ok(run(['причина', f, 'цитата выноски', 'приём — правка', '--без-git']));
  assert.equal(body(f), '# Список\n\n- первый пункт\n- второй пункт\n  {>>Правка слоя · приём\n  ✓ правка<<}\n\n> цитата выноски\n> {>>Правка слоя · приём\n> ✓ правка<<}\n\nКонец.\n');
  assert.deepEqual(parseRemarks(body(f)).map((r) => r.status), ['done', 'done']);
});

test('замок: свежий не даёт начать второй круг, старше 30 минут не считается', () => {
  const { root, file } = shared();
  ok(run(['начать', file, '--без-git']));
  const again = run(['начать', file, '--без-git']);
  assert.notEqual(again.code, 0);
  assert.match(again.err, /замок/);
  writeFileSync(join(root, SNAP, 'замок'), String(Date.now() - 31 * 60 * 1000));
  ok(run(['начать', file, '--без-git']));
  ok(run(['бросить', file, '--без-git']));
  assert.ok(!existsSync(join(root, SNAP)), 'бросить: ни замка, ни «до», пустая папка снимков убрана');
});

test('статья вне папки «статьи», но внутри общей папки — понятная ошибка', () => {
  const { root } = shared();
  const f = join(root, 'черновик.md');
  writeFileSync(f, 'текст\n');
  const r = run(['начать', f, '--без-git']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /не в папке «статьи»/);
  assert.ok(!existsSync(join(root, '.вычитка', 'снимки')));
});

test('имя папки статей берётся из хранилище.json', () => {
  const root = join(tmp(), 'общая');
  mkdirSync(join(root, '.вычитка'), { recursive: true });
  writeFileSync(join(root, '.вычитка', 'хранилище.json'), JSON.stringify({ версия: 1, статьи: 'тексты' }));
  mkdirSync(join(root, 'тексты', 'Х'), { recursive: true });
  const f = join(root, 'тексты', 'Х', 'А.md');
  writeFileSync(f, 'Абзац.\n\n{>>слабо<<}\n');
  ok(run(['начать', f, '--без-git']));
  assert.ok(existsSync(join(root, '.вычитка', 'снимки', 'Х', 'А', 'до.md')));
});

test('переменная VYCHITKA_BEZ_GIT работает как ключ --без-git', () => {
  const { root, file } = shared(); // не git-репозиторий: без ключа «начать» упало бы
  ok(run(['начать', file], { env: { VYCHITKA_BEZ_GIT: '1' } }));
  assert.ok(existsSync(join(root, SNAP, 'замок')));
  const r = run(['бросить', file]);
  assert.notEqual(r.code, 0, 'без ключа и переменной — git нужен');
  assert.match(r.err, /не репозиторий git/);
});

test('перевод строк CRLF и BOM не ломаются: ответ и причина правят, не переписывая файл в LF', () => {
  const { file } = shared();
  const crlf = '﻿' + body(file).replace(/\n/g, '\r\n');
  writeFileSync(file, crlf);
  ok(run(['ответ', file, '1', 'сделано', 'готово', '--без-git']));
  ok(run(['причина', file, 'Тот факт', 'антиии — убрал канцелярит', '--без-git']));
  const out = body(file);
  assert.ok(out.startsWith('﻿'));
  assert.ok(!/(^|[^\r])\n/.test(out), 'ни одного голого \\n');
  assert.deepEqual(parseRemarks(out.replace(/\r\n/g, '\n').slice(1)).map((r) => r.status), ['done', 'open', 'open', 'done', 'open']);
  // снимок «до» — байт в байт как файл
  ok(run(['начать', file, '--без-git']));
  assert.equal(body(join(file, '..', '..', '..', SNAP, 'до.md')), out);
});

// ── общая папка с git ──────────────────────────────────────────────────────────────────────────

test('git: начать в клоне А → в «удалённом» замок и «до»; готово → замка нет, есть «после»; клон Б видит то же', () => {
  const w = gitWorld();
  const own = join(w.A.dir, 'статьи', 'Марьям', 'О намерении.md');
  writeFileSync(own, 'чужая несохранённая правка\n'); // чужое в папке не должно попасть в коммиты вычитки
  const r = run(['начать', w.A.file]);
  ok(r);
  assert.match(r.out, /отправлены в git/);
  const t1 = tree(w.remote);
  assert.ok(t1.includes(`${SNAP}/замок`) && t1.includes(`${SNAP}/до.md`), t1.join('\n'));
  assert.ok(!t1.includes(`${SNAP}/после.md`));
  assert.equal(git(w.remote, 'log', '-1', '--format=%s', 'main'), 'Вычитка: начат круг — Амина/Можно ли проклинать грешника');
  assert.match(git(w.A.dir, 'status', '--short'), /О намерении\.md/, 'чужая правка осталась незакоммиченной');
  assert.equal(git(w.remote, 'show', 'main:статьи/Марьям/О намерении.md').includes('чужая'), false);

  ok(run(['ответ', w.A.file, '1', 'сделано', 'поправил']));
  assert.equal(git(w.remote, 'log', '-1', '--format=%s', 'main'), 'Вычитка: начат круг — Амина/Можно ли проклинать грешника', 'ответ не коммитит');
  ok(run(['причина', w.A.file, 'Тот факт', 'антиии — убрал канцелярит']));
  assert.equal(git(w.remote, 'log', '-1', '--format=%s', 'main'), 'Вычитка: начат круг — Амина/Можно ли проклинать грешника', 'причина не коммитит');

  const done = run(['готово', w.A.file]);
  ok(done);
  const t2 = tree(w.remote);
  assert.ok(!t2.includes(`${SNAP}/замок`), 'замка нет');
  assert.ok(t2.includes(`${SNAP}/после.md`) && t2.includes(`${SNAP}/до.md`));
  assert.equal(git(w.remote, 'log', '-1', '--format=%s', 'main'), 'Вычитка: круг готов — Амина/Можно ли проклинать грешника');
  // в «удалённом» статья с ответом и пояснением, а «до» — прежняя
  const inRemote = git(w.remote, 'show', `main:${REL}`);
  assert.equal(inRemote, body(w.A.file).trimEnd());
  assert.ok(inRemote.includes('Правка слоя · антиии'));
  assert.equal(git(w.remote, 'show', `main:${SNAP}/после.md`), inRemote);
  assert.ok(!git(w.remote, 'show', `main:${SNAP}/до.md`).includes('✓'));

  git(w.B.dir, 'pull', '-q', '--ff-only');
  assert.equal(body(w.B.file), body(w.A.file));
  assert.equal(body(join(w.B.dir, SNAP, 'после.md')), body(join(w.A.dir, SNAP, 'после.md')));
  assert.ok(!existsSync(join(w.B.dir, SNAP, 'замок')));
});

test('git: начать подтягивает чужое (pull --ff-only) до снимка; в клоне Б виден замок после начать в А', () => {
  const w = gitWorld();
  // Б успела дописать другую статью и отправить
  writeFileSync(join(w.B.dir, 'статьи', 'Марьям', 'О намерении.md'), 'новое от Б\n');
  git(w.B.dir, 'commit', '-qam', 'от Б');
  git(w.B.dir, 'push', '-q');
  ok(run(['начать', w.A.file]));
  assert.equal(body(join(w.A.dir, 'статьи', 'Марьям', 'О намерении.md')), 'новое от Б\n');
  git(w.B.dir, 'pull', '-q', '--ff-only');
  assert.ok(existsSync(join(w.B.dir, SNAP, 'замок')), 'Б видит замок');
  // и готово при отправке, когда «удалённый» ушёл вперёд за время круга, — перебазируется и уходит
  writeFileSync(join(w.B.dir, 'статьи', 'Марьям', 'О намерении.md'), 'ещё от Б\n');
  git(w.B.dir, 'commit', '-qam', 'ещё от Б');
  git(w.B.dir, 'push', '-q');
  ok(run(['готово', w.A.file]));
  assert.ok(!tree(w.remote).includes(`${SNAP}/замок`));
  assert.equal(git(w.remote, 'show', 'main:статьи/Марьям/О намерении.md'), 'ещё от Б');
});

test('git: pull --ff-only не прошёл (история разошлась) — ошибка, замка и «до» нет', () => {
  const w = gitWorld();
  writeFileSync(join(w.B.dir, 'статьи', 'Марьям', 'О намерении.md'), 'от Б\n');
  git(w.B.dir, 'commit', '-qam', 'от Б');
  git(w.B.dir, 'push', '-q');
  writeFileSync(join(w.A.dir, 'статьи', 'Марьям', 'О намерении.md'), 'свой коммит А\n');
  git(w.A.dir, 'commit', '-qam', 'свой коммит А'); // не отправлен: история разошлась
  const head = git(w.A.dir, 'rev-parse', 'HEAD');
  const r = run(['начать', w.A.file]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /git pull --ff-only/);
  assert.match(r.err, /ничего не начато/);
  assert.ok(!existsSync(join(w.A.dir, SNAP)), 'ни замка, ни «до»');
  assert.equal(git(w.A.dir, 'rev-parse', 'HEAD'), head);
});

test('git: отказ при отправке (push) — «начать» откатывается: замка и «до» нет, коммита нет', () => {
  const w = gitWorld();
  writeFileSync(join(w.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "отказано хуком" >&2\nexit 1\n', { mode: 0o755 });
  const head = git(w.A.dir, 'rev-parse', 'HEAD');
  const r = run(['начать', w.A.file]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /git push/);
  assert.ok(!existsSync(join(w.A.dir, SNAP)), 'замок снят');
  assert.equal(git(w.A.dir, 'rev-parse', 'HEAD'), head, 'локальный коммит убран');
  assert.equal(git(w.A.dir, 'status', '--short'), '', 'папка чистая');
});

test('git: нет удалённого — понятная ошибка, ничего не начато', () => {
  const w = gitWorld();
  git(w.A.dir, 'remote', 'remove', 'origin');
  const r = run(['начать', w.A.file]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /нет удалённого адреса/);
  assert.ok(!existsSync(join(w.A.dir, SNAP)));
});

test('git: бросить — замок и «до» убраны в коммите', () => {
  const w = gitWorld();
  ok(run(['начать', w.A.file]));
  ok(run(['бросить', w.A.file]));
  assert.ok(!tree(w.remote).some((p) => p.startsWith('.вычитка/снимки/')), tree(w.remote).join('\n'));
  assert.equal(git(w.remote, 'log', '-1', '--format=%s', 'main'), 'Вычитка: круг брошен — Амина/Можно ли проклинать грешника');
});

// ── обычный файл вне общей папки: всё по-старому ───────────────────────────────────────────────

test('обычный файл вне общей папки: снимки в ZAMETKI_REVIEW/<хеш>/, замок «lock», путь.txt, без git', () => {
  const dir = tmp();
  const f = join(dir, 'статья.md');
  writeFileSync(f, 'Абзац.\n\n{>>слабо<<}\n');
  const home = join(tmp(), 'rev');
  ok(run(['начать', f], { review: home }));
  const key = createHash('sha1').update(realpathOf(f)).digest('hex').slice(0, 16);
  assert.deepEqual(readdirSync(home), [key]);
  assert.deepEqual(readdirSync(join(home, key)).sort(), ['lock', 'путь.txt', 'до.md'].sort());
  assert.equal(body(join(home, key, 'путь.txt')), realpathOf(f));
  ok(run(['ответ', f, '1', 'сделано', 'поправил'], { review: home }));
  ok(run(['готово', f], { review: home }));
  assert.deepEqual(readdirSync(join(home, key)).sort(), ['после.md', 'путь.txt', 'до.md'].sort());
  assert.equal(body(join(home, key, 'после.md')), body(f));
  ok(run(['бросить', f], { review: home }));
  assert.deepEqual(readdirSync(join(home, key)).sort(), ['после.md', 'путь.txt']);
  assert.ok(!existsSync(join(dir, '.вычитка')), 'в папке файла ничего не появилось');
  assert.deepEqual(states(f), [['слабо', 'done']]);
});

const realpathOf = (f) => spawnSync(process.execPath, ['-p', `require('fs').realpathSync(${JSON.stringify(f)})`], { encoding: 'utf8' }).stdout.trim();

// ── сборка в один файл ─────────────────────────────────────────────────────────────────────────

test('сборка: вычитка.mjs одним файлом проходит сценарий с --без-git и зовёт себя «node вычитка.mjs»', () => {
  const out = join(tmp(), 'сборка', 'вычитка.mjs');
  const b = spawnSync(process.execPath, [BUILD, '--out', out], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const code = body(out);
  assert.ok(!/from ["'](?!node:)[^"']+["']/.test(code), 'внешних импортов, кроме node:, нет');
  assert.ok(!code.includes('.ts"'), 'импортов .ts нет');
  const { root, file } = shared();
  // запускаем из чужой папки: рядом ничего нет
  const run2 = (...a) => run(a, { script: out });
  const usage = run2();
  assert.notEqual(usage.code, 0);
  assert.match(usage.err, /node вычитка\.mjs/);
  ok(run2('начать', file, '--без-git'));
  ok(run2('ответ', file, '1', 'сделано', 'правка', '--без-git'));
  ok(run2('причина', file, 'Тот факт', 'антиии — убрал канцелярит', '--без-git'));
  ok(run2('готово', file, '--без-git'));
  assert.ok(existsSync(join(root, SNAP, 'после.md')) && !existsSync(join(root, SNAP, 'замок')));
  assert.deepEqual(states(file).map((x) => x[1]), ['done', 'open', 'open', 'done', 'open']);
  ok(run2('автору', file, 'Тот факт', 'учтите сноску', '--без-git'));
  assert.ok(parseRemarks(body(file)).some((x) => x.text === 'Автору · учтите сноску' && x.status === 'open'));
  const waits = run2(file, '--без-git');
  ok(waits);
  assert.ok(!waits.out.includes('учтите сноску'));
  rmSync(dirname(out), { recursive: true, force: true });
});
