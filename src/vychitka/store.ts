// Сменное хранилище для страницы «Базы» в обычном браузере (vychitka.html).
//
// Настольная «База» читает и пишет файлы через окно Qt (native.ts → baza.py, papka.py). В браузере
// окна нет: webLink.ts подкладывает вместо него объект с теми же слотами, а файлы берёт отсюда.
// Хранилищ два: MemoryStore (демо и тесты) и GithubStore (репозиторий GitHub по личному ключу).
// Поэтому здесь нет ничего про Qt, и всё асинхронное.
//
// Режим хранилища решается один раз, при входе (GithubStore.open), и дальше только читается:
//   • review — общая папка вычитки (`.вычитка/хранилище.json`): видна одна папка статей, правится
//     только текст, есть снимки круга правок; создавать, переносить и удалять нельзя;
//   • base — личная база заметок: всё дерево .md, можно создавать, переносить, удалять, заводить папки.
//
// Договорённости, общие для обоих хранилищ:
//   • version — непрозрачная строка: у GitHub это blob sha файла; запись «поверх» чужой правки
//     даёт StoreConflict (PUT /contents с устаревшим sha → 409), а не молча затирает;
//   • перенос версию не меняет (у GitHub sha содержимого тот же): страница правит дальше от неё;
//   • удаление, как у papka.py, — в корзину `.trash/` хранилища, не насовсем; пустая папка
//     (в git это одна метка `.keep`) убирается совсем — спасать в ней нечего;
//   • пустая папка хранится меткой `.keep` (в git пустых папок нет); служебное — всё, что на точку, —
//     в список не попадает.

/** Файл или папка хранилища; путь — относительный, с «/», как в хранилище-папке «Базы». */
export interface StoreEntry {
  path: string;
  kind: 'md' | 'dir';
  /** Версия содержимого (sha у GitHub, счётчик в памяти). У папок нет. */
  version?: string;
  /** Время правки, секунды (страница сравнивает его, чтобы понять, что файл изменился). */
  mtime?: number;
  size?: number;
}

export interface StoreFile {
  text: string;
  version: string;
  mtime: number;
}

/** Снимки круга вычитки одной статьи (то же, что `zametki вычитка` кладёт на диск). */
export interface StoreReview {
  /** Claude сейчас правит файл. */
  lock: boolean;
  /** Текст файла до круга (начать); null — снимка нет или его приняли. */
  before: string | null;
  /** Текст файла сразу после круга (готово). */
  after: string | null;
}

/** review — общая папка вычитки (только правка текста); base — личная база заметок. */
export type StoreMode = 'review' | 'base';

/** Файл (или снимок) успели изменить: версия, от которой считали, уже не текущая. */
export class StoreConflict extends Error {
  constructor(message = 'Файл уже изменился — обновите страницу') {
    super(message);
    this.name = 'StoreConflict';
  }
}

/** Что изменилось в хранилище со стороны (пути — как в list()). Как событие vaultEvent у окна «Базы». */
export interface StoreChanges {
  changed: StoreEntry[];
  removed: string[];
}

export interface Store {
  /** Как назвать хранилище в окне («Вычитка (демо)», «владелец/название»). */
  readonly title: string;
  /** Режим страницы — решён при входе и больше не меняется. */
  readonly mode: StoreMode;
  list(): Promise<StoreEntry[]>;
  /** Тексты файлов; нет файла — нет ключа в ответе. */
  read(paths: string[]): Promise<Record<string, StoreFile>>;
  /** Записать файл. base — версия, от которой правили (null — файла ещё не было);
   *  не совпала с текущей — StoreConflict. Ответ — новая версия. */
  write(path: string, text: string, base: string | null): Promise<{ version: string; mtime: number }>;
  /** Переложить файл или папку (со всем, что в ней) — одной записью. На месте `to` уже что-то есть —
   *  ошибка «уже есть: …» (как у papka.py); `from` уже нет — StoreConflict. Только в личной базе. */
  move(from: string, to: string): Promise<void>;
  /** Убрать файл или папку: содержимое — в корзину `.trash/` хранилища, пустая папка — совсем.
   *  Нечего убирать — молча. Только в личной базе. */
  remove(path: string): Promise<void>;
  /** Завести папку (пустая — меткой `.keep`); уже есть — ничего. Только в личной базе. */
  mkdir(path: string): Promise<void>;
  /** Снимки вычитки статьи; null — круга не было (в личной базе — всегда). */
  getReview(path: string): Promise<StoreReview | null>;
  /** Принята одна правка: снимок «до» меняется на `before`, только если он всё ещё `was`
   *  (иначе StoreConflict — начался новый круг). */
  putReviewBefore(path: string, was: string, before: string): Promise<void>;
  /** Принято всё: снимок «до» убрать (подсветка гаснет). */
  dropReviewBefore(path: string): Promise<void>;
  /** Изменения со стороны (необязательно: у хранилища в памяти их нет). Ответ — отписка. */
  subscribe?(cb: (c: StoreChanges) => void): () => void;
}

// ── общее для хранилищ ─────────────────────────────────────────────────────────────────────────

/** Корзина хранилища (как `.trash/` у papka.py и Obsidian). */
export const TRASH = '.trash';
/** Метка пустой папки: в git папок без файлов нет. */
export const KEEP = '.keep';
/** Отказ режима вычитки — то же, что слышит страница от веб-замены окна. */
export const REVIEW_ONLY = 'В режиме вычитки это недоступно';

export const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** Путь внутри хранилища: без `/` по краям, без пустых частей, `.`, `..` и `.git`. Иначе — ошибка. */
export function cleanPath(p: string): string {
  const s = String(p ?? '').replace(/^\/+|\/+$/g, '');
  const parts = s.split('/');
  if (!s || parts.some((x) => x === '' || x === '.' || x === '..' || x.toLowerCase() === '.git' || x.includes('\\') || x.includes('\0'))) {
    throw new Error(`недопустимый путь: ${p}`);
  }
  return s;
}

/** Служебное: любая часть пути на точку (`.trash`, `.вычитка`, `.obsidian`, `.keep`) или node_modules. */
export const isService = (rel: string) => rel.split('/').some((x) => x.startsWith('.') || x === 'node_modules');

/** Свободное имя в корзине: «Заметка.md», «Заметка (2).md», … (как у papka.py). taken — занято ли. */
export function freeName(name: string, taken: (candidate: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let k = 2; ; k++) {
    const c = `${stem} (${k})${ext}`;
    if (!taken(c)) return c;
  }
}
