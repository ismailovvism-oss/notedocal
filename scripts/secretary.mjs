#!/usr/bin/env node
// Секретарь: запись и чтение данных notedocal из командной строки.
//
// Приложение хранит данные там же, куда пишет этот скрипт, поэтому всё
// добавленное отсюда прилетает на телефон почти мгновенно (realtime-подписка
// в src/lib/sync.ts). Модель данных повторяет sync.ts:
//   users/{uid}          — документ с полями checklists[], events[], tasks[],
//                          sightings[] (слияние LWW по updatedAt);
//   users/{uid}/notes/*  — заметки, по документу на запись.
//
// Доступ — через service account (Admin SDK), правила Firestore он обходит.
// Ключ берётся из SECRETARY_KEY (JSON или base64 — для облачных сред, где
// файла в проекте нет), иначе из GOOGLE_APPLICATION_CREDENTIALS или
// ./service-account.json. Владелец данных — SECRETARY_EMAIL/SECRETARY_UID.
//
// Примеры:
//   node scripts/secretary.mjs who
//   node scripts/secretary.mjs task add "Купить фильтр" --date tomorrow
//   node scripts/secretary.mjs task list --open
//   node scripts/secretary.mjs task done "фильтр"
//   node scripts/secretary.mjs event add "Созвон" --date thu --start 15:00
//   node scripts/secretary.mjs agenda --days 7
//   node scripts/secretary.mjs batch дела.json

import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { resolve, basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
// Ядро базы знаний — те же исходники, что у приложения (Node 26 запускает .ts сам).
import { backlinks, buildIndex, notesWithTag, planRename } from '../src/lib/kb/index.ts';
import { computeFacets, planTagRename, tagCards } from '../src/lib/kb/tags.ts';
import { display, parseView, runView, schemaCoverage, schemas, valueOf } from '../src/lib/kb/schema.ts';
import * as P from './projects.mjs';

// ---------- Заметки: копия на диске, из облака — только изменённые ----------

const NOTES_CACHE_DIR = join(homedir(), '.cache', 'notoducal');
const DAY_MS = 24 * 3600 * 1000;

/**
 * Все заметки (с надгробиями). Каждая команда читала подколлекцию целиком — на волте это
 * 8 800 чтений Firestore за раз при 50 000 бесплатных в сутки. Теперь копия лежит в
 * ~/.cache/notoducal, а из облака берутся заметки с `updatedAt` позже запомненного (с запасом
 * 2 суток на часы устройств); раз в неделю — целиком. Так же делает приложение (src/lib/sync.ts).
 */
async function notesData(db, uid) {
  const file = join(NOTES_CACHE_DIR, `notes-${uid}.json`);
  let cache = null;
  try {
    cache = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // копии нет или она битая — читаем целиком
  }
  const now = Date.now();
  const col = db.collection(`users/${uid}/notes`);
  const fresh = cache && cache.full > now - 7 * DAY_MS;
  const snap = fresh ? await col.where('updatedAt', '>', cache.since - 2 * DAY_MS).get() : await col.get();
  const byId = new Map(fresh ? Object.entries(cache.notes) : []);
  let since = fresh ? cache.since : 0;
  for (const d of snap.docs) {
    const n = d.data();
    byId.set(d.id, n);
    if ((n.updatedAt ?? 0) > since) since = Math.min(n.updatedAt, now);
  }
  try {
    mkdirSync(NOTES_CACHE_DIR, { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ since, full: fresh ? cache.full : now, notes: Object.fromEntries(byId) }));
    renameSync(tmp, file);
  } catch {
    // не записалось — в следующий раз прочитаем больше
  }
  return [...byId.values()];
}

// ---------- Разбор аргументов ----------

/** Разбирает argv в позиционные аргументы и флаги (--key value, --flag). */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { positional, flags };
}

// ---------- Даты ----------

const WEEKDAYS = {
  вс: 0, воскресенье: 0, sun: 0,
  пн: 1, понедельник: 1, mon: 1,
  вт: 2, вторник: 2, tue: 2,
  ср: 3, среда: 3, wed: 3,
  чт: 4, четверг: 4, thu: 4,
  пт: 5, пятница: 5, fri: 5,
  сб: 6, суббота: 6, sat: 6,
};

/** Ключ дня YYYY-MM-DD по локальному времени (как в src/lib/dates.ts). */
function toKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function addDays(d, n) {
  const c = new Date(d);
  c.setDate(c.getDate() + n);
  return c;
}

/** YYYY-MM-DD → локальная дата. `new Date(key)` дал бы полночь UTC и в
 *  отрицательных часовых поясах съезжал бы на день назад. */
function fromKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** «Пусто» одним словом — тот же словарь, что у дат: none / нет / без / -. */
function isNone(input) {
  const s = String(input ?? '').trim().toLowerCase();
  return !s || s === 'none' || s === 'null' || s === 'нет' || s === 'без' || s === '-';
}

/**
 * Человеческая дата → YYYY-MM-DD.
 * Понимает: today/сегодня, tomorrow/завтра, послезавтра, +N, день недели
 * (ближайший будущий), готовый YYYY-MM-DD, а также none/null (без даты).
 */
function parseDate(input) {
  if (input === undefined || input === null || input === true) return null;
  const s = String(input).trim().toLowerCase();
  if (!s || s === 'none' || s === 'null' || s === 'без' || s === '-') return null;

  const today = new Date();
  if (s === 'today' || s === 'сегодня') return toKey(today);
  if (s === 'tomorrow' || s === 'завтра') return toKey(addDays(today, 1));
  if (s === 'послезавтра') return toKey(addDays(today, 2));

  if (/^\+\d+$/.test(s)) return toKey(addDays(today, Number(s.slice(1))));
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Число месяца без года: 14 или 14.08
  const dm = s.match(/^(\d{1,2})[./](\d{1,2})$/);
  if (dm) {
    const d = new Date(today.getFullYear(), Number(dm[2]) - 1, Number(dm[1]));
    // Прошедшая дата означает следующий год.
    if (toKey(d) < toKey(today)) d.setFullYear(d.getFullYear() + 1);
    return toKey(d);
  }

  if (s in WEEKDAYS) {
    const want = WEEKDAYS[s];
    let d = addDays(today, 1);
    for (let i = 0; i < 7; i++) {
      if (d.getDay() === want) return toKey(d);
      d = addDays(d, 1);
    }
  }

  throw new Error(`не понял дату: "${input}"`);
}

/** HH:mm → проверка и нормализация. */
function parseTime(input) {
  if (input === undefined || input === true) return undefined;
  const s = String(input).trim();
  const m = s.match(/^(\d{1,2})[:.]?(\d{2})?$/);
  if (!m) throw new Error(`не понял время: "${input}"`);
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) throw new Error(`не понял время: "${input}"`);
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/**
 * --remind → remindAt (мс), как его ставит приложение.
 * «2026-10-27 10:00», «завтра 9», «пт 18:30», «18:30» (сегодня, а прошло —
 * завтра), «+2ч», «+30м»; none — снять (null).
 */
function parseRemind(input) {
  if (input === undefined || input === true) return undefined;
  const s = String(input).trim().toLowerCase();
  if (isNone(s)) return null;
  const rel = s.match(/^\+(\d+)\s*(м|мин|m|min|ч|час|h)$/);
  if (rel) return Date.now() + Number(rel[1]) * (/^[чh]/.test(rel[2]) ? 3_600_000 : 60_000);
  const parts = s.split(/\s+/);
  const time = parseTime(parts.pop());
  const day = parts.length ? parseDate(parts.join(' ')) : toKey(new Date());
  const [y, mo, d] = day.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  let at = new Date(y, mo - 1, d, h, mi).getTime();
  if (!parts.length && at <= Date.now()) at += 86_400_000;
  return at;
}

// ---------- Подключение ----------

/** Путь к ключу service account. */
function keyPath() {
  const fromEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (fromEnv) return resolve(fromEnv);
  return resolve(process.cwd(), 'service-account.json');
}

/**
 * Читает ключ, заданный строкой: сам JSON либо он же в base64.
 * Base64 удобен там, где секрет задаётся одной строкой переменной окружения
 * (облачная среда, CI) и переносы строк в приватном ключе ломают значение.
 */
function parseKeyMaterial(raw) {
  const s = String(raw).trim();
  const json = s.startsWith('{') ? s : Buffer.from(s, 'base64').toString('utf8');
  let key;
  try {
    key = JSON.parse(json);
  } catch {
    throw new Error('SECRETARY_KEY не разобрать: нужен JSON ключа service account или он же в base64');
  }
  if (!key.project_id || !key.private_key) {
    throw new Error('SECRETARY_KEY не похож на ключ service account (нет project_id/private_key)');
  }
  return key;
}

/**
 * Ключ доступа: сначала переменная SECRETARY_KEY (для сред без файловой
 * системы проекта — облако, CI), иначе файл service-account.json.
 */
function loadKey() {
  if (process.env.SECRETARY_KEY) return parseKeyMaterial(process.env.SECRETARY_KEY);
  const path = keyPath();
  if (!existsSync(path)) {
    throw new Error(
      `не найден ключ service account: ${path}\n` +
        'Firebase Console → Project settings → Service accounts → Generate new private key,\n' +
        'сохранить как service-account.json в корне проекта (он в .gitignore),\n' +
        'либо задать переменную SECRETARY_KEY (JSON ключа или он же в base64).',
    );
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Бакет Storage совпадает с тем, что зашит в src/lib/firebaseConfig.ts. */
const STORAGE_BUCKET = 'notedocal.firebasestorage.app';

function connect() {
  initializeApp({ credential: cert(loadKey()), storageBucket: STORAGE_BUCKET });
  return { db: getFirestore(), auth: getAuth(), bucket: getStorage().bucket() };
}

/**
 * Скачивает картинку по ссылке и кладёт в Storage как вложение — тем же путём
 * и с той же ссылкой, что делает приложение (`users/{uid}/files/{id}-{имя}`
 * плюс токен скачивания), иначе картинка не откроется в карточке.
 */
async function uploadPhotoFromUrl(bucket, uid, url, name = 'photo.jpg') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`не скачать фото (${res.status})`);
  const type = res.headers.get('content-type') || 'image/jpeg';
  if (!type.startsWith('image/')) throw new Error(`по ссылке не картинка (${type})`);
  const bytes = Buffer.from(await res.arrayBuffer());

  const id = randomUUID();
  // Кириллица и пробелы вычищаются целиком, поэтому проверяем, что осталось
  // осмысленное имя, а не строка из подчёркиваний.
  const cleaned = name.replace(/[^\w.-]+/g, '_').slice(-60);
  const safe = /[a-z0-9]/i.test(cleaned) ? cleaned : 'photo.jpg';
  const path = `users/${uid}/files/${id}-${safe}`;
  const token = randomUUID();
  await bucket.file(path).save(bytes, {
    contentType: type,
    metadata: { metadata: { firebaseStorageDownloadTokens: token } },
  });
  return {
    id,
    name: safe,
    size: bytes.length,
    type,
    url: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`,
    path,
    createdAt: Date.now(),
  };
}

/** MIME по расширению — тех типов, что реально носят в карточки документов. */
const MIME = {
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.heic': 'image/heic',
  '.gif': 'image/gif', '.txt': 'text/plain', '.md': 'text/markdown',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
};

/**
 * Кладёт локальный файл в Storage вложением — тем же путём и с той же ссылкой,
 * что делает приложение, иначе вложение не откроется в карточке. В отличие от
 * фото по ссылке, здесь берём что дают: в документы носят и PDF, и сканы.
 */
async function uploadFile(bucket, uid, file) {
  const bytes = readFileSync(file);
  const base = basename(file);
  const type = MIME[extname(base).toLowerCase()] ?? 'application/octet-stream';

  const id = randomUUID();
  // Кириллица и пробелы вычищаются целиком, поэтому проверяем, что осталось
  // осмысленное имя, а не строка из подчёркиваний.
  const cleaned = base.replace(/[^\w.-]+/g, '_').slice(-60);
  const safe = /[a-z0-9]/i.test(cleaned) ? cleaned : `file${extname(base) || ''}`;
  const path = `users/${uid}/files/${id}-${safe}`;
  const token = randomUUID();
  await bucket.file(path).save(bytes, {
    contentType: type,
    metadata: { metadata: { firebaseStorageDownloadTokens: token } },
  });
  return {
    id,
    name: base,
    size: bytes.length,
    type,
    url: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`,
    path,
    createdAt: Date.now(),
  };
}

/** uid владельца данных: из SECRETARY_UID, либо по email из SECRETARY_EMAIL. */
async function resolveUid(auth) {
  if (process.env.SECRETARY_UID) return process.env.SECRETARY_UID;
  const email = process.env.SECRETARY_EMAIL;
  if (!email) {
    throw new Error(
      'не задан владелец данных: укажи SECRETARY_EMAIL (или SECRETARY_UID) в .env.\n' +
        'Посмотреть доступные аккаунты: node scripts/secretary.mjs who',
    );
  }
  const user = await auth.getUserByEmail(email);
  return user.uid;
}

