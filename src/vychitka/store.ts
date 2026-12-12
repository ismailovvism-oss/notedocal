// Сменное хранилище для страницы вычитки в обычном браузере (vychitka.html).
//
// Настольная «База» читает и пишет файлы через окно Qt (native.ts → baza.py). В браузере окна
// нет: webLink.ts подкладывает вместо него объект с теми же слотами, а файлы берёт отсюда.
// Сейчас есть только MemoryStore (демо); сетевое хранилище (репозиторий GitHub) пишется позже
// под этот же интерфейс. Поэтому здесь нет ничего про Qt, и всё асинхронное.
//
// Что нужно будущему хранилищу GitHub:
//   • version — непрозрачная строка: у GitHub это blob sha файла; запись «поверх» чужой правки
//     даёт StoreConflict (PUT /contents с устаревшим sha → 409), а не молча затирает;
//   • снимки вычитки — тоже файлы в репозитории (например `.вычитка/<путь>/до.md`, `после.md`,
//     `замок`), у каждого свой sha: putReviewBefore — условная запись (was → before);
//   • list — одно дерево (git/trees?recursive=1), поэтому в нём сразу version и size.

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
  /** Как назвать хранилище в окне («Вычитка (демо)»). */
  readonly title: string;
  list(): Promise<StoreEntry[]>;
  /** Тексты файлов; нет файла — нет ключа в ответе. */
  read(paths: string[]): Promise<Record<string, StoreFile>>;
  /** Записать файл. base — версия, от которой правили (null — файла ещё не было);
   *  не совпала с текущей — StoreConflict. Ответ — новая версия. */
  write(path: string, text: string, base: string | null): Promise<{ version: string; mtime: number }>;
  /** Снимки вычитки статьи; null — круга не было. */
  getReview(path: string): Promise<StoreReview | null>;
  /** Принята одна правка: снимок «до» меняется на `before`, только если он всё ещё `was`
   *  (иначе StoreConflict — начался новый круг). */
  putReviewBefore(path: string, was: string, before: string): Promise<void>;
  /** Принято всё: снимок «до» убрать (подсветка гаснет). */
  dropReviewBefore(path: string): Promise<void>;
  /** Изменения со стороны (необязательно: у хранилища в памяти их нет). Ответ — отписка. */
  subscribe?(cb: (c: StoreChanges) => void): () => void;
}
