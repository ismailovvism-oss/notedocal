// Сменное хранилище для страницы «Базы» в обычном браузере (vychitka.html).
//
// Настольная «База» читает и пишет файлы через окно Qt (native.ts → baza.py, papka.py). В браузере
// окна нет: webLink.ts подкладывает вместо него объект с теми же слотами, а файлы берёт отсюда.
// Хранилищ два: MemoryStore (демо и тесты) и GithubStore (репозиторий GitHub по личному ключу).
// Поэтому здесь нет ничего про Qt, и всё асинхронное.
//
// Режим хранилища решается один раз, при входе (GithubStore.open), и дальше только читается:
//   • review — общая папка вычитки (`.вычитка/хранилище.json`): видна папка статей и рядом — «Слои»
//     (правила слоёв ИИ, раздел «вычитка: слои» ниже) и «Статьи других» (только читать, раздел
//     «вычитка: статьи других»), правится только текст, у статей есть снимки
//     круга правок; создавать, переносить и удалять нельзя;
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
  /** Папка страницы с правилами слоёв ИИ (LAYERS) — только в режиме вычитки; нет — слоёв нет. */
  readonly layers?: string;
  /** Папка страницы со статьями других читателей (OTHERS) — только читать; нет — раздела нет. */
  readonly others?: string;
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

// ── вычитка: слои ──────────────────────────────────────────────────────────────────────────────
//
// В режиме вычитки рядом со статьями видны правила слоёв ИИ (замечания, понятность, оживлятор…): по ним
// работает ИИ читательницы, она учится по их таблицам приёмов и может их поправить — правка уходит
// автору мостом. Схема путей одна у всех хранилищ и однозначна в обе стороны:
//   • страница `Слои/<файл>.md` ↔ хранилище `слои/<файл>.md` от корня (коллекции vychitka, репозитория):
//     только .md прямо в `слои/` — без вложенных папок и без служебного (на точку);
//   • любой другой путь страницы ↔ `<папка статей>/<путь>`, как было.
// Имя «Слои» в корне страницы занято слоями: статья или папка статей с этим именем (`статьи/Слои/…`,
// `статьи/Слои.md`, в любом регистре) на страницу не попадает и записью не достаётся — иначе две разные
// вещи получили бы один путь (а `Слои.md` рядом с папкой `Слои` дерево вложило бы одно в другое).
// Слои только правят: новый файл, перенос и удаление — отказ (как у статей); снимков круга у них нет.

/** Папка слоёв на странице. */
export const LAYERS = 'Слои';
/** Папка слоёв в хранилище — от корня коллекции или репозитория. */
export const LAYERS_DIR = 'слои';
/** Отказ: страница пробует завести новый файл в «Слоях». */
export const LAYERS_NEW = 'В «Слоях» новых файлов не заводят — только правят те, что есть';

const layerName = (name: string) => !!name && !name.includes('/') && !name.startsWith('.') && /\.md$/i.test(name);
/** Путь страницы → путь слоя в хранилище (`Слои/x.md` → `слои/x.md`); не слой — null. */
export const layerFull = (rel: string): string | null =>
  rel.startsWith(LAYERS + '/') && layerName(rel.slice(LAYERS.length + 1)) ? `${LAYERS_DIR}/${rel.slice(LAYERS.length + 1)}` : null;
/** Путь в хранилище → путь слоя на странице (`слои/x.md` → `Слои/x.md`); не слой — null. */
export const layerRel = (full: string): string | null =>
  full.startsWith(LAYERS_DIR + '/') && layerName(full.slice(LAYERS_DIR.length + 1)) ? `${LAYERS}/${full.slice(LAYERS_DIR.length + 1)}` : null;
/** Путь от папки статей, чьё имя в корне страницы занято слоями (`Слои/…`, `слои.md`). */
export const takenByLayers = (rel: string) => rel.split('/')[0].replace(/\.md$/i, '').toLowerCase() === LAYERS.toLowerCase();
/** Слои показываются, только если их папка не пересекается с папкой статей (у GitHub её задаёт хранилище.json). */
export const layersFit = (articles: string) => {
  const a = articles.toLowerCase();
  return !!a && a !== LAYERS_DIR && !a.startsWith(LAYERS_DIR + '/') && !LAYERS_DIR.startsWith(a + '/');
};

// ── вычитка: статьи других ─────────────────────────────────────────────────────────────────────
//
// Читатели видят статьи друг друга: мост кладёт их в коллекцию каждого — `чужие/<Имя>/<путь>.md`, уже без
// замечаний (переписка остаётся у хозяйки статьи). На странице — `Статьи других/<Имя>/<путь>.md`, только
// читать: запись — отказ, снимков круга нет, а правку мимо страницы мост вернёт как было. Есть только у
// FirestoreStore; имя папки в корне страницы занято — так же, как «Слои».

/** Папка статей других читателей на странице. */
export const OTHERS = 'Статьи других';
/** Она же в хранилище — от корня коллекции. */
export const OTHERS_DIR = 'чужие';
/** Отказ: чужую статью не правят. */
export const OTHERS_READ = 'Это статья другого читателя — её можно только читать';

/** `<Имя>/<путь>.md` — имя обязательно, служебного (на точку) нет. */
const otherName = (name: string) => /^[^/]+\/.+\.md$/i.test(name) && !name.split('/').some((x) => !x || x.startsWith('.'));
/** Путь страницы → путь чужой статьи в хранилище; не она — null. */
export const otherFull = (rel: string): string | null =>
  rel.startsWith(OTHERS + '/') && otherName(rel.slice(OTHERS.length + 1)) ? `${OTHERS_DIR}/${rel.slice(OTHERS.length + 1)}` : null;
/** Путь в хранилище → путь чужой статьи на странице; не она — null. */
export const otherRel = (full: string): string | null =>
  full.startsWith(OTHERS_DIR + '/') && otherName(full.slice(OTHERS_DIR.length + 1)) ? `${OTHERS}/${full.slice(OTHERS_DIR.length + 1)}` : null;
/** Путь от папки статей, чьё имя в корне страницы занято «Статьями других». */
export const takenByOthers = (rel: string) => rel.split('/')[0].replace(/\.md$/i, '').toLowerCase() === OTHERS.toLowerCase();

/** Вычитка со слоями: путь в хранилище ← путь страницы; null — у страницы такого пути нет.
 *  others — видны ли статьи других читателей. */
export function reviewFull(rel: string, articles: string, others = false): string | null {
  if (others && takenByOthers(rel)) return otherFull(rel);
  return layerFull(rel) ?? (takenByLayers(rel) ? null : `${articles}/${rel}`);
}
/** Вычитка со слоями: путь страницы ← путь в хранилище; null — страница этот файл не видит. */
export function reviewRel(full: string, articles: string, others = false): string | null {
  const l = layerRel(full) ?? (others ? otherRel(full) : null);
  if (l) return l;
  if (!full.startsWith(articles + '/')) return null;
  const rel = full.slice(articles.length + 1);
  return takenByLayers(rel) || (others && takenByOthers(rel)) ? null : rel;
}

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