/** Загружает .env в process.env (без зависимостей; уже заданное не трогаем). */
function loadEnv() {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    const value = m[2].replace(/^['"]|['"]$/g, '');
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

// ---------- Чтение и запись документа пользователя ----------

/** Читает поле-массив из users/{uid} (checklists, events, tasks…). */
async function readList(db, uid, field) {
  const snap = await db.doc(`users/${uid}`).get();
  const data = snap.data() ?? {};
  return Array.isArray(data[field]) ? data[field] : [];
}

/**
 * Атомарно меняет поле-массив в users/{uid}.
 * `fn` получает текущий массив и возвращает новый. Транзакция защищает от
 * гонки с приложением, если оно открыто и пишет в тот же момент.
 */
async function mutateList(db, uid, field, fn) {
  const ref = db.doc(`users/${uid}`);
  let result;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data() ?? {};
    const current = Array.isArray(data[field]) ? data[field] : [];
    const { list, out } = fn(current);
    result = out;
    tx.set(ref, { [field]: list, updatedAt: Date.now() }, { merge: true });
  });
  return result;
}

/** Убирает undefined — Firestore их не принимает. */
function clean(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

const visible = (list) => list.filter((it) => !it.deleted);

// ---------- Задачи (пункты чек-листов) ----------

/** Список-свалка: сюда падает надиктованное, пока не разобрано (INBOX_TITLE
 *  в src/lib/tasks.ts). */
const INBOX_TITLE = 'Входящие';

const TASK_STATUSES = ['active', 'someday', 'waiting'];
const TASK_PRIORITIES = ['low', 'normal', 'high'];

/** Синонимы, чтобы диктовать по-русски: `--status жду`, `--priority важно`. */
const STATUS_ALIASES = {
  active: 'active', активная: 'active', вработе: 'active',
  someday: 'someday', 'когда-нибудь': 'someday', замысел: 'someday', идея: 'someday',
  waiting: 'waiting', жду: 'waiting', ожидание: 'waiting',
};
const PRIORITY_ALIASES = {
  high: 'high', важно: 'high', важное: 'high', срочно: 'high',
  normal: 'normal', обычно: 'normal', обычное: 'normal',
  low: 'low', низкий: 'low', 'не-горит': 'low',
};

function parseStatus(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = STATUS_ALIASES[raw.trim().toLowerCase()];
  if (!v) throw new Error(`состояние — одно из: ${TASK_STATUSES.join(', ')} (или жду / когда-нибудь)`);
  return v === 'active' ? undefined : v; // active — значение по умолчанию, не храним
}

function parsePriority(raw) {
  if (typeof raw !== 'string') return undefined;
  const v = PRIORITY_ALIASES[raw.trim().toLowerCase()];
  if (!v) throw new Error(`важность — одно из: ${TASK_PRIORITIES.join(', ')} (или важно / не-горит)`);
  return v === 'normal' ? undefined : v;
}

/** Размер задачи в минутах: «15», «15м», «1ч». */
function parseSize(raw) {
  if (raw === undefined || raw === true) return undefined;
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+)\s*(м|мин|m|ч|h)?$/.exec(s);
  if (!m) throw new Error('размер — число минут: --size 15 (или 1ч)');
  const n = Number(m[1]);
  return m[2] === 'ч' || m[2] === 'h' ? n * 60 : n;
}

const normTag = (raw) => String(raw).trim().replace(/^#/, '').toLowerCase();

/** `--tag купить,позвонить` → ['купить','позвонить']. */
function parseTags(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map(normTag)
    .filter(Boolean);
}

/** Вынимает «#теги» из текста (тот же разбор, что в src/lib/tasks.ts). */
function extractTags(text) {
  const tags = [];
  const cleaned = String(text)
    .replace(/(^|\s)#([^\s#]+)/g, (_m, space, tag) => {
      const t = normTag(tag);
      if (t && !tags.includes(t)) tags.push(t);
      return space;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
  return { text: cleaned, tags };
}

/**
 * Автораскладка надиктованного: по ключевым словам угадывает список и тип
 * действия. Правило одно — угадали, кладём в сферу; не угадали, кладём во
 * «Входящие» и разбираем потом. Свалка должна быть осознанной, а не «Нужно»,
 * куда сыпется всё, что никуда не подошло.
 */
// ⚠️ Никаких \b в шаблонах: в JavaScript граница слова считается по ASCII
// (\w = [A-Za-z0-9_]), поэтому у кириллицы её просто нет — «карту » мимо
// /карт[ауы]\b/. Конец слова закрываем через (?![а-яё]).
const ROUTES = [
  { list: 'Купить', tags: ['купить'], re: /купить|батарей|помп|масл[оа]|продукт/i },
  { list: 'Ислам', tags: ['написать'], re: /стать[ьяю]|книг[ауи]|маджлис|хадис|тафсир|намаз|фатв/i },
  { list: 'Прог', tags: ['код'], re: /лендинг|сайт|приложени|скрипт|прог(а|у|и)?(?![а-яё])|верстк|бот(?![а-яё])/i },
  { list: 'Нужно', tags: ['оформить'], re: /виз[аыу]|икам|карт[ауы](?![а-яё])|номер|паспорт|документ|банк|страхов/i },
  { list: 'Нужно', tags: ['позвонить'], re: /позвонить|написать\s+(ему|ей|им)|связаться|уточнить у/i },
  { list: 'Дом', tags: ['оплатить'], re: /оплат|счёт|счет за|электрич|свет(?![а-яё])|вода(?![а-яё])|аренд|интернет|wifi|вайфай/i },
  { list: 'Семья', tags: [], re: /жен[еа](?![а-яё])|дет[ямис]|ханифа|аят(?![а-яё])|хаммад|ортодонт|подолог|школ/i },
];

function routeTask(text, tags = []) {
  for (const r of ROUTES) {
    if (r.re.test(text)) return { list: r.list, tags: r.tags };
  }
  // Тег задали руками — доверяем ему и не отправляем во «Входящие» вслепую.
  if (tags.length) return { list: INBOX_TITLE, tags: [] };
  return { list: INBOX_TITLE, tags: [] };
}

/**
 * Добавляет задачу так же, как кнопка «быстрая задача» в приложении:
 * ищет список с пустым названием и дописывает в него, иначе создаёт новый
 * (см. ChecklistBoard.addQuickTask). С `--list` кладёт в список с таким
 * названием (создаёт при необходимости).
 *
 * `--date` ставит дату ПУНКТУ, а не списку: приложение считает день задачи
 * как `it.date ?? c.date` (DashboardView), а вкладка «Задачи» показывает
 * только недатированные списки. Датируй мы список — задача пропала бы из
 * своей категории и осталась видна лишь в календаре того дня.
 * Дата самого списка — редкий случай, для него `--list-date`.
 */
async function taskAdd(db, uid, rawText, flags) {
  const date = 'list-date' in flags ? parseDate(flags['list-date']) : null;
  const { text, tags: inlineTags } = extractTags(rawText);
  const given = [...new Set([...inlineTags, ...parseTags(flags.tag)])];
  const routed = routeTask(text, given);
  const listTitle =
    typeof flags.list === 'string' && flags.list.trim() ? flags.list.trim() : routed.list;
  const tags = [...new Set([...given, ...routed.tags])];

  const item = clean({
    id: randomUUID(),
    text,
    done: false,
    desc: typeof flags.desc === 'string' ? flags.desc : undefined,
    date: 'date' in flags ? parseDate(flags.date) : undefined,
    tags: tags.length ? tags : undefined,
    status: parseStatus(flags.status),
    waitingFor: typeof flags['waiting-for'] === 'string' ? flags['waiting-for'] : undefined,
    priority: parsePriority(flags.priority),
    sizeMin: parseSize(flags.size),
    repeat: 'repeat' in flags ? parseRepeat(flags.repeat) : undefined,
    repeatUntil: 'until' in flags ? parseDate(flags.until) : undefined,
    remindAt: parseRemind(flags.remind) ?? undefined,
  });

  return mutateList(db, uid, 'checklists', (lists) => {
    const now = Date.now();
    // Подкатегория внутри списка: список плоский, а подзадачи рекурсивные,
    // поэтому «Вопросы» внутри «Ислам» — это родительский пункт с subitems.
    const under = typeof flags.under === 'string' ? flags.under.trim() : '';

    if (under) {
      // Родителя ищем по id или ТОЧНОМУ названию: подстрока подцепила бы
      // «Собрать и разобрать вопросы» вместо подкатегории «Вопросы», и обещание
      // «нет родителя — заведу» перестало бы быть предсказуемым.
      const key = under.toLowerCase();
      const found = flatten(lists).filter(
        (t) => t.item.id === under || t.item.text.trim().toLowerCase() === key,
      );
      if (found.length > 1) {
        const names = found.map((t) => `  · ${t.path}`).join('\n');
        throw new Error(`под --under "${under}" подходит несколько задач:\n${names}`);
      }
      if (found.length === 1) {
        const p = found[0];
        const nest = (it) => ({ ...it, subitems: [...(it.subitems ?? []), item] });
        const list = lists.map((l) =>
          l.id === p.listId
            ? { ...l, items: treeUpdate(l.items, p.item.id, nest), updatedAt: now }
            : l,
        );
        return { list, out: { item, list: list.find((l) => l.id === p.listId), parent: p.path } };
      }
    }

    // Родителя ещё нет — заводим пустышкой, задача едет внутрь неё.
    const entry = under ? { id: randomUUID(), text: under, done: false, subitems: [item] } : item;
    const sameDay = lists.filter((l) => !l.deleted && (l.date ?? null) === date);
    const target = sameDay.find((l) =>
      listTitle ? (l.title ?? '').trim() === listTitle : !(l.title ?? '').trim(),
    );

    if (target) {
      const updated = { ...target, items: [...(target.items ?? []), entry], updatedAt: now };
      return {
        list: lists.map((l) => (l.id === target.id ? updated : l)),
        out: { item, list: updated, parent: under || undefined },
      };
    }
    const created = {
      id: randomUUID(),
      title: listTitle,
      date,
      items: [entry],
      createdAt: now,
      updatedAt: now,
    };
    return { list: [created, ...lists], out: { item, list: created, parent: under || undefined } };
  });
}

/**
 * Плоский обход дерева задач: {item, listId, listTitle, date, path}.
 * `date` — эффективный день задачи по правилу приложения: дата пункта, а если
 * её нет — дата списка (см. `it.date ?? c.date` в DashboardView).
 */
function flatten(lists) {
  const out = [];
  const walk = (items, list, prefix) => {
    for (const it of items ?? []) {
      out.push({
        item: it,
        listId: list.id,
        listTitle: (list.title ?? '').trim(),
        date: it.date ?? list.date ?? null,
        path: prefix ? `${prefix} / ${it.text}` : it.text,
      });
      if (it.subitems?.length) walk(it.subitems, list, prefix ? `${prefix} / ${it.text}` : it.text);
    }
  };
  for (const l of visible(lists)) walk(l.items, l, '');
  return out;
}

/** Меняет один пункт по id в дереве (рекурсивно). */
function treeUpdate(items, id, fn) {
  return (items ?? []).map((it) =>
    it.id === id
      ? fn(it)
      : it.subitems
        ? { ...it, subitems: treeUpdate(it.subitems, id, fn) }
        : it,
  );
}

function treeRemove(items, id) {
  return (items ?? [])
    .filter((it) => it.id !== id)
    .map((it) => (it.subitems ? { ...it, subitems: treeRemove(it.subitems, id) } : it));
}

/** Удаляет из дерева все пункты, чьи id перечислены (рекурсивно). */
function treeRemoveMany(items, ids) {
  return (items ?? [])
    .filter((it) => !ids.has(it.id))
    .map((it) => (it.subitems ? { ...it, subitems: treeRemoveMany(it.subitems, ids) } : it));
}

/** Все id пункта и его подпунктов — чтобы не подчинить задачу самой себе. */
function subtreeIds(item) {
  return [item.id, ...(item.subitems ?? []).flatMap(subtreeIds)];
}

/** Есть ли внутри пункта незакрытые подпункты (на любой глубине). */
function hasOpenSubitems(item) {
  return (item.subitems ?? []).some((it) => !it.done || hasOpenSubitems(it));
}

/**
 * Отбор выполненных задач для `task purge`.
 *
 * Выполненный родитель с незакрытыми подпунктами не удаляется: вместе с ним
 * пропали бы живые дела. Если родителя сносим — его подпункты уедут вместе с
 * ним, поэтому вглубь не спускаемся и второй раз их не считаем.
 *
 * `older` считает по дате задачи (своей или списка): времени выполнения в
 * данных нет, так что недатированные под этот срез не попадают.
 */
function collectPurge(lists, opts = {}) {
  const wanted = typeof opts.list === 'string' ? opts.list.trim() : null;
  const today = opts.today ?? toKey(new Date());
  const cutoff = opts.older == null ? null : toKey(addDays(fromKey(today), -opts.older));
  const gone = [];
  const kept = [];
  const walk = (items, l, prefix) => {
    for (const it of items ?? []) {
      const path = prefix ? `${prefix} / ${it.text}` : it.text;
      const entry = { item: it, listId: l.id, listTitle: (l.title ?? '').trim(), path };
      const date = it.date ?? l.date ?? null;
      const fits =
        !!it.done &&
        (!wanted || entry.listTitle === wanted) &&
        (!cutoff || (date != null && date <= cutoff));
      if (fits && !hasOpenSubitems(it)) {
        gone.push(entry);
        continue;
      }
      if (fits) kept.push(entry);
      if (it.subitems?.length) walk(it.subitems, l, path);
    }
  };
  for (const l of visible(lists)) walk(l.items, l, '');
  return { gone, kept };
}

/**
 * Находит задачи по id, по точному тексту или по подстроке (без учёта
 * регистра). Порядок важен: точное название бьёт подстроку, иначе «Вопросы»
 * цепляет «Собрать и разобрать вопросы» и правка уезжает не туда.
 */
function findTasks(lists, query) {
  const all = flatten(lists);
  const byId = all.filter((t) => t.item.id === query);
  if (byId.length) return byId;
  const q = query.trim().toLowerCase();
  const byText = all.filter((t) => t.item.text.trim().toLowerCase() === q);
  if (byText.length) return byText;
  return all.filter((t) => t.item.text.toLowerCase().includes(q));
}

/** Отмечает выполнение (или снимает отметку с --undo) / удаляет задачу. */
async function taskEdit(db, uid, query, action) {
  return mutateList(db, uid, 'checklists', (lists) => {
    const found = findTasks(lists, query).filter((t) =>
      action === 'done' ? !t.item.done : true,
    );
    if (found.length === 0) throw new Error(`не нашёл задачу по запросу: "${query}"`);
    if (found.length > 1) {
      const names = found.map((t) => `  · ${t.path}`).join('\n');
      throw new Error(`под запрос "${query}" подходит несколько задач:\n${names}`);
    }
    const t = found[0];
    const now = Date.now();
    const list = lists.map((l) => {
      if (l.id !== t.listId) return l;
      const items =
        action === 'rm'
          ? treeRemove(l.items, t.item.id)
          : treeUpdate(l.items, t.item.id, (it) =>
              action === 'done' ? completeTask(it) : { ...it, done: false },
            );
      return { ...l, items, updatedAt: now };
    });
    return { list, out: t };
  });
}

/**
 * Отметка «сделано» с учётом повтора (тот же расчёт, что toggleWithRepeat в
 * src/lib/tasks.ts): повторяющаяся задача не закрывается, а уезжает на
 * следующий срок — иначе её пришлось бы каждый раз заводить заново.
 */
function completeTask(it, today = toKey(new Date())) {
  const repeat = it.repeat ?? 'none';
  if (repeat === 'none') return { ...it, done: true };
  const from = it.date && it.date >= today ? it.date : today;
  const next = nextTaskDate(from, repeat);
  if (it.repeatUntil && next > it.repeatUntil) return { ...it, done: true };
  return { ...it, done: false, date: next, remindAt: null };
}

/** Следующий срок повторяющейся задачи (YYYY-MM-DD). */
function nextTaskDate(dateKey, repeat) {
  const [y, m, d] = dateKey.split('-').map(Number);
  if (repeat === 'daily') return toKey(addDays(fromKey(dateKey), 1));
  if (repeat === 'weekly') return toKey(addDays(fromKey(dateKey), 7));
  if (repeat === 'monthly') return toKey(new Date(y, m, d));
  if (repeat === 'yearly') return toKey(new Date(y + 1, m - 1, d));
  return dateKey;
}

/** Правка полей задачи на месте; `--list` переносит её в другой список. */
async function taskSet(db, uid, query, flags) {
  const patch = clean({
    text: typeof flags.text === 'string' ? flags.text : undefined,
    desc: typeof flags.desc === 'string' ? flags.desc : undefined,
    date: 'date' in flags ? parseDate(flags.date) : undefined,
    status: 'status' in flags ? (parseStatus(flags.status) ?? null) : undefined,
    waitingFor: typeof flags['waiting-for'] === 'string' ? flags['waiting-for'] : undefined,
    priority: 'priority' in flags ? (parsePriority(flags.priority) ?? null) : undefined,
    sizeMin: 'size' in flags ? (parseSize(flags.size) ?? null) : undefined,
    repeat: 'repeat' in flags ? parseRepeat(flags.repeat) : undefined,
    repeatUntil: 'until' in flags ? parseDate(flags.until) : undefined,
    remindAt: 'remind' in flags ? parseRemind(flags.remind) : undefined,
  });
  const tags = parseTags(flags.tag);
  const moveTo = typeof flags.list === 'string' ? flags.list.trim() : '';
  const under = typeof flags.under === 'string' ? flags.under.trim() : '';
  if (!Object.keys(patch).length && !tags.length && !moveTo && !under) {
    throw new Error('нечего менять: --text / --date / --remind / --tag / --status / --priority / --size / --repeat / --list / --under');
  }

  return mutateList(db, uid, 'checklists', (lists) => {
    const found = findTasks(lists, query);
    if (found.length === 0) throw new Error(`не нашёл задачу по запросу: "${query}"`);
    if (found.length > 1) {
      const names = found.map((t) => `  · ${t.path}`).join('\n');
      throw new Error(`под запрос "${query}" подходит несколько задач:\n${names}`);
    }
    const t = found[0];
    const now = Date.now();
    // null в patch означает «сбросить поле» (например, --priority normal).
    const apply = (it) => {
      const next = { ...it, ...patch };
      if (tags.length) next.tags = [...new Set([...(it.tags ?? []), ...tags])];
      for (const [k, v] of Object.entries(patch)) if (v === null) delete next[k];
      return next;
    };

    // --under: подчинить задачу другому пункту («Вопросы» внутри «Ислам»)
    // или, с none, вынуть её обратно в корень списка.
    if (under) {
      const moved = apply(t.item);
      const detach = isNone(under);
      let holder = null;
      if (!detach) {
        const mine = new Set(subtreeIds(t.item));
        const found = findTasks(lists, under).filter((p) => !mine.has(p.item.id));
        if (found.length === 0) throw new Error(`--under: не нашёл задачу «${under}»`);
        if (found.length > 1) {
          const names = found.map((p) => `  · ${p.path}`).join('\n');
          throw new Error(`под --under "${under}" подходит несколько задач:\n${names}`);
        }
        holder = found[0];
      }
      const targetListId = holder ? holder.listId : t.listId;
      let list = lists.map((l) =>
        l.id === t.listId ? { ...l, items: treeRemove(l.items, t.item.id), updatedAt: now } : l,
      );
      list = list.map((l) => {
        if (l.id !== targetListId) return l;
        const items = holder
          ? treeUpdate(l.items, holder.item.id, (it) => ({
              ...it,
              subitems: [...(it.subitems ?? []), moved],
            }))
          : [...(l.items ?? []), moved];
        return { ...l, items, updatedAt: now };
      });
      const target = list.find((l) => l.id === targetListId);
      return {
        list,
        out: {
          ...t,
          item: moved,
          listId: targetListId,
          listTitle: (target?.title ?? '').trim(),
          parent: holder ? holder.path : undefined,
        },
      };
    }

    if (!moveTo || moveTo === t.listTitle) {
      const list = lists.map((l) =>
        l.id === t.listId ? { ...l, items: treeUpdate(l.items, t.item.id, apply), updatedAt: now } : l,
      );
      return { list, out: { ...t, item: apply(t.item) } };
    }

    // Перенос: вынимаем из старого списка и кладём в целевой (создаём, если нет).
    const moved = apply(t.item);
    let list = lists.map((l) =>
      l.id === t.listId ? { ...l, items: treeRemove(l.items, t.item.id), updatedAt: now } : l,
    );
    const target = list.find((l) => !l.deleted && (l.title ?? '').trim() === moveTo && !l.date);
    if (target) {
      list = list.map((l) =>
        l.id === target.id ? { ...l, items: [...(l.items ?? []), moved], updatedAt: now } : l,
      );
    } else {
      list = [
        { id: randomUUID(), title: moveTo, date: null, items: [moved], createdAt: now, updatedAt: now },
        ...list,
      ];
    }
    return { list, out: { ...t, item: moved, listTitle: moveTo } };
  });
}

// ---------- События ----------

/** Виды повтора события (см. Repeat в types.ts). */
const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly'];

/** Проверяет значение --repeat; undefined означает «не задано». */
function parseRepeat(input) {
  if (typeof input !== 'string') return undefined;
  const s = input.trim().toLowerCase();
  if (!REPEATS.includes(s)) throw new Error(`повтор — одно из: ${REPEATS.join(', ')}`);
  return s;
}

async function eventAdd(db, uid, title, flags) {
  const ev = clean({
    id: randomUUID(),
    title,
    date: parseDate(flags.date ?? 'today') ?? toKey(new Date()),
    start: parseTime(flags.start),
    end: parseTime(flags.end),
    desc: typeof flags.desc === 'string' ? flags.desc : undefined,
    repeat: parseRepeat(flags.repeat),
    repeatUntil: 'until' in flags ? parseDate(flags.until) : undefined,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await mutateList(db, uid, 'events', (list) => ({ list: [ev, ...list], out: ev }));
  return ev;
}

/** Ищет событие по id или подстроке названия среди живых записей. */
function findEvents(events, query) {
  const byId = visible(events).filter((e) => e.id === query);
  if (byId.length) return byId;
  const q = query.toLowerCase();
  return visible(events).filter((e) => (e.title ?? '').toLowerCase().includes(q));
}

/** Одно событие по запросу; ошибка, если не найдено или найдено несколько. */
function oneEvent(events, query) {
  const found = findEvents(events, query);
  if (found.length === 0) throw new Error(`не нашёл событие: "${query}"`);
  if (found.length > 1) {
    throw new Error(
      `подходит несколько событий:\n${found.map((e) => `  · ${e.title} (${e.date})`).join('\n')}`,
    );
  }
  return found[0];
}

/** Локация — заметка типа 'location' (см. lib/locations.ts). Ищет по названию. */
async function findLocation(db, uid, query) {
  const data = await notesData(db, uid);
  const all = data.filter((n) => !n.deleted && n.type === 'location');
  const byId = all.filter((n) => n.id === query);
  if (byId.length) return byId[0];
  const q = query.toLowerCase();
  const hit = all.filter((n) => (n.title ?? '').toLowerCase().includes(q));
  if (hit.length === 0) throw new Error(`не нашёл локацию: "${query}"`);
  if (hit.length > 1) {
    throw new Error(`подходит несколько локаций:\n${hit.map((n) => `  · ${n.title}`).join('\n')}`);
  }
  return hit[0];
}

/** Повторы: попадает ли событие на день (упрощённая версия recurrence.ts). */
function eventOnDay(ev, key) {
  if (ev.date === key) return true;
  const repeat = ev.repeat ?? 'none';
  if (repeat === 'none') return false;
  if (key < ev.date) return false;
  if (ev.repeatUntil && key > ev.repeatUntil) return false;
  const a = fromKey(ev.date);
  const b = fromKey(key);
  if (repeat === 'daily') return true;
  if (repeat === 'weekly') return a.getDay() === b.getDay();
  if (repeat === 'monthly') return a.getDate() === b.getDate();
  if (repeat === 'yearly') return a.getDate() === b.getDate() && a.getMonth() === b.getMonth();
  return false;
}

// ---------- Финансы ----------
//
// Подколлекция users/{uid}/finance, по документу на запись (см. lib/finance.ts).
// Валюта в приложении одна на всё (localStorage `ndc.currency`), у записи
// своего поля валюты нет — если сумма в другой валюте, это пишется в note.
//
// Суммы храним целыми: приложение всё равно показывает их округлёнными
// (formatMoney), а дробные хвосты после пересчёта по курсу только мешают
// сверять учёт с записками контрагентов.

const FIN_KINDS = ['expense', 'income', 'lent', 'borrowed', 'return_in', 'return_out'];

/** Вклад записи в баланс: + мне должны, − я должен (как debtSign). */
function debtSign(kind) {
  if (kind === 'lent' || kind === 'return_out') return 1;
  if (kind === 'borrowed' || kind === 'return_in') return -1;
  return 0;
}

/** Деньги для вывода: до копеек, без хвостов двоичной дроби (653.47999… → 653.48). */
function money(n) {
  return String(Math.round(n * 100) / 100);
}

const FIN_LABEL = {
  expense: 'Расход',
  income: 'Доход',
  lent: 'Дал в долг',
  borrowed: 'Взял в долг',
  return_in: 'Мне вернули',
  return_out: 'Я вернул',
};

async function financeAdd(db, uid, flags) {
  const kind = String(flags.kind ?? 'lent');
  if (!FIN_KINDS.includes(kind)) {
    throw new Error(`вид записи — одно из: ${FIN_KINDS.join(', ')}`);
  }
  const amount = Math.round(Number(flags.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('нужна положительная сумма: --amount 200');
  }
  if (debtSign(kind) !== 0 && !flags.person) {
    throw new Error('для долга нужен контрагент: --person "Имя"');
  }
  const now = Date.now();
  const entry = clean({
    id: randomUUID(),
    kind,
    amount,
    date: parseDate(flags.date ?? 'today') ?? toKey(new Date()),
    person: typeof flags.person === 'string' ? flags.person : undefined,
    category: typeof flags.category === 'string' ? flags.category : '',
    note: typeof flags.note === 'string' ? flags.note : '',
    createdAt: now,
    updatedAt: now,
    deleted: false,
  });
  await db.doc(`users/${uid}/finance/${entry.id}`).set(entry);
  return entry;
}

/** Ищет запись финансов по id либо по подстроке в контрагенте/примечании. */
function findFinance(entries, query) {
  const byId = entries.filter((e) => e.id === query);
  if (byId.length) return byId;
  const q = query.toLowerCase();
  return entries.filter((e) =>
    `${e.person ?? ''} ${e.note ?? ''} ${e.amount}`.toLowerCase().includes(q),
  );
}

/** Правка записи финансов на месте: id и createdAt сохраняются. */
async function financeSet(db, uid, query, flags) {
  const found = findFinance(await financeAll(db, uid), query);
  if (found.length === 0) throw new Error(`не нашёл запись финансов: "${query}"`);
  if (found.length > 1) {
    const rows = found.map((e) => `  · ${e.date} ${e.person ?? ''} ${e.amount} ${e.note ?? ''}`);
    throw new Error(`подходит несколько записей:\n${rows.join('\n')}`);
  }
  const e = found[0];
  const patch = clean({
    amount: 'amount' in flags ? Math.round(Number(flags.amount)) : undefined,
    date: 'date' in flags ? parseDate(flags.date) : undefined,
    person: typeof flags.person === 'string' ? flags.person : undefined,
    note: typeof flags.note === 'string' ? flags.note : undefined,
    kind: typeof flags.kind === 'string' ? flags.kind : undefined,
    updatedAt: Date.now(),
  });
  if (patch.amount !== undefined && (!Number.isFinite(patch.amount) || patch.amount <= 0)) {
    throw new Error('сумма должна быть положительным числом');
  }
  if (patch.kind !== undefined && !FIN_KINDS.includes(patch.kind)) {
    throw new Error(`вид записи — одно из: ${FIN_KINDS.join(', ')}`);
  }
  if (Object.keys(patch).length === 1) {
    throw new Error('нечего менять: укажи --amount / --date / --note / --person / --kind');
  }
  await db.doc(`users/${uid}/finance/${e.id}`).set(patch, { merge: true });
  return { before: e, after: { ...e, ...patch } };
}

/** Мягкое удаление записи финансов (надгробие — чтобы дошло до устройств). */
async function financeRemove(db, uid, query) {
  const found = findFinance(await financeAll(db, uid), query);
  if (found.length === 0) throw new Error(`не нашёл запись финансов: "${query}"`);
  if (found.length > 1) {
    const rows = found.map((e) => `  · ${e.date} ${e.person ?? ''} ${e.amount} ${e.note ?? ''}`);
    throw new Error(`подходит несколько записей:\n${rows.join('\n')}`);
  }
  const e = found[0];
  await db.doc(`users/${uid}/finance/${e.id}`).set(
    { deleted: true, updatedAt: Date.now() },
    { merge: true },
  );
  return e;
}

async function financeAll(db, uid) {
  const snap = await db.collection(`users/${uid}/finance`).get();
  return snap.docs.map((d) => d.data()).filter((e) => !e.deleted);
}

/** Балансы по контрагентам: >0 — должны мне, <0 — должен я. */
function personBalances(entries) {
  const m = new Map();
  for (const e of entries) {
    if (!debtSign(e.kind) || !e.person) continue;
    const cur = m.get(e.person) ?? { net: 0, last: '' };
    cur.net += debtSign(e.kind) * e.amount;
    if (e.date > cur.last) cur.last = e.date;
    m.set(e.person, cur);
  }
  return [...m.entries()]
    .map(([person, v]) => ({ person, ...v }))
    .sort((a, b) => a.person.localeCompare(b.person));
}

// ---------- Заметки ----------

/** Виды записей дневника здоровья (см. HealthKind в types.ts). */
const HEALTH_KINDS = ['meal', 'med', 'metric', 'lab', 'symptom', 'other'];

/** Справочник показателей — тот же файл, что читает приложение
 *  (src/lib/metrics.json), чтобы нормы и цели не разъезжались. */
const METRICS_CATALOG = JSON.parse(
  readFileSync(new URL('../src/lib/metrics.json', import.meta.url), 'utf8'),
);
const METRICS = METRICS_CATALOG.items;
const WATCH_LABS = METRICS_CATALOG.watch ?? [];

/** Показатель по коду, синониму или началу названия. */
function findMetric(q) {
  if (!q) return null;
  const s = String(q).toLowerCase();
  return (
    METRICS.find((m) => m.code === s) ??
    METRICS.find((m) => (m.aliases ?? []).includes(s)) ??
    METRICS.find((m) => m.label.toLowerCase().startsWith(s)) ??
    null
  );
}

/** Оценка значения: вне нормы и вне цели — bad, что-то одно — warn. */
function metricStatus(def, value) {
  const inNorm =
    (def.normLow == null || value >= def.normLow) && (def.normHigh == null || value <= def.normHigh);
  const hasGoal = def.goalMin != null || def.goalMax != null;
  // Без личной цели судим по норме: вышел за референс — красный.
  if (!hasGoal) return inNorm ? 'ok' : 'bad';
  const inGoal =
    (def.goalMin == null || value >= def.goalMin) && (def.goalMax == null || value <= def.goalMax);
  if (!inNorm && !inGoal) return 'bad';
  if (!inNorm || !inGoal) return 'warn';
  return 'ok';
}

const STATUS_MARK = { ok: '🟢', warn: '🟡', bad: '🔴' };

function metricRange(def) {
  const parts = [];
  if (def.normLow != null && def.normHigh != null) parts.push(`норма ${def.normLow}–${def.normHigh}`);
  else if (def.normHigh != null) parts.push(`норма <${def.normHigh}`);
  else if (def.normLow != null) parts.push(`норма >${def.normLow}`);
  if (def.goalMax != null) parts.push(`цель <${def.goalMax}`);
  else if (def.goalMin != null) parts.push(`цель >${def.goalMin}`);
  return parts.join(' · ');
}

function fmtMetric(def, n) {
  const d = def.decimals ?? 0;
  const v = Number(n.value ?? 0).toFixed(d);
  return def.pair && n.value2 != null ? `${v}/${Number(n.value2).toFixed(d)}` : v;
}

/** ---- Локация боли: короткий код → фраза для врача ----
 *  Диктовка «лево СП Д+3» разворачивается в «левая боковая область по средней
 *  подмышечной линии, на 3 см выше рёберной дуги». Смысл системы в том, чтобы
 *  два эпизода в разные дни можно было сравнить, а не пересказать заново. */
const SITE_SIDES = {
  л: 'слева',
  лево: 'слева',
  left: 'слева',
  п: 'справа',
  право: 'справа',
  right: 'справа',
};

const SITE_LINES = {
  ц: ['срединной линии', 'по центру живота'],
  пс: ['окологрудинной (парастернальной) линии', 'между центром и линией соска'],
  ск: ['среднеключичной линии', 'вниз от середины ключицы'],
  пп: ['передней подмышечной линии', 'по переднему краю подмышки'],
  сп: ['средней подмышечной линии', 'ровно сбоку, «в профиль»'],
  зп: ['задней подмышечной линии', 'по заднему краю подмышки'],
  лп: ['лопаточной линии', 'сзади, под лопаткой'],
};

/** Уровень: Д±N (рёберная дуга), П±N (пупок), РN (ребро). */
function parseSiteLevel(raw) {
  const s = String(raw).toLowerCase().replace(/\s+/g, '').replace('−', '-');
  let m = /^([дп])([+-])(\d+)$/.exec(s);
  if (m) {
    const anchor = m[1] === 'д' ? 'рёберной дуги' : 'пупка';
    const dir = m[2] === '+' ? 'выше' : 'ниже';
    return `на ${m[3]} см ${dir} ${anchor}`;
  }
  m = /^р(\d+)$/.exec(s);
  if (m) return `на уровне ${m[1]}-го ребра`;
  if (s === 'д') return 'по рёберной дуге';
  if (s === 'п') return 'на уровне пупка';
  return null;
}

/** «л-сп-д+3» или «лево сп д+3» → фраза для врача. */
function parseSite(raw) {
  // Сторона и линия — первые два слова, всё остальное целиком уровень: в нём
  // самом бывает дефис («п-4»), поэтому по дефисам его резать нельзя.
  const m = /^(\S+?)[-\s,]+(\S+?)(?:[-\s,]+(.+))?$/.exec(String(raw).toLowerCase().trim());
  const parts = m ? [m[1], m[2], m[3] ?? ''] : [String(raw).toLowerCase().trim(), '', ''];
  const side = SITE_SIDES[parts[0]];
  const line = SITE_LINES[parts[1]];
  const level = parts[2] ? parseSiteLevel(parts[2]) : null;
  if (!side || !line) {
    throw new Error(
      'локация: <сторона> <линия> <уровень>, напр. "л сп д+3". ' +
        `Стороны: л, п. Линии: ${Object.keys(SITE_LINES).join(', ')}. ` +
        'Уровень: д+3, д-4, п+2, р10.',
    );
  }
  const code = [parts[0], parts[1], parts[2]].filter(Boolean).join('-').toUpperCase();
  const words = `${side}, по ${line[0]}${level ? `, ${level}` : ''}`;
  return { code, words };
}

/** Все заметки пользователя (без надгробий). */
async function readNotes(db, uid) {
  return (await notesData(db, uid)).filter((n) => !n.deleted);
}

function daysBetweenKeys(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

/** Состояние курса препарата — та же логика, что в src/lib/meds.ts. */
function courseStateOf(notes, course, todayKey) {
  const every = course.everyDays > 0 ? course.everyDays : 7;
  const perPen = course.dosesPerPen > 0 ? course.dosesPerPen : 0;
  const shots = notes
    .filter(
      (n) =>
        n.health === 'med' &&
        n.code === course.code &&
        n.date &&
        (!course.penStart || n.date >= course.penStart),
    )
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const taken = shots.length;
  const lastDate = taken ? shots[taken - 1].date : null;
  const left = perPen ? Math.max(0, perPen - taken) : 0;
  const shiftKey = (key, n) => toKey(addDays(new Date(key + 'T00:00:00'), n));
  const nextDate = lastDate ? shiftKey(lastDate, every) : (course.penStart ?? null);
  const buyBy = perPen && nextDate ? shiftKey(nextDate, every * left) : null;
  return { taken, left, lastDate, nextDate, buyBy, overdue: !!nextDate && nextDate < todayKey };
}

/** Папка дневника здоровья: записи висят в ней связью child (lib/health.ts). */
const HEALTH_FOLDER_ID = 'health-folder';

/** Папка «Места»: локации висят в ней такой же связью (lib/locations.ts). */
const LOCATIONS_FOLDER_ID = 'places-folder';

/** Папка «Контакты»: персоны висят в ней связью child (lib/persons.ts). */
const CONTACTS_FOLDER_ID = 'contacts-folder';

/** Способы связи в карточке персоны (ContactType в types.ts). */
const CONTACT_TYPES = ['phone', 'whatsapp', 'telegram', 'email', 'other'];

/**
 * Заводит персону в справочнике: заметка типа 'person' плюс связь с папкой
 * «Контакты» — ровно как DirectoryView.addPerson в приложении. Без связи
 * карточка осталась бы «бесхозной» и в справочнике не показалась.
 *
 * Если персона с таким именем есть — дописывает недостающие контакты, а не
 * плодит вторую карточку (имена в финансах сходятся по строке).
 */
async function personAdd(db, uid, name, flags) {
  const wanted = [];
  for (const type of CONTACT_TYPES) {
    const raw = flags[type];
    if (typeof raw !== 'string') continue;
    for (const value of raw.split(',').map((v) => v.trim()).filter(Boolean)) {
      wanted.push({ type, value });
    }
  }
  const key = (c) => `${c.type}:${c.value.replace(/\s+/g, '').toLowerCase()}`;
  const now = Date.now();

  const data = await notesData(db, uid);
  const notes = data.filter((n) => !n.deleted);
  const existing = notes.find(
    (n) => n.type === 'person' && (n.title ?? '').trim().toLowerCase() === name.trim().toLowerCase(),
  );

  if (!notes.some((n) => n.id === CONTACTS_FOLDER_ID)) {
    await db.doc(`users/${uid}/notes/${CONTACTS_FOLDER_ID}`).set({
      id: CONTACTS_FOLDER_ID,
      title: 'Контакты',
      body: '',
      type: 'folder',
      date: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  // --folder кладёт карточку ещё и в свою папку («Семья»), не забирая её из
  // «Контактов»: у заметки может быть несколько родителей.
  const extraFolder =
    typeof flags.folder === 'string' ? await ensureFolder(db, uid, flags.folder) : null;

  if (existing) {
    const contacts = [...(existing.contacts ?? [])];
    const have = new Set(contacts.map(key));
    const added = wanted.filter((c) => !have.has(key(c)));
    if (added.length) {
      contacts.push(...added);
      await db.doc(`users/${uid}/notes/${existing.id}`).set({ ...existing, contacts, updatedAt: now });
    }
    if (extraFolder) await linkChild(db, uid, extraFolder, existing.id);
    return { person: { ...existing, contacts }, added, created: false };
  }

  const person = clean({
    id: randomUUID(),
    title: name,
    body: typeof flags.body === 'string' ? flags.body : '',
    type: 'person',
    date: null,
    contacts: wanted.length ? wanted : undefined,
    createdAt: now,
    updatedAt: now,
  });
  await db.doc(`users/${uid}/notes/${person.id}`).set(person);
  const rel = {
    id: randomUUID(),
    from: CONTACTS_FOLDER_ID,
    to: person.id,
    type: 'child',
    position: 0,
    createdAt: now,
    updatedAt: now,
  };
  await db.doc(`users/${uid}/relations/${rel.id}`).set(rel);
  if (extraFolder) await linkChild(db, uid, extraFolder, person.id);
  return { person, added: wanted, created: true };
}

/** Категории локаций — держать в согласии с CATEGORY_GROUPS в lib/locations.ts. */
const LOCATION_CATEGORIES = [
  'Кафе',
  'Ресторан',
  'Сладости',
  'Магазин',
  'Рынок',
  'Продукты',
  'Парк',
  'Пляж',
  'Аквапарк',
  'Развлечения',
  'Отдых',
  'Спорт',
  'Достопримечательность',
  'Музей',
  'Природа',
  'Отель',
  'Мечеть',
  'Зиярат',
  'Аптека',
  'Клиника',
  'Больница',
  'Банк',
  'Госуслуги',
  'Сервис',
  'Заправка',
  'Парковка',
  'Транспорт',
  'Дом',
  'Работа',
  'Учёба',
  'Другое',
];

/**
 * Находит папку заметок по названию, а если её нет — заводит. Папка в этом
 * приложении — обычная заметка с type: 'folder', вложения держатся связью
 * 'child' (NotesExplorer строит дерево именно так).
 */
async function ensureFolder(db, uid, title) {
  const name = title.trim();
  if (!name) throw new Error('--folder: нужно название папки');
  const data = await notesData(db, uid);
  const existing = data
    .find(
      (n) =>
        !n.deleted && n.type === 'folder' && (n.title ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
  if (existing) return existing.id;
  const now = Date.now();
  const id = randomUUID();
  await db.doc(`users/${uid}/notes/${id}`).set({
    id,
    title: name,
    body: '',
    type: 'folder',
    date: null,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/**
 * Находит карточку человека по имени. Карточка — заметка с type: 'person';
 * к ней той же связью 'child' цепляются документы, а теперь и обычные заметки,
 * чтобы всё про человека лежало в одном месте, а не расползалось по папкам.
 */
async function findPersonId(db, uid, name) {
  const wanted = name.trim().toLowerCase();
  if (!wanted) throw new Error('--person: нужно имя');
  const data = await notesData(db, uid);
  const person = data
    .find((n) => !n.deleted && n.type === 'person' && (n.title ?? '').trim().toLowerCase() === wanted);
  if (!person) throw new Error(`--person: карточки «${name}» нет, заведи её через person add`);
  return person.id;
}

/** Вешает заметку на родителя связью 'child', если такой связи ещё нет. */
async function linkChild(db, uid, parentId, childId) {
  const snap = await db.collection(`users/${uid}/relations`).get();
  const has = snap.docs
    .map((d) => d.data())
    .some((r) => !r.deleted && r.type === 'child' && r.from === parentId && r.to === childId);
  if (has) return false;
  const now = Date.now();
  const rel = { id: randomUUID(), from: parentId, to: childId, type: 'child', createdAt: now, updatedAt: now };
  await db.doc(`users/${uid}/relations/${rel.id}`).set(rel);
  return true;
}

/** Снимает связь 'child' надгробием — чтобы удаление доехало до телефона. */
async function unlinkChild(db, uid, parentId, childId) {
  const snap = await db.collection(`users/${uid}/relations`).get();
  const hits = snap.docs
    .map((d) => d.data())
    .filter((r) => !r.deleted && r.type === 'child' && r.from === parentId && r.to === childId);
  for (const r of hits) {
    await db.doc(`users/${uid}/relations/${r.id}`).set({ deleted: true, updatedAt: Date.now() }, { merge: true });
  }
  return hits.length;
}

/** Папка или карточка человека по названию — общий разбор для --folder/--person/--detach. */
async function holderId(db, uid, title) {
  const wanted = title.trim().toLowerCase();
  const data = await notesData(db, uid);
  const holder = data
    .find(
      (n) => !n.deleted && ['folder', 'person'].includes(n.type) && (n.title ?? '').trim().toLowerCase() === wanted,
    );
  if (!holder) throw new Error(`нет папки или карточки «${title}»`);
  return holder.id;
}

async function noteAdd(db, uid, title, flags, bucket) {
  const now = Date.now();
  const health = typeof flags.health === 'string' ? flags.health : undefined;
  if (health && !HEALTH_KINDS.includes(health)) {
    throw new Error(`вид записи здоровья — одно из: ${HEALTH_KINDS.join(', ')}`);
  }
  const type = typeof flags.type === 'string' ? flags.type : 'note';
  const isLocation = type === 'location';
  if ('expires' in flags && type !== 'document') {
    throw new Error('--expires только у документов: добавь --type document');
  }
  if ('number' in flags && type !== 'document') {
    throw new Error('--number только у документов: добавь --type document');
  }
  const category = typeof flags.category === 'string' ? flags.category : undefined;
  if (isLocation && category && !LOCATION_CATEGORIES.includes(category)) {
    throw new Error(`категория локации — одна из: ${LOCATION_CATEGORIES.join(', ')}`);
  }
  const note = clean({
    id: randomUUID(),
    title,
    body: typeof flags.body === 'string' ? flags.body : '',
    type,
    // Запись здоровья всегда привязана ко дню: без даты она не попадёт ни в
    // дневник, ни в сводку. Поэтому по умолчанию — сегодня.
    date: 'date' in flags ? parseDate(flags.date) : health ? toKey(new Date()) : null,
    time: 'time' in flags ? parseTime(flags.time) : undefined,
    health,
    // Адрес локации: ссылка на карту либо текст (см. mapLink в lib/locations.ts).
    address: typeof flags.address === 'string' ? flags.address : isLocation ? '' : undefined,
    // Город: по нему справочник группирует места (locationsByCity).
    city: typeof flags.city === 'string' ? flags.city : isLocation ? '' : undefined,
    category: category ?? (isLocation ? 'Другое' : undefined),
    // Срок документа (виза, паспорт) — чтобы заводить карточку документа одной
    // командой, а не «добавил, потом проставил срок».
    expires: 'expires' in flags ? parseDate(flags.expires) : undefined,
    // Номер документа — отдельным полем, а не внутри описания: вкладка
    // «Документы» показывает его строкой с кнопкой «копировать».
    docNumber: typeof flags.number === 'string' ? flags.number.trim() : undefined,
    // Где задействован номер телефона: «WhatsApp; Telegram; Ziraat».
    usedIn: typeof flags.used === 'string' ? splitUsed(flags.used) : undefined,
    createdAt: now,
    updatedAt: now,
  });
  // Фото по ссылке: скачиваем и кладём в Storage, чтобы место сразу было с
  // обложкой (ссылка на чужой хост со временем протухает).
  if (typeof flags.file === 'string' && bucket) {
    note.attachments = [await uploadFile(bucket, uid, flags.file)];
  } else if (typeof flags.photo === 'string' && bucket) {
    const att = await uploadPhotoFromUrl(bucket, uid, flags.photo, `${title}.jpg`);
    note.attachments = [att];
  }
  await db.doc(`users/${uid}/notes/${note.id}`).set(note);

  // Записи здоровья и локации лежат в своих служебных папках — приложение
  // собирает их именно оттуда, без связи запись останется «бесхозной».
  // Обычную заметку можно положить в любую папку по названию: --folder «Идеи».
  // Родителей может быть несколько: дерево в NotesExplorer это умеет и само
  // показывает, сколько у заметки родителей. Так «Хаммад · зуб» лежит и на
  // карточке сына, и в папке «Здоровье семьи», не размножаясь копиями.
  const parents = [];
  if (health) parents.push(HEALTH_FOLDER_ID);
  else if (isLocation) parents.push(LOCATIONS_FOLDER_ID);
  if (typeof flags.folder === 'string') parents.push(await ensureFolder(db, uid, flags.folder));
  if (typeof flags.person === 'string') parents.push(await findPersonId(db, uid, flags.person));
  for (const parent of parents) await linkChild(db, uid, parent, note.id);
  return note;
}

/** Ищет заметку по id или по подстроке заголовка. */
async function findNotes(db, uid, query) {
  const data = await notesData(db, uid);
  const all = data.filter((n) => !n.deleted);
  const byId = all.filter((n) => n.id === query);
  if (byId.length) return byId;
  const q = query.toLowerCase();
  return all.filter((n) => (n.title ?? '').toLowerCase().includes(q));
}

/** Одна заметка по запросу; ошибка, если не найдена или найдено несколько. */
async function oneNote(db, uid, query) {
  const found = await findNotes(db, uid, query);
  if (found.length === 0) throw new Error(`не нашёл заметку: "${query}"`);
  if (found.length > 1) {
    const rows = found.map((n) => `  · ${n.title} (${n.type ?? 'note'}, id=${n.id})`);
    throw new Error(`подходит несколько заметок:\n${rows.join('\n')}`);
  }
  return found[0];
}

/**
 * Лента заметок. С `parent` — только вложения этой папки или карточки человека
 * (связь 'child'), чтобы можно было спросить «что есть по Хаммаду» и не
 * вычитывать всю базу глазами.
 */
/** «WhatsApp; Telegram» или по строке → список, пустые выкидываем. */
function splitUsed(text) {
  return text.split(/[\n;]/).map(s => s.trim()).filter(Boolean);
}

async function noteList(db, uid, limit, parent) {
  const data = await notesData(db, uid);
  const notes = data.filter((n) => !n.deleted);
  let pool = notes;
  if (parent) {
    const wanted = parent.trim().toLowerCase();
    const holder = notes.find(
      (n) => ['folder', 'person'].includes(n.type) && (n.title ?? '').trim().toLowerCase() === wanted,
    );
    if (!holder) throw new Error(`--folder: нет папки или карточки «${parent}»`);
    const rels = await db.collection(`users/${uid}/relations`).get();
    const kids = new Set(
      rels.docs
        .map((d) => d.data())
        .filter((r) => !r.deleted && r.type === 'child' && r.from === holder.id)
        .map((r) => r.to),
    );
    pool = notes.filter((n) => kids.has(n.id));
  }
  return pool.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, limit);
}

// ---------- База знаний: ссылки между заметками (docs/ЗАМЕТКИ.md) ----------

/** Заметку переименовали — переписать ссылки на старое название во всех заметках,
 *  как делает приложение. `all` — заметки до переименования (Map id → заметка или массив). */
async function rewriteLinks(db, uid, all, noteId, oldTitle, newTitle) {
  const list = Array.isArray(all) ? all : [...all.values()];
  const patches = planRename(buildIndex(list.filter((n) => !n.deleted)), noteId, oldTitle, newTitle);
  if (!patches.length) return 0;
  const batch = db.batch();
  const now = Date.now();
  for (const p of patches) {
    batch.set(db.doc(`users/${uid}/notes/${p.id}`), clean({ body: p.body, props: p.props, updatedAt: now }), { merge: true });
  }
  await batch.commit();
  return patches.length;
}

async function allNotes(db, uid) {
  return (await notesData(db, uid)).filter((n) => !n.deleted);
}

// ---------- Мост для окна «Быстрые заметки» ----------

const QUICK_FOLDER = 'Быстрые заметки';
const VOICE_FOLDER = 'Голосом';

/**
 * Постоянная связь для окна ~/projects/apps/zametki: оно запускает `bridge` один раз
 * и держит открытым — запуск секретаря стоит ~5 с, на каждую заметку столько не ждать.
 * Вход — JSON-строки на stdin: {op:'put', ref, id, folder:'quick'|'voice', fields}
 * (слить поля в заметку, новую — повесить в папку), {op:'delete', ref, id} (надгробие),
 * {op:'download', ref, path, to} (файл из хранилища — запись голоса с телефона — в файл `to`)
 * и {op:'rmfile', ref, path} (стереть файл из хранилища: звук после распознавания не храним).
 * Выход — JSON-строки: {event:'ready'}, {event:'ok', ref}, {event:'fail', ref, message},
 * {event:'notes', notes:[…, folder]} — весь список обеих папок при каждом его изменении,
 * {event:'dictations', jobs:[{noteId, id, path, type, lang}]} — диктовки из приложения в любые заметки
 * (окно отвечает {op:'dictated', ref, noteId, id, text, error?}),
 * в том числе после правки с телефона.
 *
 * Окно «База» (вся база знаний на компьютере, notoducal: src/desktop/): {op:'base', ref, since} —
 * прислать заметки с `updatedAt` позже `since` (0 — все) и все связи пачками
 * {event:'base', notes?, relations?}, в конце {event:'base', done:true}; дальше — только изменённое,
 * тем же событием. {op:'base-put', ref, notes?, relations?} — записать целиком, если в базе
 * не новее (последнее изменение побеждает). {op:'upload', ref, file} — файл с диска в хранилище,
 * в ответе ok — `attachment` для заметки.
 *
 * Значок помидора в трее: {event:'pomodoro', run} — идущий таймер приложения
 * (users/{uid}/live/pomodoro: phase, endsAt, pausedLeft, text), при каждом его изменении.
 */
async function notesBridge(db, uid, bucket) {
  const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const quick = await ensureFolder(db, uid, QUICK_FOLDER);
  const voice = await ensureFolder(db, uid, VOICE_FOLDER);
  await linkChild(db, uid, quick, voice);
  const folderId = { quick, voice };

  let notes = null;
  let rels = null;
  let last = '';
  const publish = () => {
    if (!notes || !rels) return;
    const where = new Map();
    for (const r of rels) {
      if (r.deleted || r.type !== 'child' || r.to === voice) continue;
      if (r.from === voice) where.set(r.to, 'voice');
      else if (r.from === quick && !where.has(r.to)) where.set(r.to, 'quick');
    }
    const list = [];
    for (const [id, folder] of where) {
      const n = notes.get(id);
      if (n && !n.deleted) list.push({ ...n, folder });
    }
    const text = JSON.stringify(list);
    if (text === last) return;
    last = text;
    say({ event: 'notes', notes: list });
  };
  // Диктовка в любую заметку из приложения: запись лежит в хранилище, в тексте — метка
  // `%%🎤:id%%` на месте курсора, в заметке — `dictations: [{id, path, type, lang, at}]`.
  // Окно распознаёт и отвечает командой `dictated` (ниже) — текст встаёт на место метки.
  let lastJobs = '';
  const publishJobs = () => {
    const jobs = [];
    for (const n of notes.values()) {
      if (n.deleted || !Array.isArray(n.dictations)) continue;
      for (const d of n.dictations) if (d?.id && d?.path) jobs.push({ noteId: n.id, ...d });
    }
    const text = JSON.stringify(jobs);
    if (text === lastJobs) return;
    lastJobs = text;
    say({ event: 'dictations', jobs });
  };
  // Окно «База»: после подписки получает всё, потом — только изменённое
  let base = false;
  let baseSince = null; // подписались, а списка ещё нет — отдать, когда придёт
  const sendBase = (since) => {
    const list = [...notes.values()].filter((n) => (n.updatedAt ?? 0) > since);
    for (let i = 0; i < list.length; i += 300) say({ event: 'base', notes: list.slice(i, i + 300) });
    say({ event: 'base', relations: rels });
    say({ event: 'base', done: true });
    base = true;
    baseSince = null;
  };
  const changed = (snap) => snap.docChanges().filter((c) => c.type !== 'removed').map((c) => c.doc.data());
  // Подписка после ошибки мертва — мост выходит, окно запускает его заново (hranilishche.py,
  // через 30 с), а «База» подписывается снова с того же места. Раньше мост оставался жить без
  // подписки, и окно молча переставало видеть правки с телефона.
  const restart = (why) => {
    process.stderr.write(`${why} — мост перезапускается\n`);
    setTimeout(() => process.exit(3), 200);
  };
  const fail = (err) => {
    say({ event: 'error', message: String(err?.message ?? err) });
    restart(`подписка оборвалась: ${err?.message ?? err}`);
  };
  // Подписка может и замереть без всякой ошибки (сон компьютера, обрыв сети): 21.11.2026 окно
  // трое суток не получало правок с телефона, хотя мост был жив. Раз в 2 минуты сверяем самое
  // свежее изменение в базе с тем, что пришло подпиской; отстаёт две проверки подряд — заново.
  let behind = 0;
  setInterval(async () => {
    if (!notes) return;
    try {
      const top = (await db.collection(`users/${uid}/notes`).orderBy('updatedAt', 'desc').limit(1).get()).docs[0];
      if (top && (notes.get(top.id)?.updatedAt ?? -1) < (top.data().updatedAt ?? 0)) {
        if (++behind >= 2) restart('подписка на облако замерла');
      } else behind = 0;
    } catch {
      // сети нет — проверим в следующий раз
    }
  }, 2 * 60_000).unref();
  db.collection(`users/${uid}/notes`).onSnapshot((snap) => {
    const first = notes === null;
    notes = new Map(snap.docs.map((d) => [d.id, d.data()]));
    publish();
    publishJobs();
    if (baseSince !== null && rels) sendBase(baseSince);
    else if (base && !first) {
      const list = changed(snap);
      if (list.length) say({ event: 'base', notes: list });
    }
  }, fail);
  db.collection(`users/${uid}/relations`).onSnapshot((snap) => {
    const first = rels === null;
    rels = snap.docs.map((d) => d.data());
    publish();
    if (baseSince !== null && notes) sendBase(baseSince);
    else if (base && !first) {
      const list = changed(snap);
      if (list.length) say({ event: 'base', relations: list });
    }
  }, fail);
  db.doc(`users/${uid}/live/pomodoro`).onSnapshot((snap) => {
    say({ event: 'pomodoro', run: snap.data() ?? null });
  }, fail);
  /** Записать целиком, если в базе не новее. */
  const putNewer = async (path, items) => {
    for (let i = 0; i < items.length; i += 200) {
      const chunk = items.slice(i, i + 200).map((x) => JSON.parse(JSON.stringify(x))); // без undefined
      const refs = chunk.map((x) => db.doc(`users/${uid}/${path}/${x.id}`));
      await db.runTransaction(async (tr) => {
        const docs = await tr.getAll(...refs);
        docs.forEach((d, j) => {
          if (d.exists && (d.data().updatedAt ?? 0) > (chunk[j].updatedAt ?? 0)) return;
          tr.set(refs[j], chunk[j]);
        });
      });
    }
  };
  say({ event: 'ready' });

  const { createInterface } = await import('node:readline');
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let cmd;
    let answer = {}; // что приложить к ответу ok (upload — само вложение)
    try {
      cmd = JSON.parse(line);
      const ref = db.doc(`users/${uid}/notes/${cmd.id}`);
      if (cmd.op === 'put') {
        const was = await ref.get();
        const now = Date.now();
        await ref.set(
          clean({
            id: cmd.id,
            type: 'note',
            date: null,
            createdAt: was.exists ? undefined : now,
            ...cmd.fields,
            deleted: false,
            updatedAt: cmd.fields.updatedAt ?? now,
          }),
          { merge: true },
        );
        if (!was.exists || was.data().deleted) await linkChild(db, uid, folderId[cmd.folder] ?? quick, cmd.id);
        // заголовок быстрой заметки — её первая строка: поправили её — ссылки на старый переписать
        const oldTitle = was.exists ? was.data().title : '';
        if (oldTitle && cmd.fields.title && oldTitle !== cmd.fields.title && notes) {
          await rewriteLinks(db, uid, notes, cmd.id, oldTitle, cmd.fields.title);
        }
      } else if (cmd.op === 'dictated') {
        // распознанная диктовка — на место метки; нет метки (текст уже сохранили без неё) — в конец
        const noteRef = db.doc(`users/${uid}/notes/${cmd.noteId}`);
        let path = '';
        await db.runTransaction(async (tr) => {
          const doc = await tr.get(noteRef);
          if (!doc.exists) return;
          const n = doc.data();
          const job = (n.dictations ?? []).find((d) => d.id === cmd.id);
          if (!job) return;
          path = job.path ?? '';
          const text = String(cmd.text ?? '').trim();
          const marker = `%%🎤:${cmd.id}%%`;
          const old = n.body ?? '';
          const body = old.includes(marker) ? old.replace(marker, text) : text ? `${old.trimEnd()}${old.trim() ? '\n\n' : ''}${text}` : old;
          const patch = {
            body,
            dictations: (n.dictations ?? []).filter((d) => d.id !== cmd.id),
            voiceResults: Object.fromEntries([...Object.entries(n.voiceResults ?? {}), [cmd.id, text]].slice(-20)),
            updatedAt: Date.now(),
          };
          const cv = n.currentVersion;
          if (n.versions && cv && n.versions[cv] === old) patch.versions = { ...n.versions, [cv]: body };
          if (cmd.error) patch.requestError = `Голос не распознан: ${cmd.error}`;
          tr.set(noteRef, patch, { merge: true });
        });
        if (path && bucket && path.startsWith(`users/${uid}/files/`)) await bucket.file(path).delete({ ignoreNotFound: true });
      } else if (cmd.op === 'base') {
        if (notes && rels) sendBase(Number(cmd.since) || 0);
        else baseSince = Number(cmd.since) || 0;
      } else if (cmd.op === 'upload') {
        // окно «База»: прикрепить файл с диска — в хранилище, как это делает приложение
        if (!bucket) throw new Error('нет доступа к хранилищу файлов');
        answer = { attachment: await uploadFile(bucket, uid, cmd.file) };
      } else if (cmd.op === 'base-put') {
        if (Array.isArray(cmd.notes) && cmd.notes.length) await putNewer('notes', cmd.notes);
        if (Array.isArray(cmd.relations) && cmd.relations.length) await putNewer('relations', cmd.relations);
      } else if (cmd.op === 'delete') {
        await ref.set({ deleted: true, updatedAt: cmd.updatedAt ?? Date.now() }, { merge: true });
      } else if (cmd.op === 'download' || cmd.op === 'rmfile') {
        // только свои файлы: путь из заметки, а заметку мог прислать кто угодно с доступом к базе
        if (!bucket) throw new Error('нет доступа к хранилищу файлов');
        if (!String(cmd.path ?? '').startsWith(`users/${uid}/files/`)) throw new Error(`чужой путь: ${cmd.path}`);
        if (cmd.op === 'download') await bucket.file(cmd.path).download({ destination: cmd.to });
        else await bucket.file(cmd.path).delete({ ignoreNotFound: true });
      } else {
        throw new Error(`неизвестная команда: ${cmd.op}`);
      }
      say({ event: 'ok', ref: cmd.ref, ...answer });
    } catch (err) {
      say({ event: 'fail', ref: cmd?.ref, message: String(err?.message ?? err) });
    }
  }
  process.exit(0);
}

// ---------- Вывод ----------

const RU_DAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function dayLabel(key) {
  const today = toKey(new Date());
  const wd = RU_DAYS[fromKey(key).getDay()];
  if (key === today) return `${key} (${wd}, сегодня)`;
  if (key === toKey(addDays(new Date(), 1))) return `${key} (${wd}, завтра)`;
  return `${key} (${wd})`;
}

/** Значки измерений в строке вывода: важность, состояние, размер, теги, повтор. */
function taskBadges(it) {
  const parts = [];
  if (it.priority === 'high') parts.push('‼️');
  if (it.priority === 'low') parts.push('↓');
  if (it.status === 'waiting') parts.push(it.waitingFor ? `⏳ждёт: ${it.waitingFor}` : '⏳жду');
  if (it.status === 'someday') parts.push('💭');
  if (it.sizeMin) parts.push(it.sizeMin < 60 ? `${it.sizeMin}м` : `${Math.round(it.sizeMin / 60)}ч`);
  if (it.repeat && it.repeat !== 'none') parts.push('🔁');
  if (it.remindAt) {
    const d = new Date(it.remindAt);
    const p2 = (n) => String(n).padStart(2, '0');
    parts.push(`🔔${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`);
  }
  for (const t of it.tags ?? []) parts.push(`#${t}`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function printTasks(tasks) {
  if (!tasks.length) {
    console.log('  (пусто)');
    return;
  }
  for (const t of tasks) {
    const mark = t.item.done ? '✓' : '·';
    const where = t.listTitle ? ` [${t.listTitle}]` : '';
    console.log(`  ${mark} ${t.path}${where}${taskBadges(t.item)}`);
  }
}

/** Фильтр задач для `task list` (те же срезы, что в приложении). */
function taskMatches(t, flags) {
  const it = t.item;
  if (flags.open && it.done) return false;
  const status = it.status ?? 'active';
  if (typeof flags.status === 'string') {
    if (status !== parseStatusFilter(flags.status)) return false;
  } else if (status === 'someday' && !flags.all) {
    return false; // замыслы не мешаются, пока их не спросили
  }
  const tags = parseTags(flags.tag);
  if (tags.length && !tags.every((x) => (it.tags ?? []).includes(x))) return false;
  if (flags.priority && (it.priority ?? 'normal') !== parsePriority(flags.priority)) return false;
  const size = parseSize(flags.size);
  if (size && (it.sizeMin ?? Infinity) > size) return false;
  if (typeof flags.list === 'string' && t.listTitle !== flags.list.trim()) return false;
  return true;
}

/** `--status активная` тоже должно работать, поэтому 'active' не схлопываем. */
function parseStatusFilter(raw) {
  const v = STATUS_ALIASES[String(raw).trim().toLowerCase()];
  if (!v) throw new Error(`состояние — одно из: ${TASK_STATUSES.join(', ')}`);
  return v;
}

// ---------- Команды ----------

async function main() {
  loadEnv();
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [group, action, ...rest] = positional;
  const json = !!flags.json;

  if (!group || group === 'help' || flags.help) {
    console.log(HELP);
    return;
  }

  const { db, auth, bucket } = connect();

  // who — список аккаунтов проекта (чтобы узнать uid/email владельца).
  if (group === 'who') {
    const users = await auth.listUsers(100);
    const rows = users.users.map((u) => ({
      uid: u.uid,
      email: u.email,
      lastSignIn: u.metadata.lastSignInTime,
    }));
    console.log(json ? JSON.stringify(rows, null, 2) : rows.map(fmtUser).join('\n'));
    return;
  }

  const uid = await resolveUid(auth);

  if (group === 'bridge') {
    await notesBridge(db, uid, bucket);
    return;
  }

  if (group === 'task') {
    if (action === 'add') {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('нужен текст задачи: task add "..."');
      const { item, list, parent } = await taskAdd(db, uid, text, flags);
      const when = item.date ? ` на ${item.date}` : list.date ? ` на ${list.date}` : '';
      const where = list.title ? ` [${list.title}${parent ? ` / ${parent}` : ''}]` : '';
      console.log(
        json ? JSON.stringify(item) : `Добавил: ${item.text}${where}${when}${taskBadges(item)}`,
      );
      return;
    }
    if (action === 'list') {
      const lists = await readList(db, uid, 'checklists');
      let tasks = flatten(lists).filter((t) => taskMatches(t, flags));
      if (flags.date) {
        const key = parseDate(flags.date);
        tasks = tasks.filter((t) => t.date === key);
      }
      if (json) {
        console.log(JSON.stringify(tasks, null, 2));
        return;
      }
      const byDate = new Map();
      for (const t of tasks) {
        const k = t.date ?? 'без даты';
        if (!byDate.has(k)) byDate.set(k, []);
        byDate.get(k).push(t);
      }
      for (const k of [...byDate.keys()].sort()) {
        console.log(k === 'без даты' ? '\nБез даты' : `\n${dayLabel(k)}`);
        printTasks(byDate.get(k));
      }
      if (!tasks.length) console.log('Задач нет.');
      return;
    }
    if (action === 'done' || action === 'undo' || action === 'rm') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error(`нужен текст или id задачи: task ${action} "..."`);
      const t = await taskEdit(db, uid, query, action === 'undo' ? 'undone' : action);
      const verb = { done: 'Выполнено', undo: 'Снял отметку', rm: 'Удалил' }[action];
      const repeats = action === 'done' && t.item.repeat && t.item.repeat !== 'none';
      const tail = repeats ? ' (повтор — уедет на следующий срок)' : '';
      console.log(json ? JSON.stringify(t) : `${verb}: ${t.path}${tail}`);
      return;
    }
    if (action === 'set') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error('нужен текст или id задачи: task set "..." --tag …');
      const t = await taskSet(db, uid, query, flags);
      console.log(
        json
          ? JSON.stringify(t)
          : `Поправил: ${t.item.text} [${t.listTitle}${t.parent ? ` / ${t.parent}` : ''}]${taskBadges(t.item)}`,
      );
      return;
    }
    // Полная очистка выполненного. Без --yes только показывает, что уедет:
    // удаление задач не откатить, «надгробий» у пунктов чек-листа нет.
    if (action === 'purge') {
      const older = 'older' in flags ? Number(flags.older) : null;
      if (older != null && !Number.isFinite(older)) throw new Error('--older — число дней');
      const apply = !!flags.yes && !flags['dry-run'];
      const opts = { list: flags.list, older };
      const { gone, kept } = apply
        ? await mutateList(db, uid, 'checklists', (lists) => {
            const found = collectPurge(lists, opts);
            const ids = new Set(found.gone.map((t) => t.item.id));
            const touched = new Set(found.gone.map((t) => t.listId));
            const now = Date.now();
            const list = lists.map((l) =>
              touched.has(l.id) ? { ...l, items: treeRemoveMany(l.items, ids), updatedAt: now } : l,
            );
            return { list, out: found };
          })
        : collectPurge(await readList(db, uid, 'checklists'), opts);
      if (json) {
        console.log(JSON.stringify({ applied: apply, gone, kept }, null, 2));
        return;
      }
      if (!gone.length) console.log('Выполненных задач под очистку нет.');
      else {
        console.log(
          apply
            ? `Удалил выполненных: ${gone.length}`
            : `Под очистку: ${gone.length} — удалить: повтори с --yes`,
        );
        printTasks(gone);
      }
      if (kept.length) {
        console.log(`\nОставил ${kept.length} — внутри незакрытые подпункты:`);
        printTasks(kept);
      }
      return;
    }
    // Разбор входящих: показать свалку, чтобы разложить её командой task set.
    if (action === 'triage') {
      const lists = await readList(db, uid, 'checklists');
      const tasks = flatten(lists).filter(
        (t) => !t.item.done && t.listTitle === INBOX_TITLE,
      );
      if (json) {
        console.log(JSON.stringify(tasks, null, 2));
        return;
      }
      console.log(`Входящие: ${tasks.length}`);
      printTasks(tasks);
      if (tasks.length) {
        console.log('\nРазложить: task set "текст" --list "Дом" --tag оплатить --size 15');
      }
      return;
    }
    throw new Error(`не знаю команду task ${action ?? ''}`);
  }

  if (group === 'event') {
    if (action === 'add') {
      const title = rest.join(' ').trim();
      if (!title) throw new Error('нужно название события: event add "..."');
      const ev = await eventAdd(db, uid, title, flags);
      const time = ev.start ? ` в ${ev.start}${ev.end ? `–${ev.end}` : ''}` : '';
      console.log(json ? JSON.stringify(ev) : `Записал: ${ev.title} — ${ev.date}${time}`);
      return;
    }
    if (action === 'list') {
      const events = visible(await readList(db, uid, 'events'));
      if (json) {
        console.log(JSON.stringify(events, null, 2));
        return;
      }
      for (const ev of events.sort((a, b) => a.date.localeCompare(b.date))) {
        const time = ev.start ? ` ${ev.start}${ev.end ? `–${ev.end}` : ''}` : '';
        console.log(`  ${ev.date}${time}  ${ev.title}`);
      }
      if (!events.length) console.log('Событий нет.');
      return;
    }
    // Правка события: --location привязывает к месту из справочника (locationId).
    if (action === 'set') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error('нужен id или подстрока: event set "..." --start 15:00');
      const location =
        typeof flags.location === 'string' ? await findLocation(db, uid, flags.location) : null;
      const patch = clean({
        title: typeof flags.title === 'string' ? flags.title : undefined,
        date: 'date' in flags ? parseDate(flags.date) : undefined,
        start: 'start' in flags ? parseTime(flags.start) : undefined,
        end: 'end' in flags ? parseTime(flags.end) : undefined,
        desc: typeof flags.desc === 'string' ? flags.desc : undefined,
        repeat: parseRepeat(flags.repeat),
        repeatUntil: 'until' in flags ? parseDate(flags.until) : undefined,
        locationId: location ? location.id : undefined,
        updatedAt: Date.now(),
      });
      if (Object.keys(patch).length === 1) {
        throw new Error(
          'нечего менять: укажи --title / --date / --start / --end / --desc / --repeat / --location',
        );
      }
      const updated = await mutateList(db, uid, 'events', (list) => {
        const ev = oneEvent(list, query);
        return {
          list: list.map((e) => (e.id === ev.id ? { ...e, ...patch } : e)),
          out: { ...ev, ...patch },
        };
      });
      const where = location ? `, место: ${location.title}` : '';
      console.log(json ? JSON.stringify(updated) : `Обновил: ${updated.title} (${updated.date})${where}`);
      return;
    }
    if (action === 'rm') {
      const query = rest.join(' ').trim();
      const removed = await mutateList(db, uid, 'events', (list) => {
        const ev = oneEvent(list, query);
        const now = Date.now();
        return {
          list: list.map((e) => (e.id === ev.id ? { ...e, deleted: true, updatedAt: now } : e)),
          out: ev,
        };
      });
      console.log(json ? JSON.stringify(removed) : `Удалил событие: ${removed.title}`);
      return;
    }
    throw new Error(`не знаю команду event ${action ?? ''}`);
  }

  if (group === 'finance') {
    if (action === 'add') {
      const entry = await financeAdd(db, uid, flags);
      const who = entry.person ? ` — ${entry.person}` : '';
      const note = entry.note ? ` (${entry.note})` : '';
      console.log(
        json
          ? JSON.stringify(entry)
          : `${FIN_LABEL[entry.kind]}${who}: ${entry.amount}${note}, ${entry.date}`,
      );
      return;
    }
    if (action === 'list') {
      let entries = await financeAll(db, uid);
      if (typeof flags.person === 'string') entries = entries.filter((e) => e.person === flags.person);
      entries.sort((a, b) => (a.date === b.date ? a.createdAt - b.createdAt : a.date < b.date ? -1 : 1));
      if (json) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      let run = 0;
      for (const e of entries) {
        run += debtSign(e.kind) * e.amount;
        const who = e.person ? ` ${e.person}` : '';
        const note = e.note ? ` — ${e.note}` : '';
        const total = debtSign(e.kind) ? `   итог ${money(run)}` : '';
        console.log(`  ${e.date}  ${FIN_LABEL[e.kind]}${who}: ${money(e.amount)}${note}${total}`);
      }
      if (!entries.length) console.log('Записей нет.');
      return;
    }
    if (action === 'balance' || action === undefined) {
      const balances = personBalances(await financeAll(db, uid));
      if (json) {
        console.log(JSON.stringify(balances, null, 2));
        return;
      }
      for (const b of balances) {
        const who = b.net > 0 ? 'должен мне' : 'я должен';
        console.log(`  ${b.person}: ${who} ${money(Math.abs(b.net))}   (посл. ${b.last})`);
      }
      if (!balances.length) console.log('Долгов нет.');
      return;
    }
    if (action === 'set') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error('нужен id или подстрока: finance set "..." --amount N');
      const { before, after } = await financeSet(db, uid, query, flags);
      console.log(
        json
          ? JSON.stringify(after)
          : `Исправил: ${before.person ?? ''} ${money(before.amount)} → ${money(after.amount)} (${after.date})`,
      );
      return;
    }
    if (action === 'rm') {
      const query = rest.join(' ').trim();
      if (!query) throw new Error('нужен id или подстрока: finance rm "..."');
      const e = await financeRemove(db, uid, query);
      const who = e.person ? ` ${e.person}` : '';
      console.log(json ? JSON.stringify(e) : `Удалил из финансов:${who} ${e.amount} (${e.date})`);
      return;
    }
    throw new Error(`не знаю команду finance ${action ?? ''}`);
  }

  // ---------- Здоровье: замеры, анализы, симптомы, курсы ----------
  if (group === 'health') {
    const today = toKey(new Date());

    if (action === 'sites') {
      console.log('Локация боли: сторона · линия · уровень, напр. "л сп д+3".\n');
      console.log('Стороны: л (лево), п (право)\n');
      console.log('Линии:');
      for (const [k, [words, how]] of Object.entries(SITE_LINES)) {
        console.log(`  ${k.toUpperCase().padEnd(3)} ${words.padEnd(30)} — ${how}`);
      }
      console.log('\nУровень:');
      console.log('  д+3   на 3 см выше рёберной дуги');
      console.log('  д-4   на 4 см ниже дуги, по животу');
      console.log('  п+2   от пупка вверх (п-2 — вниз)');
      console.log('  р10   по 10-му ребру');
      console.log('\nСила: 1–2 лёгкая · 3–4 отвлекает · 5–6 мешает · 7–8 сильная · 9–10 нестерпимая');
      console.log('Памятка целиком — заметка «Памятка: как называть, где болит» в приложении.');
      return;
    }

    if (action === 'codes') {
      for (const g of ['metric', 'lab']) {
        console.log(g === 'metric' ? '\nЗамеры:' : '\nАнализы:');
        for (const m of METRICS.filter((x) => x.group === g)) {
          console.log(`  ${m.code.padEnd(12)} ${m.label} (${m.unit}) ${metricRange(m)}`);
        }
      }
      return;
    }

    if (action === 'metric' || action === 'lab') {
      const def = findMetric(rest[0]);
      if (!def) throw new Error(`не знаю показатель "${rest[0]}" — список: health codes`);
      const raw = (rest[1] ?? '').replace(',', '.');
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error('нужно число: health ' + action + ' вес 90');
      const value2 = rest[2] != null ? Number(String(rest[2]).replace(',', '.')) : undefined;
      const note = await noteAdd(
        db,
        uid,
        typeof flags.title === 'string' ? flags.title : def.label,
        { ...flags, health: def.group, body: typeof flags.note === 'string' ? flags.note : '' },
        bucket,
      );
      await db
        .doc(`users/${uid}/notes/${note.id}`)
        .set({ code: def.code, value, value2: value2 ?? null, updatedAt: Date.now() }, { merge: true });
      const st = metricStatus(def, value);
      const line = `${STATUS_MARK[st]} ${def.label}: ${fmtMetric(def, { value, value2 })} ${def.unit} · ${note.date}${metricRange(def) ? ' · ' + metricRange(def) : ''}`;
      console.log(json ? JSON.stringify({ ...note, code: def.code, value, value2 }) : line);
      if (st !== 'ok' && def.hint) console.log(`   ${def.hint}`);
      return;
    }

    if (action === 'symptom') {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('нужен текст: health symptom "левый бок" --severity 4 --site "л сп д+3"');
      const severity = flags.severity != null ? Number(flags.severity) : null;
      // Локация кодом: в заголовок — код (сравнимо между эпизодами), в тело —
      // расшифровка словами, её и читает врач.
      const site = flags.site ? parseSite(flags.site) : null;
      const bodyParts = [];
      if (site) bodyParts.push(site.words);
      if (typeof flags.note === 'string' && flags.note) bodyParts.push(flags.note);
      const note = await noteAdd(
        db,
        uid,
        site ? `${text} · ${site.code}` : text,
        { ...flags, health: 'symptom', body: bodyParts.join(' · ') },
        bucket,
      );
      if (severity != null) {
        await db
          .doc(`users/${uid}/notes/${note.id}`)
          .set({ severity, updatedAt: Date.now() }, { merge: true });
      }
      console.log(
        json
          ? JSON.stringify({ ...note, severity })
          : `Записал симптом: ${text}${severity != null ? ` · ${severity}/10` : ''} · ${note.date}`,
      );
      return;
    }

    if (action === 'course') {
      const notes = await readNotes(db, uid);
      const courses = notes.filter((n) => n.health === 'course');
      // Без флагов — показать состояние курсов.
      const wantsEdit = ['dose', 'every', 'doses', 'start', 'code', 'title'].some((k) => k in flags);
      if (!wantsEdit) {
        if (!courses.length) {
          console.log('Курсов нет. Завести: health course --title <название> --code <код> --dose "<доза>" --every 7 --doses 4 --start сегодня');
          return;
        }
        if (json) {
          console.log(
            JSON.stringify(courses.map((c) => ({ ...c, state: courseStateOf(notes, c, today) })), null, 2),
          );
          return;
        }
        for (const c of courses) {
          const st = courseStateOf(notes, c, today);
          console.log(
            `💉 ${c.title}${c.dose ? ` · ${c.dose}` : ''} · раз в ${c.everyDays} дн.\n` +
              `   доз в упаковке ${c.dosesPerPen}, сделано ${st.taken}, осталось ${st.left}\n` +
              `   следующий: ${st.nextDate ?? '—'}${st.overdue ? ' ⚠ просрочен' : ''}\n` +
              `   новая упаковка к: ${st.buyBy ?? '—'}`,
          );
        }
        return;
      }
      const patch = clean({
        title: typeof flags.title === 'string' ? flags.title : undefined,
        code: typeof flags.code === 'string' ? flags.code : undefined,
        dose: typeof flags.dose === 'string' ? flags.dose : undefined,
        everyDays: flags.every != null ? Number(flags.every) : undefined,
        dosesPerPen: flags.doses != null ? Number(flags.doses) : undefined,
        penStart: 'start' in flags ? parseDate(flags.start) : undefined,
        updatedAt: Date.now(),
      });
      const existing = rest.length
        ? courses.find((c) => c.code === rest[0] || c.title.toLowerCase().includes(rest.join(' ').toLowerCase()))
        : courses[0];
      if (existing) {
        await db.doc(`users/${uid}/notes/${existing.id}`).set(patch, { merge: true });
        console.log(`Поправил курс: ${patch.title ?? existing.title}`);
        return;
      }
      const now = Date.now();
      const note = clean({
        id: randomUUID(),
        title: patch.title ?? 'Препарат',
        body: '',
        type: 'note',
        date: null,
        health: 'course',
        code: patch.code ?? 'med',
        dose: patch.dose ?? '',
        everyDays: patch.everyDays ?? 7,
        dosesPerPen: patch.dosesPerPen ?? 0,
        penStart: patch.penStart ?? today,
        createdAt: now,
        updatedAt: now,
      });
      await db.doc(`users/${uid}/notes/${note.id}`).set(note);
      await db.doc(`users/${uid}/relations/${randomUUID()}`).set({
        id: randomUUID(),
        from: HEALTH_FOLDER_ID,
        to: note.id,
        type: 'child',
        createdAt: now,
        updatedAt: now,
      });
      console.log(`Завёл курс: ${note.title} · ${note.dose} · раз в ${note.everyDays} дн.`);
      return;
    }

    if (action === 'shot') {
      const notes = await readNotes(db, uid);
      const courses = notes.filter((n) => n.health === 'course');
      const c = rest.length
        ? courses.find((x) => x.code === rest[0] || x.title.toLowerCase().includes(rest.join(' ').toLowerCase()))
        : courses[0];
      if (!c) throw new Error('курс не найден — заведи: health course --title …');
      const note = await noteAdd(
        db,
        uid,
        `${c.title}${c.dose ? ` ${c.dose}` : ''}`,
        { ...flags, health: 'med', body: typeof flags.note === 'string' ? flags.note : '' },
        bucket,
      );
      await db
        .doc(`users/${uid}/notes/${note.id}`)
        .set({ code: c.code, updatedAt: Date.now() }, { merge: true });
      const st = courseStateOf([...notes, { ...note, code: c.code, health: 'med' }], c, today);
      console.log(
        `Записал укол: ${c.title} · ${note.date}. Осталось доз ${st.left}, следующий ${st.nextDate ?? '—'}` +
          (st.buyBy ? `, новая упаковка к ${st.buyBy}` : ''),
      );
      return;
    }

    if (action === 'labs') {
      const notes = await readNotes(db, uid);
      const rows = [];
      for (const def of METRICS) {
        const pts = notes
          .filter((n) => n.code === def.code && n.value != null && n.date)
          .sort((a, b) => (a.date < b.date ? -1 : 1));
        const last = pts[pts.length - 1];
        if (!last && !WATCH_LABS.includes(def.code)) continue;
        rows.push({ def, last, prev: pts.length > 1 ? pts[pts.length - 2] : null });
      }
      if (json) {
        console.log(JSON.stringify(rows.map((r) => ({ code: r.def.code, last: r.last ?? null })), null, 2));
        return;
      }
      for (const { def, last, prev } of rows) {
        if (!last) {
          console.log(`⬜ ${def.label}: не сдавался ни разу${def.hint ? ` — ${def.hint}` : ''}`);
          continue;
        }
        const st = metricStatus(def, last.value);
        const age = daysBetweenKeys(last.date, today);
        const stale = def.repeatDays != null && age >= def.repeatDays ? ` ⏰ пора пересдать (${age} дн.)` : '';
        const was = prev ? `, было ${prev.value} (${prev.date})` : '';
        console.log(
          `${STATUS_MARK[st]} ${def.label}: ${fmtMetric(def, last)} ${def.unit} · ${last.date}${was}${stale}`,
        );
      }
      return;
    }

    if (action === 'list' || !action) {
      const notes = await readNotes(db, uid);
      const days = flags.days != null ? Number(flags.days) : 30;
      const from = toKey(addDays(new Date(), -days));
      const rows = notes
        .filter((n) => ['metric', 'lab', 'symptom', 'med', 'meal'].includes(n.health) && n.date >= from)
        .sort((a, b) => (a.date + (a.time ?? '') < b.date + (b.time ?? '') ? -1 : 1));
      if (json) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      let day = '';
      for (const n of rows) {
        if (n.date !== day) {
          day = n.date;
          console.log(`\n${dayLabel(day)}`);
        }
        const def = findMetric(n.code);
        const val = def && n.value != null ? ` ${fmtMetric(def, n)} ${def.unit}` : '';
        const sev = n.severity != null ? ` ${n.severity}/10` : '';
        console.log(`  ${(n.time ?? '  —  ').padEnd(6)} ${n.title}${val}${sev}`);
      }
      if (!rows.length) console.log('Записей нет.');
      return;
    }

    throw new Error('health: metric | lab | symptom | shot | course | labs | list | codes');
  }

  if (group === 'note') {
    if (action === 'add') {
      const title = rest.join(' ').trim();
      if (!title) throw new Error('нужен заголовок: note add "..."');
      const note = await noteAdd(db, uid, title, flags, bucket);
      console.log(json ? JSON.stringify(note) : `Заметка сохранена: ${note.title}`);
      return;
    }
    if (action === 'list') {
      const limit = Number(flags.limit ?? 20);
      const parent = typeof flags.folder === 'string' ? flags.folder : null;
      const notes = await noteList(db, uid, limit, parent);
      if (json) {
        console.log(JSON.stringify(notes, null, 2));
        return;
      }
      for (const n of notes) {
        const preview = (n.body ?? '').replace(/\s+/g, ' ').slice(0, 60);
        console.log(`  ${n.title || '(без заголовка)'}${preview ? ` — ${preview}` : ''}`);
      }
      if (!notes.length) console.log('Заметок нет.');
      return;
    }
    if (action === 'show') {
      const note = await oneNote(db, uid, rest.join(' ').trim());
      console.log(json ? JSON.stringify(note, null, 2) : `${note.title}\n\n${note.body ?? ''}`);
      return;
    }
    // Правка заметки: --body заменяет текст целиком, --title переименовывает.
    if (action === 'edit') {
      const note = await oneNote(db, uid, rest.join(' ').trim());
      const category = typeof flags.category === 'string' ? flags.category : undefined;
      if (category && note.type === 'location' && !LOCATION_CATEGORIES.includes(category)) {
        throw new Error(`категория локации — одна из: ${LOCATION_CATEGORIES.join(', ')}`);
      }
      const patch = clean({
        title: typeof flags.title === 'string' ? flags.title : undefined,
        body: typeof flags.body === 'string' ? flags.body : undefined,
        address: typeof flags.address === 'string' ? flags.address : undefined,
        city: typeof flags.city === 'string' ? flags.city : undefined,
        category,
        // Срок документа (виза, паспорт): --expires D; «none» снимает срок.
        expires: 'expires' in flags ? (flags.expires === 'none' ? '' : parseDate(flags.expires)) : undefined,
        docNumber: typeof flags.number === 'string' ? flags.number.trim() : undefined,
        // --used заменяет список «где задействован», --used-add дописывает к нему.
        usedIn: typeof flags.used === 'string' || typeof flags['used-add'] === 'string'
          ? [...new Set([
              ...(typeof flags.used === 'string' ? [] : note.usedIn ?? []),
              ...splitUsed(typeof flags.used === 'string' ? flags.used : ''),
              ...splitUsed(typeof flags['used-add'] === 'string' ? flags['used-add'] : ''),
            ])]
          : undefined,
        updatedAt: Date.now(),
      });
      if (patch.usedIn !== undefined && note.type !== 'document') {
        throw new Error(`--used только у документов, а «${note.title}» — ${note.type}`);
      }
      if (patch.docNumber !== undefined && note.type !== 'document') {
        throw new Error(`--number только у документов, а «${note.title}» — ${note.type}`);
      }
      if (patch.expires !== undefined && note.type !== 'document') {
        throw new Error(`--expires только у документов, а «${note.title}» — ${note.type}`);
      }
      // Перевесить заметку: --folder/--person цепляют, --detach снимает.
      const moves = [];
      for (const key of ['folder', 'person']) {
        if (typeof flags[key] !== 'string') continue;
        const parent = await holderId(db, uid, flags[key]);
        if (await linkChild(db, uid, parent, note.id)) moves.push(`+${flags[key]}`);
      }
      if (typeof flags.detach === 'string') {
        const parent = await holderId(db, uid, flags.detach);
        if (await unlinkChild(db, uid, parent, note.id)) moves.push(`−${flags.detach}`);
      }
      // --file дописывает вложение, а не заменяет: в карточке документа
      // копятся страницы и версии скана, старую терять нельзя.
      // --unlink-file "имя" снимает вложение с карточки (точное имя или его кусок).
      // Сам файл в хранилище не трогаем: он остаётся по старой ссылке и в зеркале
      // Обсидиана — так замена скана на обработанный ничего не теряет.
      let attachments = note.attachments ?? [];
      if (typeof flags['unlink-file'] === 'string') {
        const q = flags['unlink-file'];
        const hit = attachments.filter(a => a.name === q);
        const drop = hit.length ? hit : attachments.filter(a => a.name.includes(q));
        if (!drop.length) throw new Error(`--unlink-file: на «${note.title}» нет вложения «${q}»`);
        if (drop.length > 1) throw new Error(`--unlink-file: подходит несколько: ${drop.map(a => a.name).join(', ')}`);
        attachments = attachments.filter(a => a !== drop[0]);
        patch.attachments = attachments;
        moves.push(`−файл ${drop[0].name}`);
      }
      if (typeof flags.file === 'string') {
        if (!bucket) throw new Error('--file: нет доступа к хранилищу');
        const att = await uploadFile(bucket, uid, flags.file);
        patch.attachments = [...attachments, att];
        moves.push(`+файл ${att.name}`);
      }
      if (Object.keys(patch).length === 1 && !moves.length) {
        throw new Error('нечего менять: укажи --title / --body / --file / --unlink-file / --address / --city / --category / --number / --expires / --folder / --person / --detach');
      }
      if (patch.title && patch.title !== note.title) {
        const n = await rewriteLinks(db, uid, await allNotes(db, uid), note.id, note.title, patch.title);
        if (n) moves.push(`ссылки переписаны в ${n} заметк.`);
      }
      if (Object.keys(patch).length > 1) await db.doc(`users/${uid}/notes/${note.id}`).set(patch, { merge: true });
      if (moves.length) console.log(`Связи: ${moves.join(' ')}`);
      console.log(json ? JSON.stringify({ ...note, ...patch }) : `Заметка обновлена: ${patch.title ?? note.title}`);
      return;
    }
    // Ссылки заметки: куда ведёт она и кто ведёт к ней (с текстом вокруг ссылки), теги.
    if (action === 'links') {
      const note = await oneNote(db, uid, rest.join(' ').trim());
      const index = buildIndex(await allNotes(db, uid));
      const title = (id) => index.byId.get(id)?.title ?? '(нет такой)';
      const where = (r) => (r.anchor ? `#^${r.anchor}` : r.heading ? `#${r.heading}` : '');
      const out = (index.outgoing.get(note.id) ?? []).map((r) => ({ ...r, toTitle: r.to ? title(r.to) : null }));
      const inc = backlinks(index, note.id).map((r) => ({ ...r, fromTitle: title(r.from) }));
      if (json) {
        console.log(JSON.stringify({ tags: index.noteTags.get(note.id) ?? [], outgoing: out, incoming: inc }, null, 2));
        return;
      }
      console.log(`«${note.title}»`);
      const tags = index.noteTags.get(note.id) ?? [];
      if (tags.length) console.log(`теги: ${tags.map((t) => '#' + t).join(' ')}`);
      console.log(`→ ссылается (${out.length}):`);
      for (const r of out) console.log(`  [${r.kind}] ${r.toTitle ?? `«${r.target}» — нет такой`}${where(r)}`);
      console.log(`← ссылаются сюда (${inc.length}):`);
      for (const r of inc) console.log(`  [${r.kind}] ${r.fromTitle}${where(r)}\n      ${r.context}`);
      return;
    }
    if (action === 'rm') {
      const note = await oneNote(db, uid, rest.join(' ').trim());
      await db.doc(`users/${uid}/notes/${note.id}`).set(
        { deleted: true, updatedAt: Date.now() },
        { merge: true },
      );
      console.log(json ? JSON.stringify(note) : `Удалил заметку: ${note.title}`);
      return;
    }
    throw new Error(`не знаю команду note ${action ?? ''}`);
  }

  // tag — теги и фасеты базы знаний (docs/ЗАМЕТКИ.md, 3.3): дерево со счётчиками,
  // заметки с тегом, переименование и слияние во всех заметках (как в приложении).
  if (group === 'tag') {
    const notes = await allNotes(db, uid);
    if (action === 'list' || !action) {
      const { facets } = computeFacets(buildIndex(notes), tagCards(notes), new Map());
      if (json) {
        console.log(JSON.stringify(facets, null, 2));
        return;
      }
      const print = (nodes, depth) => {
        for (const n of nodes) {
          console.log(`${'  '.repeat(depth)}#${n.tag}  ${n.count}`);
          print(n.children, depth + 1);
        }
      };
      if (!facets.length) console.log('Тегов пока нет.');
      for (const f of facets) {
        console.log(f.facet || '(прочее)');
        print(f.values, 1);
      }
      return;
    }
    if (action === 'notes') {
      const tag = rest.join(' ').trim();
      if (!tag) throw new Error('tag notes "тема/фикх"');
      const index = buildIndex(notes);
      const ids = [...notesWithTag(index, tag)];
      const list = ids.map((id) => index.byId.get(id)).filter(Boolean);
      console.log(json ? JSON.stringify(list) : list.map((n) => `${n.title}  (${(index.noteTags.get(n.id) ?? []).map((t) => '#' + t).join(' ')})`).join('\n') || 'нет таких');
      return;
    }
    if (action === 'rename') {
      const [from, to] = rest;
      if (!from || !to) throw new Error('tag rename "старый/тег" "новый/тег" — если новый уже есть, теги сольются');
      const patches = planTagRename(notes, from, to);
      if (!patches.length) {
        console.log('Этим тегом ничего не помечено.');
        return;
      }
      const now = Date.now();
      for (let i = 0; i < patches.length; i += 400) {
        const batch = db.batch();
        for (const { id, ...p } of patches.slice(i, i + 400)) {
          batch.set(db.doc(`users/${uid}/notes/${id}`), clean({ ...p, updatedAt: now }), { merge: true });
        }
        await batch.commit();
      }
      console.log(`Тег «${from}» → «${to}»: переписано заметок ${patches.length}.`);
      return;
    }
    throw new Error(`не знаю команду tag ${action}`);
  }

  // view run — выборка вида (роль «вид») таблицей; schema check — неполные заметки под схемой
  // (docs/ЗАМЕТКИ.md, 3.4).
  if (group === 'view' || group === 'schema') {
    const notes = await allNotes(db, uid);
    const index = buildIndex(notes);
    const name = rest.join(' ').trim().toLowerCase();
    const role = group === 'view' ? 'view' : 'schema';
    const mine = notes.filter((n) => n.type === role);
    if (action === 'list' || !action) {
      console.log(mine.map((n) => n.title).join('\n') || (group === 'view' ? 'Видов пока нет.' : 'Схем пока нет.'));
      return;
    }
    const note = mine.find((n) => n.title.toLowerCase() === name) ?? mine.find((n) => n.title.toLowerCase().includes(name));
    if (!note) throw new Error(`нет ${group === 'view' ? 'вида' : 'схемы'} «${name}»; список — ${group} list`);
    if (group === 'view' && action === 'run') {
      const spec = parseView(note);
      const rows = runView(index, spec, note.id);
      if (json) {
        console.log(JSON.stringify(rows.map((n) => ({ id: n.id, title: n.title, ...Object.fromEntries(spec.columns.map((c) => [c, valueOf(index, n, c)])) })), null, 2));
        return;
      }
      console.log(`«${note.title}» — заметок: ${rows.length}`);
      for (const n of rows) console.log(`  ${n.title}${spec.columns.map((c) => ` | ${c}: ${display(valueOf(index, n, c))}`).join('')}`);
      return;
    }
    if (group === 'schema' && action === 'check') {
      const s = schemas([note])[0];
      const cov = schemaCoverage(index, s);
      if (json) {
        console.log(JSON.stringify({ notes: cov.notes.length, incomplete: cov.incomplete.map((x) => ({ id: x.note.id, title: x.note.title, missing: x.missing })) }, null, 2));
        return;
      }
      console.log(`«${note.title}» (для ${s.for.map((t) => '#' + t).join(', ') || '—'}): заметок ${cov.notes.length}, неполных ${cov.incomplete.length}`);
      for (const x of cov.incomplete) console.log(`  ${x.note.title} — нет: ${x.missing.join(', ')}`);
      return;
    }
    throw new Error(`не знаю команду ${group} ${action}`);
  }

  // agenda — сводка на несколько дней: события + невыполненные задачи.
  if (group === 'agenda') {
    const days = Number(flags.days ?? 3);
    const from = parseDate(flags.date ?? 'today') ?? toKey(new Date());
    const lists = await readList(db, uid, 'checklists');
    const events = visible(await readList(db, uid, 'events'));
    const tasks = flatten(lists).filter((t) => !t.item.done);

    const result = [];
    for (let i = 0; i < days; i++) {
      const key = toKey(addDays(fromKey(from), i));
      result.push({
        date: key,
        events: events.filter((e) => eventOnDay(e, key)),
        tasks: tasks.filter((t) => t.date === key),
      });
    }
    const overdue = tasks.filter((t) => t.date && t.date < from);
    // Замыслы («когда-нибудь») и ожидание не мешаются в сводке дел: первое —
    // бэклог идей, второе — не моя очередь ходить. Показываем их отдельно.
    const undated = tasks.filter((t) => !t.date && !t.item.status);
    const waiting = tasks.filter((t) => t.item.status === 'waiting');
    const someday = tasks.filter((t) => t.item.status === 'someday');

    if (json) {
      console.log(
        JSON.stringify({ from, days, overdue, undated, waiting, someday, agenda: result }, null, 2),
      );
      return;
    }
    if (overdue.length) {
      console.log('Просрочено');
      printTasks(overdue);
    }
    for (const d of result) {
      if (!d.events.length && !d.tasks.length) continue;
      console.log(`\n${dayLabel(d.date)}`);
      for (const ev of d.events.sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))) {
        const time = ev.start ? `${ev.start}${ev.end ? `–${ev.end}` : ''}` : '  —  ';
        console.log(`  ${time}  ${ev.title}`);
      }
      printTasks(d.tasks);
    }
    if (undated.length) {
      console.log('\nБез даты');
      printTasks(undated);
    }
    if (waiting.length) {
      console.log('\nЖду ответа');
      printTasks(waiting);
    }
    if (someday.length) {
      console.log(`\nКогда-нибудь: ${someday.length} (task list --status когда-нибудь)`);
    }
    return;
  }

  // batch — пачка записей из JSON-файла (или stdin с "-").
  if (group === 'person') {
    if (action === 'add') {
      const name = rest.join(' ').trim();
      if (!name) throw new Error('нужно имя: person add "Имя" --phone +966…');
      const { person, added, created } = await personAdd(db, uid, name, flags);
      const what = added.map((c) => `${c.type} ${c.value}`).join(', ');
      console.log(
        json
          ? JSON.stringify(person)
          : created
            ? `Завёл персону: ${person.title}${what ? ` — ${what}` : ''}`
            : added.length
              ? `Дописал в ${person.title}: ${what}`
              : `Уже есть, менять нечего: ${person.title}`,
      );
      return;
    }
    if (action === 'list') {
      const data = await notesData(db, uid);
      const persons = data
        .filter((n) => !n.deleted && n.type === 'person')
        .sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''));
      if (json) {
        console.log(JSON.stringify(persons, null, 2));
        return;
      }
      for (const p of persons) {
        const contacts = (p.contacts ?? []).map((c) => `${c.type} ${c.value}`).join(', ');
        console.log(`  ${p.title}${contacts ? ` — ${contacts}` : ''}`);
      }
      if (!persons.length) console.log('  (пусто)');
      return;
    }
    throw new Error(`не знаю команду person ${action ?? ''}`);
  }

  if (group === 'batch') {
    const src = action === '-' || !action ? 0 : action;
    const payload = JSON.parse(readFileSync(src, 'utf8'));
    const entries = Array.isArray(payload) ? payload : [payload];
    const done = [];
    for (const e of entries) {
      if (e.kind === 'task') {
        const { item } = await taskAdd(db, uid, e.text, e);
        done.push(`задача: ${item.text}`);
      } else if (e.kind === 'event') {
        const ev = await eventAdd(db, uid, e.title, e);
        done.push(`событие: ${ev.title} (${ev.date})`);
      } else if (e.kind === 'note') {
        const n = await noteAdd(db, uid, e.title, e, bucket);
        done.push(`заметка: ${n.title}`);
      } else if (e.kind === 'finance') {
        // Перенос книги из чужой таблицы — это десятки строк за раз; поштучно
        // они заняли бы столько же вызовов, сколько сама книга строк.
        const fin = await financeAdd(db, uid, e);
        done.push(`финансы: ${FIN_LABEL[fin.kind]} ${fin.person ?? ''} ${fin.amount} (${fin.date})`);
      } else if (e.kind === 'person') {
        const { person, added, created } = await personAdd(db, uid, e.title ?? e.name, e);
        done.push(
          `персона: ${person.title}${created ? '' : ' (уже была)'}${added.length ? ` +${added.length} контакт(ов)` : ''}`,
        );
      } else {
        throw new Error(`неизвестный kind: ${JSON.stringify(e.kind)}`);
      }
    }
    console.log(json ? JSON.stringify(done) : `Добавлено ${done.length}:\n  ${done.join('\n  ')}`);
    return;
  }

  // ---------- Пульт проектов (вкладка «Проекты») ----------
  if (group === 'project') {
    await projectCommand(db, uid, action, rest, flags, json);
    return;
  }

  throw new Error(`не знаю команду "${group}". Подсказка: node scripts/secretary.mjs help`);
}

async function projectCommand(db, uid, action, rest, flags, json) {
  const by = typeof flags.by === 'string' ? flags.by : 'секретарь';
  const all = await P.allProjects(db, uid);
  const say = (doc, text) => console.log(json ? JSON.stringify(doc, null, 2) : text);
  const save = async (doc, text) => say(await P.saveProject(db, uid, doc, by), text);

  if (action === 'list' || action === undefined) {
    let list = P.sortProjects(all);
    if (typeof flags.sphere === 'string') list = list.filter((p) => p.sphere === flags.sphere);
    if (flags.mine) {
      const rows = P.mine(list);
      if (json) return say(rows.map((r) => ({ id: r.project.id, title: r.project.title, n: r.n, t: r.step.t })));
      for (const r of rows) console.log(`  ${r.project.title}: ${r.n}. ${r.step.t}`);
      if (!rows.length) console.log('Ничего не ждёт хозяина.');
      return;
    }
    if (flags.notes) list = list.filter((p) => p.note);
    if (json) return say(list);
    for (const [k, label] of Object.entries(P.SPHERES)) {
      const ps = list.filter((p) => p.sphere === k);
      if (!ps.length) continue;
      console.log(`${label}:`);
      for (const p of ps) console.log(`  ${P.fmtProject(p)}${flags.notes ? `\n    ✉ ${p.note}` : ''}`);
    }
    if (!list.length) console.log('Проектов нет.');
    return;
  }
  if (action === 'find') {
    const dir = rest.join(' ').trim() || undefined;
    const sess = typeof flags.session === 'string' ? flags.session : undefined;
    if (!dir && !sess) {
      for (const p of P.sortProjects(all)) console.log(`  ${p.id.padEnd(20)} ${p.title}  —  ${p.path}`);
      return;
    }
    const hits = P.findByPlace(all, dir, sess);
    if (json) return say(hits.map((h) => ({ id: h.p.id, title: h.p.title, why: h.why })));
    for (const h of hits) console.log(`  ${h.p.id.padEnd(20)} ${h.p.title}  (${h.why})`);
    if (!hits.length) console.log('Не нашёл. Все проекты: project find (без аргументов); выбери по смыслу или заведи новый.');
    return;
  }
  if (action === 'import') {
    const file = rest[0];
    if (!file) throw new Error('нужен файл: project import проекты.json');
    const data = JSON.parse(readFileSync(resolve(file), 'utf8'));
    const ids = Object.keys(data);
    for (let i = 0; i < ids.length; i += 400) {
      const batch = db.batch();
      for (const id of ids.slice(i, i + 400)) {
        batch.set(db.doc(`users/${uid}/projects/${id}`), P.normalizeProject({ ...data[id], updatedBy: data[id].updatedBy || by }, id));
      }
      await batch.commit();
    }
    return say({ imported: ids.length }, `Перенёс проектов: ${ids.length}`);
  }
  if (action === 'comments') {
    const list = P.comments(P.sortProjects(all), { pending: !!flags.pending });
    if (json) return say(list);
    for (const c of list) {
      const where = c.n === 'note' ? 'весь проект' : `шаг ${c.n}: ${c.step}`;
      const state = { new: 'ждёт', sent: `передано ${c.to}`, done: `сделано${c.reply ? ` — ${c.reply}` : ''}` }[c.state];
      console.log(`  ${c.id} (${where})\n    💬 ${c.comment}\n    [${state}]`);
    }
    if (!list.length) console.log(flags.pending ? 'Новых комментариев нет.' : 'Комментариев нет.');
    return;
  }
  if (action === 'tidy') {
    const list = rest[0] ? [P.findProject(all, rest[0])] : all;
    const changed = [];
    for (const p of list) {
      const t = P.tidy(p);
      if (t) changed.push(await P.saveProject(db, uid, t, by));
    }
    return say(changed, changed.length ? `Отмеченное перенёс в «сделано»: ${changed.map((p) => p.title).join(', ')}` : 'Отмеченных шагов нет.');
  }
  if (action === 'day') {
    const day = typeof flags.date === 'string' ? flags.date : toKey(new Date());
    if (flags.clear || rest.length) {
      const goal = typeof flags.goal === 'string' ? Number(flags.goal) : undefined;
      await P.saveDayPlan(db, uid, day, flags.clear ? [] : P.parseSlots(all, rest, goal));
    }
    const slots = await P.loadDayPlan(db, uid, day);
    const counts = await P.dayCounts(db, uid, day);
    return say({ day, slots, counts }, `План дня ${day}:\n${P.fmtDay(all, slots, counts)}`);
  }
  if (action === 'add') {
    const id = rest[0];
    if (!id || !/^[a-z0-9-]+$/.test(id)) throw new Error('нужен id латиницей через дефис: project add my-project --title "…" --sphere tools');
    if (all.some((p) => p.id === id)) throw new Error(`проект ${id} уже есть`);
    const doc = P.normalizeProject({
      id,
      title: typeof flags.title === 'string' ? flags.title : id,
      sphere: P.parseSphere(flags.sphere ?? 'tools'),
      stage: P.parseStage(flags.stage ?? 'active'),
      what: typeof flags.what === 'string' ? flags.what : '',
      now: typeof flags.now === 'string' ? flags.now : '',
      path: typeof flags.path === 'string' ? flags.path : '',
    });
    return save(doc, `Завёл проект: ${P.fmtProject(doc)}`);
  }

  const p = P.findProject(all, rest[0]);
  const arg = rest.slice(1).join(' ').trim();
  if (action === 'show') return say(p, P.fmtProject(p, true));
  if (action === 'set') return save(P.applySet(p, flags), `Обновил: ${p.title}`);
  if (action === 'step') {
    const doc = P.addStep(p, arg, P.parseWho(flags.who));
    return save(doc, `«${p.title}»: шаг ${doc.next.length}. ${arg}`);
  }
  if (action === 'done') {
    const date = typeof flags.date === 'string' ? flags.date : undefined;
    const doc = P.markDone(p, arg, date);
    return save(doc, `«${p.title}»: сделано — ${doc.done[0].t}`);
  }
  if (action === 'comment' || action === 'comment-sent' || action === 'comment-done') {
    const n = rest[1] === 'note' ? 'note' : rest[1];
    if (!n) throw new Error(`нужен номер шага или note: project ${action} <id> <n|note>`);
    if (action === 'comment') {
      const doc = P.setComment(p, n, rest.slice(2).join(' '));
      return save(doc, `«${p.title}»: комментарий ${n === 'note' ? 'к проекту' : `к шагу ${n}`} записан`);
    }
    const state = action === 'comment-sent' ? 'sent' : 'done';
    const doc = P.markComment(p, n, state, {
      to: typeof flags.to === 'string' ? flags.to : undefined,
      reply: typeof flags.reply === 'string' ? flags.reply : undefined,
    });
    return save(doc, `«${p.title}»: комментарий ${n === 'note' ? 'к проекту' : `к шагу ${n}`} — ${state === 'sent' ? 'передан' : 'сделан'}`);
  }
  if (action === 'reopen') {
    const doc = P.reopenStep(p, arg);
    return save(doc, `«${p.title}»: шаг снова открыт — ${doc.next[P.stepIndex(doc, arg)].t}`);
  }
  if (action === 'step-rm') {
    const i = P.stepIndex(p, arg);
    return save({ ...p, next: p.next.filter((_, j) => j !== i) }, `«${p.title}»: убрал шаг «${p.next[i].t}»`);
  }
  if (action === 'session') {
    const [sid, ...title] = rest.slice(1);
    return save(P.addSession(p, sid, title.join(' ')), `«${p.title}»: сессия ${title.join(' ') || sid}`);
  }
  if (action === 'link') {
    const url = rest[rest.length - 1];
    const title = rest.slice(1, -1).join(' ');
    if (!/^https?:\/\//.test(url ?? '')) throw new Error('ссылка последним аргументом: project link <id> "название" https://…');
    return save({ ...p, links: [...p.links.filter((l) => l.u !== url), { t: title || url, u: url }] }, `«${p.title}»: ссылка ${title}`);
  }
  if (action === 'rm') return save({ ...p, deleted: true }, `Убрал проект «${p.title}» с пульта`);
  throw new Error(`не знаю команду project ${action}`);
}

const fmtUser = (u) => `  ${u.email ?? '(без email)'}  uid=${u.uid}  вход: ${u.lastSignIn ?? '—'}`;

const HELP = `Секретарь notedocal — запись и чтение дел из командной строки.

  who                                 аккаунты проекта (найти свой uid/email)

  task add "текст" [--date D] [--list "Название"] [--under "Вопросы"] [--desc "..."]
                   [--tag купить,позвонить] [--status жду|когда-нибудь]
                   [--waiting-for "кого ждём"] [--priority важно|не-горит]
                   [--size 15] [--repeat weekly] [--until D]
                   [--remind "завтра 10:00" | "18:30" | "+2ч"]
                   --remind — когда напомнить (бот в группе «Напоминания»);
                   ‼️ (--priority важно) — напоминает настойчиво, #срочно — до ответа.
                   --date ставит день самой задаче, список остаётся в своей
                   категории. Датировать список целиком — --list-date D.
                   Без --list список подбирается по ключевым словам, а что не
                   опознано — падает во «Входящие» (разобрать: task triage).
                   --under кладёт задачу подпунктом внутрь другой задачи
                   (подкатегория: «Вопросы» внутри списка «Ислам»). Родителя
                   заведёт, если его нет.
                   Теги можно писать в тексте: «Купить масло #купить».
  task list [--open] [--date D] [--tag ...] [--status ...] [--priority ...]
            [--size 15] [--list "Название"] [--all]
  task set  "текст или id" [--text ...] [--list ...] [--tag ...] [--date D]
            [--status ...] [--priority ...] [--size N] [--repeat ...] [--until D]
            [--remind "завтра 10:00"] перенести напоминание; none — снять
            [--under "Вопросы"] подчинить задачу другой; none — вынуть в корень
  task triage                         показать «Входящие» для разбора
  task purge [--list "Название"] [--older N] [--yes]
                   удалить выполненные пачкой. Без --yes только показывает,
                   что уедет; --older считает по дате задачи (времени
                   выполнения в данных нет, недатированные не трогает).
                   Родителя с незакрытыми подпунктами не удаляет.
  task done "текст или id"            повторяющаяся уедет на следующий срок
  task undo "текст или id"
  task rm   "текст или id"

  event add "название" --date D [--start HH:mm] [--end HH:mm] [--desc "..."]
                       [--repeat daily|weekly|monthly|yearly] [--until D]
  event list
  event set "название или id" [--title "..."] [--date D] [--start HH:mm]
            [--end HH:mm] [--desc "..."] [--location "место из справочника"]
            [--repeat none|daily|weekly|monthly|yearly] [--until D]
  event rm "название или id"

  note add "заголовок" [--body "..."] [--date D] [--folder "Идеи"] [--file путь]
                       [--health meal|med|metric|lab|symptom|other] [--time HH:mm]
                       с --health запись попадает в дневник здоровья
                       --folder кладёт заметку в папку (заведёт, если её нет)
                       --person "Хаммад" вешает заметку на карточку человека
                       (можно вместе с --folder: родителей бывает несколько)
                       --type document [--expires D] [--number 4663759746]
                       документ со сроком — сразу на карточку человека; номер
                       хранится полем и копируется кнопкой во вкладке «Документы»
                       --type location [--address "ссылка/адрес"] [--city "Город"]
                       [--category ...] заводит место в справочнике («Места»)
  note list [--limit N] [--folder "Семья"]   --folder: что лежит в папке
                                            или на карточке человека
  note show "заголовок или id"
  note links "заголовок или id"         ссылки заметки: куда ведёт, кто ссылается сюда, теги
  tag list [--json]                     дерево тегов по фасетам (тип, тема, …) со счётчиками
  tag notes "тема/фикх"                 заметки с тегом (и с тегами ниже по пути)
  tag rename "старый" "новый"           переименовать тег во всех заметках; новый уже есть — слить
  view list | view run "название"       виды (сохранённые выборки) и их результат [--json]
  schema list | schema check "название" схемы полей и неполные заметки под ними [--json]
  note edit "заголовок или id" [--title "..."] [--body "..."]
                               [--address "..."] [--city "..."] [--category "..."]
                               [--expires D] срок документа (виза, паспорт); none — снять
                               [--number N] номер документа
                               [--used "WhatsApp; Telegram"] где задействован (номер
                               телефона); --used-add "Банк" — дописать к списку
                               [--unlink-file "имя"] снять вложение с карточки (файл
                               в хранилище и в зеркале Обсидиана остаётся)
                               [--file путь] приложить файл (PDF, скан); дописывает
                               к тем вложениям, что уже есть
                               [--folder "Семья"] [--person "Лилия"] цепляет заметку
                               [--detach "Семья"] снимает связь с папкой/карточкой
  note rm   "заголовок или id"

  bridge                               постоянная связь для окна «Быстрые заметки»
                                       (~/projects/apps/zametki): JSON-строки на
                                       stdin/stdout, папки «Быстрые заметки» и «Голосом»

  health metric <код> <значение> [<второе>] [--date D] [--time HH:mm] [--note ...]
                       замер: вес, пульс, давление (два числа), сахар
  health lab    <код> <значение> [--date D]     результат анализа
  health symptom "что болит" [--severity 0..10] [--site "л сп д+3"]
                             [--date D] [--time HH:mm] [--note ...]
                       --site: сторона (л|п) · линия (ц|ск|пп|сп|зп|лп) ·
                       уровень (д+3 — на 3 см выше рёберной дуги, п-2 — ниже
                       пупка, р10 — по 10-му ребру). Код идёт в заголовок,
                       расшифровка словами — в описание для врача.
  health shot   [курс] [--date D]               отметить укол по курсу
  health course [курс] [--title T --code C --dose "7.5 мг"
                        --every 7 --doses 4 --start D]
                       без флагов — состояние: доз осталось, следующий укол,
                       когда покупать новую упаковку
  health labs                          все показатели: норма, цель, что пора пересдать
  health list [--days 30]              лента записей дневника
  health codes                         коды показателей
  health sites                         памятка: как назвать локацию боли

  finance add --amount N [--kind lent|borrowed|return_in|return_out|expense|income]
              [--person "Имя"] [--date D] [--note "..."] [--category "..."]
              вид по умолчанию lent («дал в долг», мне должны)
  finance list [--person "Имя"]        хронология с нарастающим итогом
  finance balance                      кто сколько должен
  finance set "id или подстрока" [--amount N] [--date D] [--note "..."]
              [--person "Имя"] [--kind ...]      правка записи на месте
  finance rm "id или подстрока"

  agenda [--date D] [--days N]        сводка: события + открытые задачи

  person add "Имя" [--phone +966…] [--telegram @ник] [--whatsapp ...]
                   [--email ...] [--body "..."]   карточка в справочнике
                   несколько значений — через запятую; повторный вызов
                   дописывает контакты, а не плодит вторую карточку
                   [--folder "Семья"] кладёт карточку ещё и в свою папку,
                   не забирая её из «Контактов»
  person list

  batch файл.json                     пачка записей: kind = task | event |
                                      note | finance | person (перенос книги
                                      из чужой таблицы — десятками строк)

  Пульт проектов (вкладка «Проекты»; порядок для сессий — ~/projects/work/pult/CLAUDE.md):
${P.PROJECT_HELP}

Даты (D): сегодня | завтра | послезавтра | пн…вс | +3 | 14.08 | 2026-08-14 | none
Флаг --json у любой команды — машинный вывод.

Владелец данных: SECRETARY_EMAIL (или SECRETARY_UID) в .env.
Ключ доступа: SECRETARY_KEY (JSON или base64), иначе
GOOGLE_APPLICATION_CREDENTIALS или ./service-account.json`;

// Чистые функции вынесены наружу — чтобы их можно было проверить
// (scripts/secretary.test.mjs) без обращения к Firebase.
export {
  parseArgs,
  parseDate,
  parseTime,
  parseRemind,
  toKey,
  fromKey,
  flatten,
  treeUpdate,
  treeRemove,
  treeRemoveMany,
  hasOpenSubitems,
  subtreeIds,
  isNone,
  collectPurge,
  findTasks,
  eventOnDay,
  debtSign,
  personBalances,
  money,
  parseKeyMaterial,
  parseRepeat,
  parseStatus,
  parsePriority,
  parseSize,
  parseTags,
  extractTags,
  routeTask,
  completeTask,
  nextTaskDate,
  taskMatches,
  INBOX_TITLE,
  parseSite,
  parseSiteLevel,
  findMetric,
  metricStatus,
  metricRange,
  fmtMetric,
  courseStateOf,
  METRICS,
};

// Запуск как команда — только когда файл вызван напрямую, а не импортирован.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Ошибка: ${err.message}`);
    process.exit(1);
  });
}
