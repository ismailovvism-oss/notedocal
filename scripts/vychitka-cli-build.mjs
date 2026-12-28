// Сборка стороны ИИ для общей папки (вычитка в браузере): scripts/vychitka.mjs вместе с
// src/lib/kb/{remarks,blocks}.ts и marked — в один файл без зависимостей, Node 18+ (Linux, Windows).
// Запуск: npm run vychitka:cli → dist-vychitka-cli/вычитка.mjs. Своё место: --out <файл>; как программа
// зовёт себя в подсказках — --имя <файл> (по умолчанию имя выходного файла). `npm run build` кладёт её в
// dist/vychitka-cli.mjs (--имя вычитка.mjs): после выкладки она скачивается по адресу страницы
// (src/vychitka/helperTask.ts) и сохраняется под именем вычитка.mjs.
// Собирает rolldown из node_modules (он есть вместе с vite), ничего нового не ставится.

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--out');
const out = resolve(i > 0 ? process.argv[i + 1] : resolve(here, '../dist-vychitka-cli/вычитка.mjs'));
const n = process.argv.indexOf('--имя');
const prog = 'node ' + (n > 0 ? process.argv[n + 1] : out.split(/[\\/]/).pop());

mkdirSync(dirname(out), { recursive: true });
const bundle = await rolldown({
  input: resolve(here, 'vychitka.mjs'),
  platform: 'node',
  logLevel: 'warn',
  transform: { target: 'node18', define: { __VYCHITKA_PROG__: JSON.stringify(prog) } },
});
await bundle.write({ file: out, format: 'esm', minify: false, comments: { legal: false } });
await bundle.close();
console.log(`Собрано: ${out}`);
