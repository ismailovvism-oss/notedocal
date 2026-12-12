// Хранилище в памяти: для демонстрации и тестов. После перезагрузки страницы всё возвращается
// к начальному состоянию.

import { StoreConflict, type Store, type StoreEntry, type StoreFile, type StoreReview } from './store.ts';

export interface MemorySeed {
  /** Файлы: путь → текст. Папки заводятся сами по путям. */
  files: Record<string, string>;
  /** Пустые папки (если нужны). */
  dirs?: string[];
  /** Снимки вычитки по пути статьи. */
  reviews?: Record<string, StoreReview>;
}

export class MemoryStore implements Store {
  readonly title: string;
  private files = new Map<string, { text: string; n: number; mtime: number }>();
  private dirs = new Set<string>();
  private reviews = new Map<string, StoreReview>();
  private counter = 0;

  constructor(title: string, seed: MemorySeed) {
    this.title = title;
    const now = Math.floor(Date.now() / 1000);
    for (const [p, text] of Object.entries(seed.files)) this.files.set(p, { text, n: ++this.counter, mtime: now });
    for (const d of seed.dirs ?? []) this.dirs.add(d);
    for (const [p, r] of Object.entries(seed.reviews ?? {})) this.reviews.set(p, { ...r });
  }

  async list(): Promise<StoreEntry[]> {
    const dirs = new Set(this.dirs);
    for (const p of this.files.keys()) {
      for (let d = p.slice(0, Math.max(0, p.lastIndexOf('/'))); d; d = d.slice(0, Math.max(0, d.lastIndexOf('/')))) dirs.add(d);
    }
    const out: StoreEntry[] = [...dirs].sort().map((path) => ({ path, kind: 'dir' as const }));
    for (const [path, f] of [...this.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
      out.push({ path, kind: 'md', version: String(f.n), mtime: f.mtime, size: f.text.length });
    }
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
    if ((cur ? String(cur.n) : null) !== base) throw new StoreConflict();
    const mtime = Math.floor(Date.now() / 1000);
    const n = ++this.counter;
    this.files.set(path, { text, n, mtime });
    return { version: String(n), mtime };
  }

  async getReview(path: string): Promise<StoreReview | null> {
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
