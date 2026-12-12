// Сборка стороны ИИ для общей папки (вычитка в браузере): scripts/vychitka.mjs вместе с
// src/lib/kb/{remarks,blocks}.ts и marked — в один файл без зависимостей, Node 18+ (Linux, Windows).
// Запуск: npm run vychitka:cli → dist-vychitka-cli/вычитка.mjs. Своё место: --out <файл>.
// Собирает rolldown из node_modules (он есть вместе с vite), ничего нового не ставится.

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--out');
const out = resolve(i > 0 ? process.argv[i + 1] : resolve(here, '../dist-vychitka-cli/вычитка.mjs'));
const prog = 'node ' + out.split(/[\\/]/).pop();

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
