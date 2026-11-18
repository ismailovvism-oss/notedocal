// Телефон и хранилище-папка: какие заметки хранилища отражаются в облаке notedocal и что с ними
// делать при сверке (docs/ЗАМЕТКИ.md, раздел 10). Здесь только решение — без записи: окно «База»
// (src/desktop/usePhoneSync.ts) исполняет его.
//
// Отметка: у заметки — `toPhone` в её заголовке (notedocal:), у папки и у отдельного файла — в
// `.zametki/телефон.json` хранилища; действует ближайшая. `text` — на телефон только текст (файлы
// видны названием), `files` — и файлы, `off` — только на компьютере. Облачная копия — заметка с
// постоянным id (`cloud` в заголовке файла), поле `vaultSync` хранит, с какими версиями файла и
// облака сверялись в последний раз.
//
// «Зеркало» — отмечено всё хранилище (ключ `''`): на телефоне и на компьютере одни и те же папки
// и заметки. Тогда к сверке текста добавляется раскладка: копия лежит на телефоне в папке с тем
// же названием, что и файл; переложили на телефоне — переезжает файл, удалили на телефоне — файл
// уходит в корзину хранилища, новое с телефона само становится файлом (inboxOf).

import type { Note, Relation } from '../../types.ts';
import { baseName, dirName } from './vault.ts';

export type PhoneMode = 'text' | 'files';
export type PhoneFlags = Record<string, PhoneMode | 'off'>;

/** Чем сверялись: время файла и время облачной копии на момент последней сверки. */
export interface VaultSync {
  /** Хранилище, откуда копия (полный путь папки) — копии разных хранилищ не путаются,
   *  даже если папки называются одинаково. */
  vault: string;
  path: string;
  /** mtime файла, когда сверялись; -1 — только что записали правку с телефона в файл, его новое
   *  время ещё не известно: на следующей сверке взять его за точку отсчёта. */
  at: number;
  /** updatedAt копии, когда сверялись: позже — её правили на телефоне. */
  cloudAt: number;
  mode: PhoneMode;
  /** Зеркало: в какой папке копия и файл были при последней сверке (ключ пути, dirKey). От него
   *  видно, кто переложил: файл на компьютере или копию на телефоне. Нет поля — копию ещё не
   *  раскладывали по папкам (и удаление на телефоне за приказ не считается). */
  dir?: string;
}

/** Отмечено всё хранилище: телефон — зеркало папки. */
export const isMirror = (folders: PhoneFlags): boolean => folders[''] === 'text' || folders[''] === 'files';

/** Название папки для сравнения: регистр, тире и знаки, которых не бывает в имени файла, — не в
 *  счёт («ИИ: приёмы» на телефоне и «ИИ — приёмы» на диске — одна папка). */
