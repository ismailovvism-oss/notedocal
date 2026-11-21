#!/usr/bin/env node
// Сравнение рядом в «Базе» — сторона Claude из терминала (21.11.2026, хозяин: «хочу попросить
// терминальный Claude что-то сделать, и чтобы он свой вариант вставил в колонку»). Колонки статьи
// лежат в хранилище: `.zametki/сравнение/<путь статьи без .md>/` — `столбцы.json` и по файлу на
// колонку (src/lib/kb/compare.ts). Открытое окно замечает новую колонку за несколько секунд.
// Запуск: `zametki сравнение …` (~/projects/apps/zametki/zametki).
//
//   zametki сравнение <статья.md>                               колонки статьи
//   zametki сравнение добавить <статья.md> "<название>" <файл.md|-> [--роль ии|своё] [--задание "…"]
//                                                               текст — в колонку (нет такой — заведётся;
//                                                               есть — прежний текст уйдёт в архив)
//   zametki сравнение показать <статья.md> "<название>"         текст колонки (например, смесь автора)
//   zametki сравнение убрать <статья.md> "<название>"           колонку — в архив
//
// `-` вместо файла — текст из stdin. Шапка файла (frontmatter) в колонку не идёт.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { compareDir, parseManifest, upsertColumn } from '../src/lib/kb/compare.ts';

const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const role = flag('--роль') ?? 'ии';
const task = flag('--задание');
if (role !== 'ии' && role !== 'своё') fail('--роль: ии или своё');

const CMDS = ['добавить', 'показать', 'убрать'];
const cmd = CMDS.includes(args[0]) ? args.shift() : 'список';
const [articleArg, name, source] = args;
if (!articleArg) fail('нужен путь к статье .md — см. начало scripts/sravnenie.mjs');
const article = resolve(articleArg);
if (!existsSync(article)) fail(`нет файла: ${article}`);
const real = realpathSync(article);

/** Корень хранилища: ближайшая папка выше статьи, где есть `.zametki`. */
let root = dirname(real);
while (!existsSync(join(root, '.zametki'))) {
  const up = dirname(root);
  if (up === root) fail('статья не в хранилище «Базы» (выше неё нет папки .zametki)');
  root = up;
}
const dir = join(root, compareDir(relative(root, real)));
const listFile = join(dir, 'столбцы.json');
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
let m = parseManifest(read(listFile));
const save = () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(listFile + '.tmp', JSON.stringify(m, null, 1));
  renameSync(listFile + '.tmp', listFile);
};
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};
const toArchive = (col) => {
  const f = join(dir, col.file);
  if (!existsSync(f)) return;
  mkdirSync(join(dir, 'архив'), { recursive: true });
  renameSync(f, join(dir, 'архив', `${stamp()} ${col.name.replace(/[\\/:*?"<>|]/g, ' ')}.md`));
};
const find = () => {
  if (!name) fail('нужно название колонки');
  return m.columns.find((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase());
};

if (cmd === 'список') {
  if (!m.columns.length) console.log('Колонок нет. Первая колонка в окне — сама статья («было»).');
  for (const c of m.columns) {
    const text = read(join(dir, c.file));
    console.log(`«${c.name}» · ${c.role === 'ии' ? 'вариант ИИ' : 'своё'} · ${text.length.toLocaleString('ru')} знаков${m.target === c.id ? ' · сюда собирают' : ''}${c.task ? ` · задание: ${c.task}` : ''}`);
  }
  console.log(`Папка: ${dir}`);
} else if (cmd === 'показать') {
  const c = find();
  if (!c) fail(`нет колонки «${name}»`);
  process.stdout.write(read(join(dir, c.file)));
} else if (cmd === 'убрать') {
  const c = find();
  if (!c) fail(`нет колонки «${name}»`);
  toArchive(c);
  m = { ...m, columns: m.columns.filter((x) => x.id !== c.id), target: m.target === c.id ? undefined : m.target };
  save();
  console.log(`Колонка «${c.name}» убрана в архив.`);
} else {
  if (!name) fail('нужно название колонки');
  if (!source) fail('нужен файл с текстом или - (текст из stdin)');
  let text = source === '-' ? readFileSync(0, 'utf8') : read(resolve(source));
  if (source !== '-' && !existsSync(resolve(source))) fail(`нет файла: ${resolve(source)}`);
  text = text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  if (!text.trim()) fail('текст пустой');
  const old = find();
  if (old) toArchive(old);
  const r = upsertColumn(m, name, role, Date.now(), task);
  m = r.m;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, r.col.file), text.endsWith('\n') ? text : text + '\n');
  save();
  console.log(`${r.fresh ? 'Новая колонка' : 'Колонка обновлена'}: «${r.col.name}» (${text.length.toLocaleString('ru')} знаков). В открытом окне появится за несколько секунд.`);
}
