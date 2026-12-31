// Хранилище в памяти: для демонстрации и тестов. После перезагрузки страницы всё возвращается
// к начальному состоянию. Ведёт себя как GithubStore: служебное (на точку) в список не попадает,
// удалённое уходит в `.trash/`, перенос сохраняет версию. Пути здесь — сразу пути страницы: слои
// (seed.layers) лежат прямо под `Слои/`, без перевода в `слои/`.

import {
  LAYERS,
  LAYERS_NEW,
  OTHERS,
  OTHERS_READ,
  REVIEW_ONLY,
  StoreConflict,
  TRASH,
  baseOf,
  cleanPath,
  dirOf,
  freeName,
  isService,
  layerFull,
  otherFull,
  type Store,
  type StoreEntry,
  type StoreFile,
  type StoreMode,
  type StoreReview,
} from './store.ts';

export interface MemorySeed {
  /** Файлы: путь → текст. Папки заводятся сами по путям. */
  files: Record<string, string>;
  /** Пустые папки (если нужны). */
  dirs?: string[];
  /** Снимки вычитки по пути статьи. */
  reviews?: Record<string, StoreReview>;
  /** Режим страницы; по умолчанию — вычитка (демо). */
  mode?: StoreMode;
  /** В вычитке файлы `Слои/*.md` — правила слоёв ИИ (store.ts, «вычитка: слои»). */
  layers?: boolean;
  /** В вычитке файлы `Статьи других/<Имя>/*.md` — только читать (store.ts, «вычитка: статьи других»). */
  others?: boolean;
}

const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');

export class MemoryStore implements Store {
  readonly title: string;
  readonly mode: StoreMode;
  readonly layers: string | undefined;
  readonly others: string | undefined;
  private files = new Map<string, { text: string; n: number; mtime: number }>();
  private dirs = new Set<string>();
  private reviews = new Map<string, StoreReview>();
  private counter = 0;

  constructor(title: string, seed: MemorySeed) {
    this.title = title;
    this.mode = seed.mode ?? 'review';
    this.layers = this.mode === 'review' && seed.layers ? LAYERS : undefined;
    this.others = this.mode === 'review' && seed.others ? OTHERS : undefined;
    const now = Math.floor(Date.now() / 1000);
    for (const [p, text] of Object.entries(seed.files)) this.files.set(p, { text, n: ++this.counter, mtime: now });
    for (const d of seed.dirs ?? []) this.dirs.add(d);
    for (const [p, r] of Object.entries(seed.reviews ?? {})) this.reviews.set(p, { ...r });
  }

  async list(): Promise<StoreEntry[]> {
    const dirs = new Set<string>();
    const add = (start: string) => {
      for (let d = start; d; d = dirOf(d)) dirs.add(d);
    };
    for (const d of this.dirs) if (!isService(d)) add(d);
    const files = [...this.files].filter(([p]) => !isService(p)).sort(([a], [b]) => (a < b ? -1 : 1));
    for (const [p] of files) add(dirOf(p));
    const out: StoreEntry[] = [...dirs].sort().map((path) => ({ path, kind: 'dir' as const }));
    for (const [path, f] of files) out.push({ path, kind: 'md', version: String(f.n), mtime: f.mtime, size: f.text.length });
    return out;
  }

  async read(paths: string[]): Promise<Record<string, StoreFile>> {
    const out: Record<string, StoreFile> = {};
    for (const p of paths) {
      const f = this.files.get(p);
      if (f) out[p] = { text: f.text, version: String(f.n), mtime: f.mtime };
    }
    return out;
  }

  async write(path: string, text: string, base: string | null): Promise<{ version: string; mtime: number }> {
    const cur = this.files.get(path);
    if (this.isOther(path)) throw new Error(OTHERS_READ);
    if (!cur && this.isLayer(path)) throw new Error(LAYERS_NEW);
    if ((cur ? String(cur.n) : null) !== base) throw new StoreConflict();
    const mtime = Math.floor(Date.now() / 1000);
    const n = ++this.counter;
    this.files.set(path, { text, n, mtime });
    return { version: String(n), mtime };
  }

  private exists(p: string) {
    if (this.dirs.has(p) || this.files.has(p)) return true;
    for (const f of this.files.keys()) if (f.startsWith(p + '/')) return true;
    for (const d of this.dirs) if (d.startsWith(p + '/')) return true;
    return false;
  }
  private base() {
    if (this.mode !== 'base') throw new Error(REVIEW_ONLY);
  }
  private isLayer = (p: string) => !!this.layers && layerFull(p) !== null;
  private isOther = (p: string) => !!this.others && otherFull(p) !== null;
  /** Всё под путём — на новое место; версия и время файлов те же. Папка, откуда ушли, остаётся. */
  private relocate(from: string, to: string) {
    for (const [p, f] of [...this.files]) {
      if (!under(p, from)) continue;
      this.files.delete(p);
      this.files.set(to + p.slice(from.length), f);
    }
    for (const d of [...this.dirs]) {
      if (!under(d, from)) continue;
      this.dirs.delete(d);
      this.dirs.add(to + d.slice(from.length));
    }
    if (dirOf(from)) this.dirs.add(dirOf(from));
  }

  async move(from: string, to: string): Promise<void> {
    this.base();
    from = cleanPath(from);
    to = cleanPath(to);
    if (!this.exists(from)) throw new StoreConflict(`«${baseOf(from)}» уже нет — его убрали или переложили в другом месте`);
    if (under(to, from)) throw new Error('Папку нельзя положить в саму себя');
    if (this.exists(to)) throw new Error(`уже есть: ${to}`);
    this.relocate(from, to);
  }

  async remove(path: string): Promise<void> {
    this.base();
    path = cleanPath(path);
    const real = [...this.files.keys()].some((p) => under(p, path));
    if (!real) {
      // пустая папка (или ничего): убрать совсем
      for (const d of [...this.dirs]) if (under(d, path)) this.dirs.delete(d);
      if (dirOf(path)) this.dirs.add(dirOf(path));
      return;
    }
    const name = freeName(baseOf(path), (c) => this.exists(`${TRASH}/${c}`));
    this.relocate(path, `${TRASH}/${name}`);
  }

  async mkdir(path: string): Promise<void> {
    this.base();
    path = cleanPath(path);
    if (this.files.has(path)) throw new Error(`уже есть файл: ${path}`);
    this.dirs.add(path);
  }

  async getReview(path: string): Promise<StoreReview | null> {
    if (this.isLayer(path) || this.isOther(path)) return null; // у слоёв и чужих статей круга нет
    const r = this.reviews.get(path);
    return r ? { ...r } : null;
  }

  async putReviewBefore(path: string, was: string, before: string): Promise<void> {
    const r = this.reviews.get(path);
    if (!r || r.before !== was) throw new StoreConflict('Снимок «до» уже другой — обновите заметку');
    this.reviews.set(path, { ...r, before });
  }

  async dropReviewBefore(path: string): Promise<void> {
    const r = this.reviews.get(path);
    if (r) this.reviews.set(path, { ...r, before: null });
  }
}