export const folderKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[\\/:*?"<>|#^[\]—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Ключ пути по названиям сверху вниз. */
export const pathKey = (titles: string[]): string => titles.map(folderKey).filter(Boolean).join('/');
/** Ключ пути папки хранилища. */
export const dirKey = (dir: string): string => pathKey(dir.split('/'));

/** Служебные папки хранилища (`_файлы`, `.trash`) на телефон не отражаются. */
export const skipDir = (dir: string): boolean => /(^|\/)[._]/.test(dir);

/** Режим заметки: её отметка, отметка её файла или ближайшей папки; `off` — «только на компьютере». */
export function phoneMode(note: Note, folders: PhoneFlags): PhoneMode | null {
  const path = note.vault?.path ?? '';
  const own = note.toPhone;
  const file = path ? folders[path] : undefined;
  if (own === 'off' || file === 'off') return null;
  if (own) return own;
  if (file) return file;
  for (let d = dirName(path); ; d = dirName(d)) {
    const m = folders[d];
    if (m === 'off') return null;
    if (m) return m;
    if (!d) return null;
  }
}

export interface PhonePlan {
  /** Заметкам без постоянного id — выдать (записать в заголовок файла), сверка — на следующем круге. */
  assign: { id: string; cloud: string }[];
  /** Файл новее — в облако (создать или обновить копию). */
  push: { note: Note; cloud: string; mode: PhoneMode }[];
  /** Копию правили на телефоне — в файл. */
  pull: { note: Note; copy: Note }[];
  /** Правку с телефона уже записали в файл — запомнить его новое время. */
  baseline: { copy: Note; at: number }[];
  /** Копии, которым больше нечего отражать (сняли отметку, удалили файл) — убрать из облака. */
  drop: Note[];
  /** Не уходят на телефон: облако такую заметку не примет (больше ~900 КБ, вложенные списки). */
  skip: { note: Note; reason: string }[];
  /** Зеркало: копию положить на телефоне в ту же папку, где файл (dir — путь папки хранилища). */
  place: { cloud: string; dir: string }[];
  /** Зеркало: копия и файл уже в одной папке — только запомнить это (dir — ключ пути). */
  settle: { cloud: string; dir: string }[];
  /** Зеркало: копию переложили на телефоне — переложить файл (titles — папки телефона сверху
   *  вниз, parent — та, в которой копия лежит: остальные родители снимаются). */
  move: { note: Note; copy: Note; titles: string[]; parent: string | null }[];
  /** Зеркало: копию удалили на телефоне — файл в корзину хранилища. */
  trash: { note: Note; copy: Note }[];
}

/** Firestore не берёт документ больше 1 МиБ и список прямо внутри списка. */
const LIMIT = 900_000;
const nestedArray = (v: unknown): boolean =>
  Array.isArray(v) ? v.some((x) => Array.isArray(x) || nestedArray(x)) : !!v && typeof v === 'object' && Object.values(v).some(nestedArray);

/** Почему заметку нельзя отправить на телефон; '' — можно. */
export function phoneProblem(note: Note): string {
  const size = new TextEncoder().encode(JSON.stringify({ b: note.body, p: note.props, t: note.tags })).length;
  if (size > LIMIT) return `слишком большая для телефона (${Math.round(size / 1024)} КБ)`;
  if (nestedArray(note.props)) return 'в свойствах список внутри списка — облако такое не принимает';
  return '';
}

/** Кто над облачной заметкой — папки и заметки-родители (связи child), сверху вниз. */
export function cloudChain(relations: Relation[], byId: Map<string, Note>): (id: string) => Note[] {
  const up = new Map<string, string>();
  for (const r of relations) {
    if (r.deleted || r.type !== 'child' || up.has(r.to)) continue;
    const p = byId.get(r.from);
    if (p && !p.deleted) up.set(r.to, r.from);
  }
  return (id) => {
    const out: Note[] = [];
    const seen = new Set([id]);
    for (let cur = up.get(id); cur && !seen.has(cur); cur = up.get(cur)) {
      seen.add(cur);
      out.unshift(byId.get(cur)!);
    }
    return out;
  };
}

/** Что сделать, чтобы облако и хранилище сошлись. `makeId` — новый постоянный id.
 *  `relations` — связи облака: нужны зеркалу, чтобы знать, в какой папке телефона лежит копия. */
export function planPhoneSync(
  vaultName: string,
  vaultNotes: Note[],
  cloud: Note[],
  folders: PhoneFlags,
  makeId: () => string,
  relations: Relation[] = [],
): PhonePlan {
  const plan: PhonePlan = { assign: [], push: [], pull: [], baseline: [], drop: [], skip: [], place: [], settle: [], move: [], trash: [] };
  const byId = new Map<string, Note>();
  const copies = new Map<string, Note>();
  for (const c of cloud) {
    byId.set(c.id, c);
    const s = c.vaultSync as VaultSync | undefined;
    if (s && s.vault === vaultName && !c.deleted) copies.set(c.id, c);
  }
  const chain = isMirror(folders) ? cloudChain(relations, byId) : null;
  // кто из файлов хозяин копии: один id у двух файлов (копия файла в Obsidian, шаблон) —
  // хозяин тот, с чьего пути копия сделана, остальным — новый id; иначе копия металась бы
  // между ними каждую секунду
  const marked: { n: Note; mode: PhoneMode }[] = [];
  const owner = new Map<string, Note>();
  for (const n of vaultNotes) {
    if (!n.id.startsWith('v:') || !n.vault) continue;
    if (chain && skipDir(n.vault.path)) continue;
    const mode = phoneMode(n, folders);
    if (!mode) continue;
    marked.push({ n, mode });
    const id = n.cloud as string | undefined;
    if (!id) continue;
    const s = copies.get(id)?.vaultSync as VaultSync | undefined;
    const cur = owner.get(id);
    if (!cur || (s && s.path === n.vault.path && cur.vault!.path !== s.path)) owner.set(id, n);
  }
  const wanted = new Set<string>();
  for (const { n, mode } of marked) {
    const id = n.cloud as string | undefined;
    // без id, чужой id (файл перенесли из другого хранилища, облачная заметка не копия) — новый
    const other = id ? byId.get(id) : undefined;
    const foreign = !!other && !other.deleted && !copies.has(id!) && (!!other.vaultSync || other.type === 'folder');
    if (!id || owner.get(id) !== n || foreign) {
      plan.assign.push({ id: n.id, cloud: makeId() });
      continue;
    }
    wanted.add(id);
    // зеркало: копию удалили на телефоне — файл в корзину. Файл правили позже удаления — он
    // главнее, копия оживёт. Надгробие без `dir` оставило само окно (файл пропал) — не приказ.
    if (chain && other?.deleted) {
      const os = other.vaultSync as VaultSync | undefined;
      if (os && os.vault === vaultName && os.dir !== undefined && other.updatedAt >= n.updatedAt) {
        plan.trash.push({ note: n, copy: other });
        continue;
      }
    }
    const problem = phoneProblem(n);
    if (problem) {
      plan.skip.push({ note: n, reason: problem });
      continue;
    }
    const c = copies.get(id);
    const s = c?.vaultSync as VaultSync | undefined;
    const fileDir = dirName(n.vault!.path);
    if (!c || !s) {
      plan.push.push({ note: n, cloud: id, mode });
      if (chain) plan.place.push({ cloud: id, dir: fileDir });
      continue;
    }
    const cloudNew = c.updatedAt > s.cloudAt;
    let pulling = false;
    if (s.at === -1) {
      // правку с телефона только что записали в файл; пока ждали — пришла ещё одна: её тоже в файл
      if (cloudNew) pulling = true;
      else plan.baseline.push({ copy: c, at: n.updatedAt });
    } else {
      const fileNew = n.updatedAt > s.at || s.mode !== mode || s.path !== n.vault!.path;
      // правили и там и там — побеждает позднее
      if (cloudNew && (!fileNew || c.updatedAt > n.updatedAt)) pulling = true;
      else if (fileNew) plan.push.push({ note: n, cloud: id, mode });
    }
    if (pulling) plan.pull.push({ note: n, copy: c });
    // раскладка по папкам — когда текст сошёлся (иначе запись раскладки затёрла бы правку с телефона)
    if (!chain || pulling) continue;
    const fk = dirKey(fileDir);
    const over = chain(id);
    const titles = over.map((x) => x.title);
    const ck = pathKey(titles);
    if (s.dir === undefined || fk !== s.dir) {
      // файл переложили на компьютере (или копию ещё не раскладывали) — телефон идёт следом
      if (ck !== fk) plan.place.push({ cloud: id, dir: fileDir });
      else plan.settle.push({ cloud: id, dir: fk });
    } else if (ck !== s.dir) plan.move.push({ note: n, copy: c, titles, parent: over.length ? over[over.length - 1].id : null });
  }
  for (const [id, c] of copies) if (!wanted.has(id)) plan.drop.push(c);
  return plan;
}

/** Имя папки хранилища из названия с телефона. */
const cleanName = (t: string): string =>
  t
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[._]+/, '') || 'Без названия';

