// Хранилище страницы «Базы» в браузере поверх Firestore (учётная запись Google читателя).
// Договорённость — docs/ВЫЧИТКА-FIREBASE.md; запросы — ./firestoreRest.ts (общий с помощником).
//
// Два места одного читателя:
//   • «Вычитка» — коллекция users/{uid}/vychitka, режим review: видны .md папки «статьи» и правила слоёв
//     ИИ — `слои/*.md` под папкой страницы «Слои» (схема путей — store.ts, «вычитка: слои»); статьи других
//     читателей — `чужие/<Имя>/…` под «Статьи других», только читать; снимки круга
//     статей — `.вычитка/снимки/<статья без .md>/` (до.md, после.md, замок), как в общей папке, у слоёв
//     снимков нет; создавать, переносить и удалять нельзя — только править текст;
//   • «Мои заметки» — users/{uid}/zametki, режим base: всё дерево .md, перенос и удаление файла или
//     папки — одним commit (создать новое с exists=false + удалить старое с updateTime), удалённое —
//     в `.trash/`, пустая папка — метка `.keep`.
//
// Беречь чтения (проект общий с notedocal, бесплатный суточный лимит): полный список коллекции
// (одно чтение на документ) — только при входе, при возврате на вкладку не чаще раза в минуту и раз
// в ~5 минут (он ловит удаления). Опрос раз в ~15 с — запрос изменений runQuery `mtime ≥ сейчас − 10 мин`
// (пустой ответ — одно чтение). Документ с уже известной версией — не изменение: текст не перечитывается,
// странице не сообщается. Тексты читаются только у изменённых (кэш по версии).
//
// Версия файла — updateTime документа. Перенос даёт новому документу новую версию; чтобы страница
// правила дальше от прежней (как у GithubStore: «перенос версию не меняет»), запись с прежней версией
// по новому пути принимается за запись от новой — до первой записи.

import {
  KEEP,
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
  reviewFull,
  reviewRel,
  type Store,
  type StoreChanges,
  type StoreEntry,
  type StoreFile,
  type StoreMode,
  type StoreReview,
} from './store.ts';
import type { FirestoreRest, FsFile, FsWrite } from './firestoreRest.ts';
import type { LinkStatus } from './githubStore.ts';

/** Место читателя: коллекция в его users/{uid}. */
export type Place = 'vychitka' | 'zametki';

export interface FirestoreSettings {
  rest: FirestoreRest;
  uid: string;
  place: Place;
  /** Имя читателя — поле `by` у его записей. */
  name: string;
  /** Как назвать место в окне; по умолчанию «Вычитка» / «Мои заметки». */
  title?: string;
}

export interface FirestoreOptions {
  /** Опрос изменений, мс; 0 — не опрашивать сам (тесты зовут poll()). */
  pollMs?: number;
  /** Полный список не реже, мс (ловит удаления). */
  fullMs?: number;
  /** При возврате на вкладку — полный список, если прошлый старше, мс. */
  backFullMs?: number;
}

export const ARTICLES = 'статьи';
export const READER = '.вычитка/читатель.json';
const SNAP = '.вычитка/снимки/';
const LOCK_TTL = 30 * 60 * 1000; // замок старше получаса не считается (как в vychitka.mjs)
/** Окно запроса изменений: запас на расхождение часов пишущих. */
export const WINDOW = 10 * 60 * 1000;
/** list() берёт кэш, если полный список свежее. */
const LIST_FRESH = 60 * 1000;

const stem = (p: string) => p.replace(/\.md$/i, '');
const size = (t: string) => new TextEncoder().encode(t).length;
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');

export const placeTitle = (p: Place) => (p === 'vychitka' ? 'Вычитка' : 'Мои заметки');

