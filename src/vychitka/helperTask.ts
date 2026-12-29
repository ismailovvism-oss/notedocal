// Поручение для ИИ в терминале на ноутбуке читателя: скачать помощник `вычитка.mjs` и войти кодом.
// Страница копирует его в буфер кнопкой «Подключить помощника» (docs/ВЫЧИТКА-FIREBASE.md). Тот же код
// (loginCode) берёт с карточки «Телефон» приложение «Вычитка» (./phone.ts).
// Работает и на Linux, и на Windows: ИИ сам выбирает, чем скачать; запасной путь — `node -e` с fetch
// (Node 18+). В строке `node -e` нет «!» (в bash это подстановка из истории) и нет кириллицы (cmd на
// Windows может её исказить): имя файла записано \u-кодами, их раскрывает сам JavaScript.

import { makeCode } from './firestoreRest.ts';

/** Код входа вошедшего через Google: один и для помощника на ноутбуке, и для приложения на телефоне
 *  (./phone.ts) — `base64url(JSON {v:1, project, apiKey, uid, rt})`, docs/ВЫЧИТКА-FIREBASE.md. */
export function loginCode(acc: { project: string; apiKey: string; uid: string; refreshToken(): string }): string {
  return makeCode({ project: acc.project, apiKey: acc.apiKey, uid: acc.uid, rt: acc.refreshToken() });
}

/** Откуда скачать помощник: собранный файл выкладывается вместе с notedocal (npm run build). */
export const HELPER_URL = 'https://ismailovvism-oss.github.io/notedocal/vychitka-cli.mjs';

/** Предупреждение для самого читателя — показывается рядом с кнопкой и стоит в конце поручения. */
export const HELPER_WARNING = 'Код в поручении — ключ к вашей вычитке: давайте его только своему ИИ на своём ноутбуке, никому не пересылайте.';

const FILE_ESCAPED = 'вычитка.mjs'
  .split('')
  .map((c) => (c.charCodeAt(0) < 128 ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
  .join('');

/** Текст поручения с кодом входа. */
export function helperTask(code: string, url = HELPER_URL): string {
  const nodeGet = `node -e "fetch('${url}').then(r=>r.ok?r.text():Promise.reject(new Error('HTTP '+r.status))).then(t=>require('fs').writeFileSync('${FILE_ESCAPED}',t)).catch(e=>{console.error(e.message);process.exit(1)})"`;
  return [
    'Подключи помощника вычитки статей. По шагам:',
    '1. Создай папку vychitka в моей домашней папке и перейди в неё.',
    `2. Скачай в неё файл ${url} и сохрани под именем вычитка.mjs (curl, wget или PowerShell — что есть). Если ничего из этого нет, выполни в этой папке:`,
    `   ${nodeGet}`,
    '3. Выполни в этой папке (нужен Node.js 18 или новее):',
    `   node вычитка.mjs войти ${code}`,
    '   Помощник скачает в эту папку статьи на вычитку и запомнит вход на этом компьютере.',
    '4. Дальше работай со статьями в этой папке по инструкциям из её файла AGENTS.md; список команд — node вычитка.mjs без слов.',
    '',
    `(${HELPER_WARNING})`,
  ].join('\n');
}