/** Папка хранилища для цепочки названий с телефона: на каждом уровне — уже существующая с тем же
 *  названием (или заметка с таким названием: её папка дочерних), иначе новая. */
export function vaultDirFor(titles: string[], dirs: string[], notes: string[]): string {
  let path = '';
  for (const t of titles) {
    const key = folderKey(t);
    if (!key) continue;
    const at = path;
    const hit =
      dirs.find((d) => dirName(d) === at && folderKey(baseName(d)) === key) ??
      notes.find((p) => dirName(p) === at && folderKey(baseName(p).replace(/\.md$/i, '')) === key)?.replace(/\.md$/i, '');
    const name = hit ? baseName(hit) : cleanName(t);
    path = path ? `${path}/${name}` : name;
  }
  return path;
}

/** Зеркало: облачные папки-отражения, которым больше нечего отражать: папки в хранилище нет
 *  (удалили, переименовали) или она теперь «только на компьютере», и на телефоне в ней пусто. */
export function staleFolders(vaultName: string, cloud: Note[], relations: Relation[], liveDirs: Set<string>): Note[] {
  const alive = new Set(cloud.filter((n) => !n.deleted).map((n) => n.id));
  const full = new Set<string>();
  for (const r of relations) if (!r.deleted && r.type === 'child' && alive.has(r.to)) full.add(r.from);
  return cloud.filter((n) => !n.deleted && n.type === 'folder' && n.vaultDir?.vault === vaultName && !liveDirs.has(n.vaultDir.path) && !full.has(n.id));
}

/** Новое с телефона подождёт столько после последней правки: пока печатают — не забирать. */
export const INBOX_QUIET = 60_000;
/** Файлы тяжелее — сами не скачиваются: такую заметку хозяин забирает сам. */
export const INBOX_FILES = 30 * 1024 * 1024;

/** Зеркало: что из рабочих облачных заметок пора забрать в хранилище само; `wait` — через сколько
 *  мс проверить снова (кто-то ещё «свежий»), null — ждать нечего. */
export function inboxOf(candidates: Note[], now: number): { take: Note[]; wait: number | null } {
  const take: Note[] = [];
  let wait: number | null = null;
  for (const n of candidates) {
    if (n.deleted || n.vaultSync || n.type === 'folder') continue;
    if (!n.title?.trim() && !n.body?.trim() && !n.attachments?.length) continue;
    const heavy = (n.attachments ?? []).filter((a) => !a.local).reduce((s, a) => s + (a.size ?? 0), 0);
    if (heavy > INBOX_FILES) continue;
    const left = (n.updatedAt ?? 0) + INBOX_QUIET - now;
    if (left > 0) wait = wait === null ? left : Math.min(wait, left);
    else take.push(n);
  }
  return { take, wait };
}

/** Файлы, встроенные в текст (`![[книга.pdf]]` — не .md): имена. */
export function embeddedFiles(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/!\[\[([^\]|#]+?\.(?!md\])[a-z0-9]{2,5})(?:[|#][^\]]*)?\]\]/gi)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}