/** Подключён ли читатель: `.вычитка/читатель.json` в его vychitka. null — нет (автор ещё не подключил). */
export async function readerOf(rest: FirestoreRest, uid: string): Promise<{ имя: string } | null> {
  const f = await rest.get(`users/${uid}/vychitka`, READER);
  if (!f) return null;
  let j: unknown;
  try {
    j = JSON.parse((f.text ?? '').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Файл подключения (.вычитка/читатель.json) не читается — скажите об этом автору.');
  }
  const name = (j as { имя?: unknown })?.имя;
  return { имя: typeof name === 'string' ? name.trim() : '' };
}

interface Meta {
  version: string;
  /** «Время» для страницы: растёт, когда меняется версия. */
  mtime: number;
  /** Поле mtime документа (мс). */
  stamp: number;
  size?: number;
}

export class FirestoreStore implements Store {
  readonly title: string;
  readonly mode: StoreMode;
  /** Корень страницы в коллекции: «статьи» (вычитка) или '' (заметки). */
  readonly root: string;
  readonly coll: string;
  readonly place: Place;
  /** Папка страницы со слоями (`слои/` коллекции) — в вычитке; в заметках слоёв нет. */
  readonly layers: string | undefined;
  /** Папка страницы со статьями других читателей (`чужие/` коллекции) — в вычитке. */
  readonly others: string | undefined;

  private readonly rest: FirestoreRest;
  private readonly who: string;
  private readonly pollMs: number;
  private readonly fullMs: number;
  private readonly backFullMs: number;

  /** Все документы коллекции по пути (последнее, что знаем). */
  private meta = new Map<string, Meta>();
  /** Тексты: путь → версия и текст. */
  private texts = new Map<string, { version: string; text: string }>();
  /** После переноса: новый путь → прежняя версия (её страница считает текущей до первой записи). */
  private renamed = new Map<string, string>();
  private clock = 0;
  private seq = 0;
  private touched = new Map<string, number>();
  private subs = new Set<(c: StoreChanges) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling: Promise<void> | null = null;
  private lastPoll = 0;
  private lastFull = 0;
  private offDom: (() => void) | undefined;

  private constructor(s: FirestoreSettings, opts: FirestoreOptions) {
    this.rest = s.rest;
    this.place = s.place;
    this.coll = `users/${s.uid}/${s.place}`;
    this.mode = s.place === 'vychitka' ? 'review' : 'base';
    this.root = s.place === 'vychitka' ? ARTICLES : '';
    this.layers = s.place === 'vychitka' ? LAYERS : undefined;
    this.others = s.place === 'vychitka' ? OTHERS : undefined;
    this.who = s.name.trim() || 'Вычитка';
    this.title = s.title ?? placeTitle(s.place);
    this.pollMs = opts.pollMs ?? 15000;
    this.fullMs = opts.fullMs ?? 5 * 60 * 1000;
    this.backFullMs = opts.backFullMs ?? 60 * 1000;
  }

  /** Открыть место: один полный список (без текстов). */
  static async open(s: FirestoreSettings, opts: FirestoreOptions = {}): Promise<FirestoreStore> {
    const st = new FirestoreStore(s, opts);
    await st.fetchAll();
    return st;
  }

  get status(): LinkStatus {
    return this.rest.status;
  }
  onStatus(cb: (s: LinkStatus) => void): () => void {
    return this.rest.onStatus(cb);
  }
  /** Дождаться, пока свои записи дойдут (перед переходом в другое место); не дольше ms. */
  async idle(ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    let calm = 0;
    while (Date.now() < end && calm < 2) {
      await new Promise((r) => setTimeout(r, 120));
      calm = this.rest.writing ? 0 : calm + 1;
    }
  }

  // ── кэш ─────────────────────────────────────────────────────────────────────────────────────

  /** Документ из ответа: версия новее — у файла новое «время». Свою запись, сделанную после начала
   *  запроса (seq0), ответ не перебивает. Ответ — изменился ли файл. */
  private see(f: FsFile, seq0: number): boolean {
    if ((this.touched.get(f.path) ?? 0) > seq0) return false;
    if (f.text !== undefined) this.texts.set(f.path, { version: f.version, text: f.text });
    const old = this.meta.get(f.path);
    if (old && old.version === f.version) return false;
    this.meta.set(f.path, { version: f.version, mtime: ++this.clock, stamp: f.mtime, size: f.text !== undefined ? size(f.text) : undefined });
    this.renamed.delete(f.path);
    return true;
  }

  /** Полный список → кэш; изменения относительно прежнего. */
  private async fetchAll(): Promise<{ changed: string[]; removed: string[] }> {
    const seq0 = this.seq;
    const list = await this.rest.list(this.coll, ['path', 'mtime']);
    this.lastFull = Date.now();
    const seen = new Set<string>();
    const changed: string[] = [];
    for (const f of list) {
      seen.add(f.path);
      if (this.see(f, seq0)) changed.push(f.path);
    }
    const removed: string[] = [];
    for (const p of [...this.meta.keys()]) {
      if (seen.has(p) || (this.touched.get(p) ?? 0) > seq0) continue;
      this.meta.delete(p);
      removed.push(p);
    }
    return { changed, removed };
  }

  /** Запрос изменений за последние WINDOW по часам этого компьютера (удалений не видит). */
  private async fetchSince(): Promise<{ changed: string[]; removed: string[] }> {
    const seq0 = this.seq;
    const list = await this.rest.changedSince(this.coll, Date.now() - WINDOW);
    return { changed: list.filter((f) => this.see(f, seq0)).map((f) => f.path), removed: [] };
  }

  /** Тексты файлов (по путям коллекции) — из кэша; в сеть только те, у кого новая версия. */
  private async fetchTexts(paths: string[]): Promise<void> {
    const need = paths.filter((p) => {
      const m = this.meta.get(p);
      return m && this.texts.get(p)?.version !== m.version;
    });
    if (!need.length) return;
    const seq0 = this.seq;
    const got = await this.rest.batchGet(this.coll, need);
    for (const p of need) {
      const f = got.get(p);
      if (f) this.see(f, seq0);
      else if ((this.touched.get(p) ?? 0) <= seq0) this.meta.delete(p); // убрали; список узнает позже
    }
  }

  private async fetchText(path: string): Promise<string | null> {
    await this.fetchTexts([path]);
    const m = this.meta.get(path);
    const t = this.texts.get(path);
    return m && t && t.version === m.version ? t.text : null;
  }

  // ── Store ───────────────────────────────────────────────────────────────────────────────────

  /** Путь в коллекции ← путь страницы; null — у страницы такого пути нет (имя «Слои» в корне занято). */
  private pathOf(rel: string): string | null {
    if (this.layers) return reviewFull(rel, this.root, !!this.others);
    return this.root ? `${this.root}/${rel}` : rel;
  }
  private fullOf = (rel: string): string => {
    const p = this.pathOf(rel);
    if (p === null) throw new Error(`недопустимый путь: ${rel}`);
    return p;
  };
  /** Путь страницы ← путь в коллекции (того, что страница видит: isPage, keepDir). */
  private relOf = (full: string): string => (this.layers ? (reviewRel(full, this.root, !!this.others) ?? full) : this.root ? full.slice(this.root.length + 1) : full);
  private inRoot = (full: string) => !this.root || full.startsWith(this.root + '/');
  private isPage(full: string): boolean {
    if (!/\.md$/i.test(full)) return false;
    if (this.layers) return reviewRel(full, this.root, !!this.others) !== null;
    if (!this.inRoot(full)) return false;
    return this.mode === 'review' || !isService(this.relOf(full));
  }
  /** Слой ли это (путь страницы). */
  private isLayer = (rel: string) => !!this.layers && layerFull(rel) !== null;
  /** Статья другого читателя (путь страницы): только читать. */
  private isOther = (rel: string) => !!this.others && otherFull(rel) !== null;
  private keepDir(full: string): string | null {
    if (this.mode !== 'base' || !this.inRoot(full) || baseOf(full) !== KEEP) return null;
    const d = dirOf(this.relOf(full));
    return d && !isService(d) ? d : null;
  }
  private entryOf(rel: string): StoreEntry {
    const m = this.meta.get(this.fullOf(rel))!;
    return { path: rel, kind: 'md', version: m.version, mtime: m.mtime, ...(m.size !== undefined ? { size: m.size } : {}) };
  }
  private dirsNow(): Set<string> {
    const d = new Set<string>();
    const add = (x: string) => {
      for (; x; x = dirOf(x)) d.add(x);
    };
    for (const p of this.meta.keys()) {
      if (this.isPage(p)) add(dirOf(this.relOf(p)));
      else {
        const k = this.keepDir(p);
        if (k) add(k);
      }
    }
    return d;
  }

  async list(): Promise<StoreEntry[]> {
    if (Date.now() - this.lastFull > LIST_FRESH) await this.fetchAll();
    const pages = [...this.meta.keys()].filter((p) => this.isPage(p)).map(this.relOf).sort();
    return [...[...this.dirsNow()].sort().map((path) => ({ path, kind: 'dir' as const })), ...pages.map((p) => this.entryOf(p))];
  }

  async read(paths: string[]): Promise<Record<string, StoreFile>> {
    const fulls = paths.map((p) => this.pathOf(p)).filter((p): p is string => p !== null && this.meta.has(p));
    await this.fetchTexts(fulls);
    const out: Record<string, StoreFile> = {};
    for (const rel of paths) {
      const full = this.pathOf(rel);
      if (full === null) continue;
      const m = this.meta.get(full);
      const t = this.texts.get(full);
      if (m && t && t.version === m.version) out[rel] = { text: t.text, version: m.version, mtime: m.mtime };
    }
    return out;
  }

  /** Своя запись легла: кэш — сразу, опрос её за чужую не примет. */
  private mine(path: string, version: string, text: string | null, stamp: number, keepMtime?: number) {
    this.touched.set(path, ++this.seq);
    if (text === null) {
      this.meta.delete(path);
      this.texts.delete(path);
      this.renamed.delete(path);
      return;
    }
    this.texts.set(path, { version, text });
    this.meta.set(path, { version, mtime: keepMtime ?? ++this.clock, stamp, size: size(text) });
  }

  async write(path: string, text: string, base: string | null): Promise<{ version: string; mtime: number }> {
    const rel = cleanPath(path);
    const full = this.fullOf(rel);
    if (this.isOther(rel)) throw new Error(OTHERS_READ);
    if (base === null && this.isLayer(rel)) throw new Error(LAYERS_NEW);
    let from = base;
    const cur = this.meta.get(full);
    if (from !== null && cur && this.renamed.get(full) === from) from = cur.version; // правка сразу после переноса
    const now = Date.now();
    const r = await this.rest.put(this.coll, full, text, { mtime: now, by: this.who }, from === null ? { exists: false } : { updateTime: from });
    this.renamed.delete(full);
    this.mine(full, r.version, text, now);
    return { version: r.version, mtime: this.meta.get(full)!.mtime };
  }

  // ── личная база: перенос, удаление, папки ────────────────────────────────────────────────────

  private needBase() {
    if (this.mode !== 'base') throw new Error(REVIEW_ONLY);
  }

  /** Одна атомарная запись по плану. План строится по кэшу, освежённому запросом изменений; не
   *  совпало предусловие (кэш устарел) — полный список и заново, до трёх раз. */
  private async commitPlan(plan: () => { writes: FsWrite[]; moved?: Map<string, string> }): Promise<void> {
    await this.fetchSince().catch(() => undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await this.fetchAll();
      const { writes, moved } = plan();
      if (!writes.length) return;
      // тексты переносимого — из кэша; в сеть только те, что ещё не читались
      const puts = writes.filter((w): w is Extract<FsWrite, { op: 'put' }> => w.op === 'put');
      await this.fetchTexts([...(moved?.values() ?? [])]);
      let lost = false;
      for (const w of puts) {
        const src = moved?.get(w.path);
        if (src === undefined) continue;
        const t = this.texts.get(src);
        const m = this.meta.get(src);
        if (!t || !m || t.version !== m.version) lost = true;
        else w.text = t.text;
      }
      if (lost) continue; // источник успели убрать — заново по свежему списку
      let versions: string[];
      try {
        versions = await this.rest.commit(this.coll, writes);
      } catch (e) {
        if (e instanceof StoreConflict) continue;
        throw e;
      }
      // время переехавших — прежнее (содержимое то же): считать до того, как старые пути уйдут из кэша
      const was = new Map([...(moved ?? [])].map(([to, from]) => [to, this.meta.get(from)]));
      writes.forEach((w) => w.op === 'delete' && this.mine(w.path, '', null, 0));
      writes.forEach((w, i) => {
        if (w.op !== 'put') return;
        const old = was.get(w.path);
        this.mine(w.path, versions[i], w.text, w.mtime, old?.mtime);
        if (old) this.renamed.set(w.path, old.version);
      });
      return;
    }
    throw new StoreConflict('Хранилище в это время меняли в другом месте — повторите через минуту');
  }

  /** Папка, откуда ушли (не корень), осталась бы без файлов — метка `.keep`, как у papka.py. */
  private keepParent(from: string, writes: FsWrite[], now: number) {
    const parent = dirOf(from);
    if (!parent || parent === this.root || !this.inRoot(parent)) return;
    const gone = new Set(writes.filter((w) => w.op === 'delete').map((w) => w.path));
    const pre = parent + '/';
    if ([...this.meta.keys()].some((p) => p.startsWith(pre) && !gone.has(p))) return;
    if (writes.some((w) => w.op === 'put' && w.path.startsWith(pre))) return;
    writes.push({ op: 'put', path: pre + KEEP, text: '', mtime: now, by: this.who, pre: { exists: false } });
  }

  async move(from: string, to: string): Promise<void> {
    this.needBase();
    from = cleanPath(from);
    to = cleanPath(to);
    if (to === from || to.startsWith(from + '/')) throw new Error('Папку нельзя положить в саму себя');
    const F = this.fullOf(from);
    const T = this.fullOf(to);
    await this.commitPlan(() => {
      const src = [...this.meta].filter(([p]) => under(p, F));
      if (!src.length) throw new StoreConflict(`«${baseOf(from)}» уже нет — его убрали или переложили в другом месте. Обновите страницу (F5).`);
      if ([...this.meta.keys()].some((p) => under(p, T))) throw new Error(`уже есть: ${to}`);
      const now = Date.now();
      const writes: FsWrite[] = [];
      const moved = new Map<string, string>();
      for (const [p, m] of src) {
        const np = T + p.slice(F.length);
        moved.set(np, p);
        writes.push({ op: 'put', path: np, text: '', mtime: now, by: this.who, pre: { exists: false } }, { op: 'delete', path: p, pre: { updateTime: m.version } });
      }
      this.keepParent(F, writes, now);
      return { writes, moved };
    });
  }

  async remove(path: string): Promise<void> {
    this.needBase();
    path = cleanPath(path);
    const P = this.fullOf(path);
    const trash = this.fullOf(TRASH);
    await this.commitPlan(() => {
      const src = [...this.meta].filter(([p]) => under(p, P));
      const writes: FsWrite[] = src.map(([p, m]) => ({ op: 'delete' as const, path: p, pre: { updateTime: m.version } }));
      if (!src.length) return { writes };
      const now = Date.now();
      const moved = new Map<string, string>();
      // есть что спасать — в корзину; пустая папка (одна метка) — просто убрать
      if (src.some(([p]) => baseOf(p) !== KEEP)) {
        const name = freeName(baseOf(path), (c) => [...this.meta.keys()].some((p) => under(p, `${trash}/${c}`)));
        for (const [p] of src) {
          const np = `${trash}/${name}${p.slice(P.length)}`;
          moved.set(np, p);
          writes.push({ op: 'put', path: np, text: '', mtime: now, by: this.who, pre: { exists: false } });
        }
      }
      this.keepParent(P, writes, now);
      return { writes, moved };
    });
  }

  async mkdir(path: string): Promise<void> {
    this.needBase();
    path = cleanPath(path);
    const P = this.fullOf(path);
    if (this.meta.has(P)) throw new Error(`уже есть файл: ${path}`);
    if ([...this.meta.keys()].some((p) => p.startsWith(P + '/'))) return; // папка уже есть
    const keep = `${P}/${KEEP}`;
    const now = Date.now();
    try {
      const r = await this.rest.put(this.coll, keep, '', { mtime: now, by: this.who }, { exists: false });
      this.mine(keep, r.version, '', now);
    } catch (e) {
      if (!(e instanceof StoreConflict)) throw e; // метку уже завели в другом месте — папка есть
    }
  }

  // ── вычитка: снимки круга ─────────────────────────────────────────────────────────────────────

  private snap = (rel: string, file: string) => `${SNAP}${stem(rel)}/${file}`;

  /** Когда снимки статьи последний раз сверяли прямо с хранилищем (см. getReview). */
  private lockChecked = new Map<string, number>();

  /** Снимки круга. Страница спрашивает раз в 3 с — ответ из кэша. Удаление запрос изменений не видит,
   *  а «бросить» только удаляет (до.md, замок): пока у открытой статьи стоит замок, её снимки сверяются
   *  прямо — не чаще раза за период опроса (3 чтения), иначе полоска «Claude правит» висела бы до
   *  полного списка. */
  async getReview(path: string): Promise<StoreReview | null> {
    if (this.mode !== 'review' || this.isLayer(path) || this.isOther(path)) return null; // у слоёв и чужих статей круга нет
    const names = ['до.md', 'после.md', 'замок'].map((f) => this.snap(path, f));
    if (!names.some((p) => this.meta.has(p))) return null;
    await this.fetchTexts(names.filter((p) => this.meta.has(p)));
    const text = (p: string) => {
      const m = this.meta.get(p);
      const t = this.texts.get(p);
      return m && t && t.version === m.version ? t.text : null;
    };
    const fresh = (lock: string | null) => {
      const t = lock === null ? NaN : Number(lock.trim());
      return Number.isFinite(t) && Date.now() - t < LOCK_TTL;
    };
    const last = this.lockChecked.get(path);
    if (!fresh(text(names[2]))) this.lockChecked.delete(path);
    else if (last === undefined) this.lockChecked.set(path, Date.now()); // замок только что узнали
    else if (Date.now() - last >= this.pollMs) {
      this.lockChecked.set(path, Date.now());
      const seq0 = this.seq;
      const got = await this.rest.batchGet(this.coll, names);
      for (const p of names) {
        const f = got.get(p);
        if (f) this.see(f, seq0);
        else if ((this.touched.get(p) ?? 0) <= seq0) this.meta.delete(p);
      }
    }
    const [before, after, lock] = names.map(text);
    if (!before && !after && lock === null) return null;
    return { lock: fresh(lock), before, after };
  }

  async putReviewBefore(path: string, was: string, before: string): Promise<void> {
    if (this.mode !== 'review') throw new StoreConflict('В личной базе снимков вычитки нет');
    if (this.isLayer(path)) throw new StoreConflict('У слоёв снимков вычитки нет');
    if (this.isOther(path)) throw new StoreConflict(OTHERS_READ);
    const p = this.snap(path, 'до.md');
    const bad = () => new StoreConflict('Снимок «до» уже другой — обновите заметку');
    if (!this.meta.has(p) || (await this.fetchText(p)) !== was) throw bad();
    const cur = this.meta.get(p)!;
    const now = Date.now();
    try {
      const r = await this.rest.put(this.coll, p, before, { mtime: now, by: this.who }, { updateTime: cur.version });
      this.mine(p, r.version, before, now);
    } catch (e) {
      throw e instanceof StoreConflict ? bad() : e;
    }
  }

  async dropReviewBefore(path: string): Promise<void> {
    if (this.mode !== 'review' || this.isLayer(path) || this.isOther(path)) return;
    const p = this.snap(path, 'до.md');
    const m = this.meta.get(p);
    if (!m) return;
    try {
      await this.rest.delete(this.coll, p, { updateTime: m.version });
    } catch (e) {
      throw e instanceof StoreConflict ? new StoreConflict('Снимок «до» уже другой — обновите заметку') : e;
    }
    this.mine(p, '', null, 0);
  }

  // ── опрос изменений ───────────────────────────────────────────────────────────────────────────

  /** Один опрос: запрос изменений или (full, или пора) полный список; что изменилось в видимой
   *  части — подписчикам. Ошибки сети не бросает (состояние «нет связи», повтор при следующем). */
  poll(full?: boolean): Promise<void> {
    if (this.polling) return this.polling;
    this.lastPoll = Date.now();
    const all = full ?? Date.now() - this.lastFull >= this.fullMs;
    const dirs0 = this.dirsNow();
    this.polling = (async () => {
      let d: { changed: string[]; removed: string[] };
      try {
        d = all ? await this.fetchAll() : await this.fetchSince();
      } catch {
        return; // состояние связи уже выставлено
      }
      const changed = d.changed.filter((p) => this.isPage(p)).map((p) => this.entryOf(this.relOf(p)));
      const removed = d.removed.filter((p) => this.isPage(p)).map(this.relOf);
      const dirs1 = this.dirsNow();
      const born = [...dirs1].filter((x) => !dirs0.has(x)).sort();
      const gone = [...dirs0].filter((x) => !dirs1.has(x));
      if (!changed.length && !removed.length && !born.length && !gone.length) return;
      changed.unshift(...born.map((path) => ({ path, kind: 'dir' as const })));
      removed.push(...gone);
      for (const cb of this.subs) cb({ changed, removed });
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  subscribe(cb: (c: StoreChanges) => void): () => void {
    this.subs.add(cb);
    this.watch();
    return () => {
      this.subs.delete(cb);
      if (!this.subs.size) this.unwatch();
    };
  }
  private watch() {
    if (this.timer || !this.pollMs) return;
    const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    this.timer = setInterval(() => visible() && void this.poll(), this.pollMs);
    // вернулись на вкладку — спросить сразу (не чаще раза в 2 с: visibilitychange и focus приходят парой);
    // полный список — только если прошлый старше минуты
    const back = () => visible() && Date.now() - this.lastPoll > 2000 && void this.poll(Date.now() - this.lastFull > this.backFullMs);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', back);
    if (typeof window !== 'undefined') window.addEventListener('focus', back);
    this.offDom = () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', back);
      if (typeof window !== 'undefined') window.removeEventListener('focus', back);
    };
  }
  private unwatch() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.offDom?.();
    this.offDom = undefined;
  }
  dispose() {
    this.subs.clear();
    this.unwatch();
  }
}
