// Хранилище страницы «Базы» в браузере поверх REST API GitHub (или местного стенда, scripts/vychitka-stand.mjs).
//
// Режим решается при входе (open), один раз:
//   • вычитка — в репозитории есть `.вычитка/хранилище.json` (docs/ВЫЧИТКА-ВЕБ.md): статьи лежат в папке
//     из его поля «статьи», снимки круга правок — в `.вычитка/снимки/<статья без .md>/` (до.md, после.md,
//     замок). Страница видит `.md` внутри папки статей и правила слоёв ИИ — `слои/*.md` от корня
//     репозитория под папкой страницы «Слои» (схема путей — store.ts, «вычитка: слои»); всё прочее
//     (инструкции, снимки) в дереве не показывается. Создавать, переносить и удалять нельзя — только
//     править текст; у слоёв снимков круга нет.
//   • личная база — признака нет (или в «хранилище» указана папка внутри: «владелец/название/папка»):
//     видно всё дерево `.md` от корня, кроме служебного (части пути на точку, node_modules); пустые
//     папки держит метка `.keep`. Перенос и удаление файла или целой папки — одной записью через Git
//     Data API (новое дерево от base_tree, коммит, сдвиг ветки); удалённое — в корзину `.trash/` корня.
//
// Сеть берегут так: список — одно дерево (`git/trees?recursive=1`), у каждого файла там sha;
// тексты кэшируются по sha (тот же sha — тот же текст, повторно не читается никогда). Состояние
// вычитки страница спрашивает каждые 3 с — это ответ из кэша дерева и текстов, в сеть он идёт
// только когда у снимка новый sha. Изменения со стороны (ИИ редактора, другой браузер) приносит опрос
// дерева раз в ~20 с и при возврате на вкладку; по разнице sha он сообщает странице об изменённых
// и удалённых файлах тем же событием, каким настольная «База» сообщает об изменениях на диске.
//
// Ключ: только в заголовке запроса. Он не попадает ни в адреса, ни в сообщения об ошибках, ни в консоль.
// Без зависимостей от Qt и DOM (в тестах работает под Node: document/window проверяются на месте).

import {
  KEEP,
  LAYERS,
  LAYERS_NEW,
  REVIEW_ONLY,
  StoreConflict,
  TRASH,
  baseOf,
  cleanPath,
  dirOf,
  freeName,
  isService,
  layerFull,
  layersFit,
  reviewFull,
  reviewRel,
  type Store,
  type StoreChanges,
  type StoreEntry,
  type StoreFile,
  type StoreMode,
  type StoreReview,
} from './store.ts';

export interface GithubSettings {
  /** Адрес API; по умолчанию https://api.github.com (стенд — http://127.0.0.1:8787). */
  api?: string;
  /** «владелец/название»; для личной базы в папке репозитория — «владелец/название/папка/внутри». */
  repo: string;
  /** Ветка; по умолчанию main. */
  branch?: string;
  /** Личный ключ GitHub (fine-grained, право Contents: Read and write). */
  key: string;
  /** Имя редактора — в сообщениях коммитов («Амина: правка — …»). */
  name: string;
}

/** «владелец/название[/папка/внутри]» → репозиторий и папка-корень (пусто — весь репозиторий). */
export function parseRepo(value: string): { repo: string; root: string } {
  const m = String(value ?? '').trim().replace(/\/+$/, '').match(/^([^/\s]+)\/([^/\s]+)(?:\/(.+))?$/);
  if (!m) throw new Error('Хранилище пишется как «владелец/название», например avtor/vychitka (папка внутри — avtor/zametki/Амина)');
  let root = '';
  if (m[3]) {
    try {
      root = cleanPath(m[3]);
    } catch {
      throw new Error('Папка внутри хранилища записана неверно: части пути через «/», без «..»');
    }
    if (isService(root)) throw new Error('Служебную папку (на точку) открыть нельзя');
  }
  return { repo: `${m[1]}/${m[2]}`, root };
}

export interface GithubOptions {
  /** Как часто опрашивать дерево, мс; 0 — не опрашивать сам (тесты зовут poll()). */
  pollMs?: number;
}

/** Состояние связи: ok; offline — нет сети (повтор при следующем опросе); auth — ключ отвергнут. */
export type LinkStatus = 'ok' | 'offline' | 'auth';

const LOCK_TTL = 30 * 60 * 1000; // замок старше получаса не считается (как в vychitka.mjs)
const SNAP = '.вычитка/снимки/';
const MARK = '.вычитка/хранилище.json';
const PAR = 6; // сколько файлов читать одновременно
/** sha пустого файла в git (метка `.keep`). */
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** Одно изменение записи через Git Data API: sha — содержимое (тот же blob — перенос), null — убрать. */
interface Change {
  path: string;
  sha: string | null;
  size?: number;
  /** Откуда переехал (то же содержимое): время правки — прежнее. */
  from?: string;
}

interface Meta {
  sha: string;
  size: number;
  mtime: number;
}
interface Resp {
  status: number;
  json: any;
}

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const stem = (p: string) => p.replace(/\.md$/i, '');
const nameOf = (p: string) => stem(p.slice(p.lastIndexOf('/') + 1));

/** base64 (с переводами строк, как отдаёт GitHub) → строка UTF-8; метка BOM не теряется. */
export function fromBase64(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}
/** Строка → base64 через байты UTF-8 (не btoa напрямую: он не знает кириллицы). */
export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export class GithubStore implements Store {
  readonly title: string;
  /** Режим страницы: вычитка (есть `.вычитка/хранилище.json`) или личная база. */
  readonly mode: StoreMode;
  /** Корень страницы в репозитории: папка статей (вычитка), папка личной базы или '' — весь репозиторий. */
  readonly root: string;
  /** Папка страницы со слоями (`слои/` репозитория) — в вычитке; в личной базе слоёв нет. */
  readonly layers: string | undefined;
  status: LinkStatus = 'ok';

  private readonly api: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly key: string;
  private readonly who: string;
  private readonly pollMs: number;

  /** Все файлы репозитория по полному пути (дерево последнего ответа). */
  private meta = new Map<string, Meta>();
  /** Тексты по sha. */
  private texts = new Map<string, string>();
  private inflight = new Map<string, Promise<string | null>>();
  private clock = 0;
  /** Своя запись по полному пути: опрос, начатый до неё, этот путь не трогает. */
  private seq = 0;
  private touched = new Map<string, number>();
  private subs = new Set<(c: StoreChanges) => void>();
  private watchers = new Set<(s: LinkStatus) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling: Promise<void> | null = null;
  private lastPoll = 0;
  private offDom: (() => void) | undefined;
  /** Сколько записей сейчас в пути (не GET): перед уходом со страницы их дожидаются. */
  private writing = 0;

  private constructor(s: GithubSettings, place: { repo: string; root: string; mode: StoreMode }, opts: GithubOptions) {
    this.api = (s.api || 'https://api.github.com').replace(/\/+$/, '');
    this.repo = place.repo;
    this.branch = (s.branch || 'main').trim();
    this.key = s.key.trim();
    this.who = s.name.trim() || 'Вычитка';
    this.root = place.root;
    this.mode = place.mode;
    // папка статей из хранилище.json могла бы совпасть со «слои/» — тогда слоёв на странице нет
    this.layers = place.mode === 'review' && layersFit(place.root) ? LAYERS : undefined;
    this.pollMs = opts.pollMs ?? 20000;
    this.title = place.mode === 'base' && place.root ? `${place.repo}/${place.root}` : place.repo;
  }

  /** Прежнее имя корня: папка статей общей папки вычитки. */
  get articles(): string {
    return this.root;
  }

  /** Войти: одно дерево и (если есть) чтение `.вычитка/хранилище.json` — по нему решается режим.
   *  Ошибка — по-русски, готовая к показу. */
  static async open(s: GithubSettings, opts: GithubOptions = {}): Promise<GithubStore> {
    const { repo, root } = parseRepo(s.repo);
    if (!s.key.trim()) throw new Error('Не указан ключ');
    // заголовок запроса принимает только латиницу и знаки; иначе браузер оборвал бы запрос, и это выглядело бы как «нет связи»
    if (!/^[\x21-\x7e]+$/.test(s.key.trim())) throw new Error('Ключ не подошёл: в нём есть пробелы или не латинские буквы — вставьте его заново, целиком.');
    const probe = new GithubStore(s, { repo, root: '', mode: 'review' }, opts);
    await probe.fetchTree();
    let place: { repo: string; root: string; mode: StoreMode };
    if (root) {
      // личная база папкой в репозитории (в том числе в общей папке вычитки)
      if (![...probe.meta.keys()].some((p) => p.startsWith(root + '/'))) {
        throw new Error(`В хранилище нет папки «${root}». Проверьте, как она написана: большие и маленькие буквы различаются.`);
      }
      place = { repo, root, mode: 'base' };
    } else if (probe.meta.has(MARK)) {
      let cfg: unknown;
      try {
        cfg = JSON.parse((await probe.fetchText(MARK)) ?? '');
      } catch {
        throw new Error('Файл .вычитка/хранилище.json не читается — это не общая папка вычитки');
      }
      const dir = String((cfg as { статьи?: unknown })?.статьи ?? '').replace(/^\/+|\/+$/g, '');
      if (!dir || dir.split('/').some((x) => x === '..' || x === '.' || x === '')) throw new Error('В .вычитка/хранилище.json не указана папка статей (поле «статьи»)');
      place = { repo, root: dir, mode: 'review' };
    } else {
      place = { repo, root: '', mode: 'base' };
    }
    const store = new GithubStore(s, place, opts);
    store.meta = probe.meta;
    store.texts = probe.texts;
    store.clock = probe.clock;
    return store;
  }

  // ── сеть ────────────────────────────────────────────────────────────────────────────────────

  private setStatus(s: LinkStatus) {
    if (s === this.status) return;
    this.status = s;
    for (const w of this.watchers) w(s);
  }
  /** Подписка на состояние связи («нет связи», «ключ не подошёл»); сразу сообщает текущее. */
  onStatus(cb: (s: LinkStatus) => void): () => void {
    this.watchers.add(cb);
    cb(this.status);
    return () => void this.watchers.delete(cb);
  }

  /** Дождаться, пока свои записи дойдут (перед переходом в другое хранилище); не дольше ms. */
  async idle(ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    let calm = 0;
    while (Date.now() < end && calm < 2) {
      await new Promise((r) => setTimeout(r, 120));
      calm = this.writing ? 0 : calm + 1;
    }
  }

  private async call(method: string, path: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<Resp> {
    if (method === 'GET') return this.request(method, path, body, accept);
    this.writing++;
    try {
      return await this.request(method, path, body, accept);
    } finally {
      this.writing--;
    }
  }

  private async request(method: string, path: string, body: unknown, accept: string): Promise<Resp> {
    let r: Response;
    try {
      r = await fetch(`${this.api}/repos/${this.repo}/${path}`, {
        method,
        // no-cache: GitHub отдаёт ответы с max-age=60 — без проверки после своей записи читалось бы старое;
        // проверка идёт по ETag, а ответ 304 лимит запросов не тратит
        cache: 'no-cache',
        headers: { Authorization: `Bearer ${this.key}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      this.setStatus('offline');
      throw new Error('Нет связи с хранилищем. Проверьте интернет — страница повторит сама, набранное не потеряно.');
    }
    if (this.status === 'offline') this.setStatus('ok');
    let json: unknown = null;
    if (accept.includes('raw')) json = r.ok ? await r.text() : await r.json().catch(() => null);
    else json = await r.json().catch(() => null);
    if (r.status === 401) this.setStatus('auth');
    else if (this.status === 'auth') this.setStatus('ok');
    return { status: r.status, json };
  }

  /** Ошибка по коду ответа — по-русски и по делу, без ключа. */
  private fail(r: Resp): never {
    const msg = (r.json && typeof r.json === 'object' && typeof r.json.message === 'string' ? r.json.message : '') as string;
    if (r.status === 401) throw new Error('Ключ не подошёл: хранилище его не приняло. Проверьте ключ или сделайте новый.');
    if (r.status === 404) throw new Error('Хранилище не найдено или ключ не даёт к нему доступа.');
    if (r.status === 403 || r.status === 429) {
      if (/rate limit|abuse|secondary/i.test(msg) || r.status === 429) throw new Error('GitHub просит подождать: исчерпан лимит запросов. Повторите через несколько минут.');
      throw new Error('Доступ запрещён: у ключа нет прав на это хранилище (нужно право записи в «Contents»).');
    }
    throw new Error(`Хранилище ответило ошибкой ${r.status}${msg ? `: ${msg.slice(0, 200)}` : ''}`);
  }

  /** Дерево репозитория → кэш файлов; возвращает изменения относительно прежнего кэша. */
  private async fetchTree(): Promise<{ changed: string[]; removed: string[] }> {
    const seq0 = this.seq;
    const r = await this.call('GET', `git/trees/${encodeURIComponent(this.branch)}?recursive=1`);
    if (r.status === 409) throw new Error('Хранилище пустое: заведите в нём на GitHub хотя бы один файл (например, README) и войдите снова.');
    if (r.status !== 200) this.fail(r);
    if (r.json?.truncated) throw new Error('Хранилище слишком большое для страницы: дерево файлов пришло не целиком.');
    const next = new Map<string, { sha: string; size: number }>();
    for (const e of r.json?.tree ?? []) if (e.type === 'blob') next.set(e.path, { sha: e.sha, size: e.size ?? 0 });
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [p, n] of next) {
      if ((this.touched.get(p) ?? 0) > seq0) continue; // эту запись сделали мы, пока дерево шло
      const old = this.meta.get(p);
      if (!old || old.sha !== n.sha) {
        this.meta.set(p, { sha: n.sha, size: n.size, mtime: ++this.clock });
        changed.push(p);
      }
    }
    for (const p of [...this.meta.keys()]) {
      if (next.has(p) || (this.touched.get(p) ?? 0) > seq0) continue;
      this.meta.delete(p);
      removed.push(p);
    }
    return { changed, removed };
  }

  /** Текст файла по пути репозитория; кэш по sha. null — файла нет. */
  private async fetchText(path: string): Promise<string | null> {
    const m = this.meta.get(path);
    if (m) {
      const hit = this.texts.get(m.sha);
      if (hit !== undefined) return hit;
    }
    const key = `${path}@${m?.sha ?? ''}`;
    const run = this.inflight.get(key);
    if (run) return run;
    const job = (async () => {
      const q = `?ref=${encodeURIComponent(this.branch)}`;
      let r = await this.call('GET', `contents/${enc(path)}${q}`);
      if (r.status === 404) {
        // файл кто-то убрал; дерево узнает об этом на следующем опросе
        this.meta.delete(path);
        return null;
      }
      if (r.status !== 200) this.fail(r);
      let text: string;
      if (r.json?.encoding === 'base64' && typeof r.json.content === 'string' && (r.json.content.length > 0 || !r.json.size)) text = fromBase64(r.json.content);
      else {
        // файл больше 1 МБ: содержимого в обычном ответе нет — берём сырым
        r = await this.call('GET', `contents/${enc(path)}${q}`, undefined, 'application/vnd.github.raw+json');
        if (r.status !== 200) this.fail(r);
        text = String(r.json);
      }
      const sha = String(r.json?.sha ?? m?.sha ?? '');
      return this.remember(path, sha, text);
    })();
    this.inflight.set(key, job);
    try {
      return await job;
    } finally {
      this.inflight.delete(key);
    }
  }
  /** Запомнить текст под sha и поставить sha файлу в дереве (если он новее, у файла новое «время»). */
  private remember(path: string, sha: string, text: string): string {
    if (sha) this.texts.set(sha, text);
    const m = this.meta.get(path);
    if (sha && (!m || m.sha !== sha)) this.meta.set(path, { sha, size: new TextEncoder().encode(text).length, mtime: ++this.clock });
    return text;
  }

  // ── Store ───────────────────────────────────────────────────────────────────────────────────

  /** Путь в репозитории ← путь страницы (от корня); null — у страницы такого пути нет (имя «Слои» в корне занято). */
  private pathOf(rel: string): string | null {
    if (this.layers) return reviewFull(rel, this.root);
    return this.root ? `${this.root}/${rel}` : rel;
  }
  private fullOf = (rel: string): string => {
    const p = this.pathOf(rel);
    if (p === null) throw new Error(`недопустимый путь: ${rel}`);
    return p;
  };
  /** Путь страницы ← путь в репозитории (того, что страница видит: isPage, keepDir). */
  private relOf = (full: string): string => (this.layers ? (reviewRel(full, this.root) ?? full) : this.root ? full.slice(this.root.length + 1) : full);
  private inRoot = (full: string) => !this.root || full.startsWith(this.root + '/');
  /** Файл, который видит страница: .md внутри корня (в вычитке — и слои); в личной базе — кроме служебного. */
  private isPage(full: string): boolean {
    if (!/\.md$/i.test(full)) return false;
    if (this.layers) return reviewRel(full, this.root) !== null;
    if (!this.inRoot(full)) return false;
    return this.mode === 'review' || !isService(this.relOf(full));
  }
  /** Слой ли это (путь страницы). */
  private isLayer = (rel: string) => !!this.layers && layerFull(rel) !== null;
  /** Личная база: папка, которую держит метка `.keep` (путь от корня), иначе null. */
  private keepDir(full: string): string | null {
    if (this.mode !== 'base' || !this.inRoot(full) || baseOf(full) !== KEEP) return null;
    const d = dirOf(this.relOf(full));
    return d && !isService(d) ? d : null;
  }
  private pageRels(): string[] {
    return [...this.meta.keys()].filter((p) => this.isPage(p)).map(this.relOf).sort();
  }
  private entryOf(rel: string): StoreEntry {
    const m = this.meta.get(this.fullOf(rel))!;
    return { path: rel, kind: 'md', version: m.sha, mtime: m.mtime, size: m.size };
  }
  /** Папки страницы: над видимыми файлами и (в личной базе) пустые, с меткой `.keep`. */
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
    await this.fetchTree();
    return [...[...this.dirsNow()].sort().map((path) => ({ path, kind: 'dir' as const })), ...this.pageRels().map((p) => this.entryOf(p))];
  }

  async read(paths: string[]): Promise<Record<string, StoreFile>> {
    const out: Record<string, StoreFile> = {};
    let next = 0;
    let err: unknown;
    const worker = async () => {
      while (next < paths.length && !err) {
        const rel = paths[next++];
        const full = this.pathOf(rel);
        if (full === null || !this.meta.has(full)) continue;
        try {
          const text = await this.fetchText(full);
          const m = this.meta.get(full);
          if (text !== null && m) out[rel] = { text, version: m.sha, mtime: m.mtime };
        } catch (e) {
          err = e;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAR, paths.length) }, worker));
    if (err) throw err;
    return out;
  }

  async write(path: string, text: string, base: string | null): Promise<{ version: string; mtime: number }> {
    const full = this.fullOf(path);
    if (!base && this.isLayer(path)) throw new Error(LAYERS_NEW);
    const r = await this.call('PUT', `contents/${enc(full)}`, {
      message: `${this.who}: правка — ${nameOf(path)}`,
      content: toBase64(text),
      branch: this.branch,
      ...(base ? { sha: base } : {}),
    });
    if (r.status === 409 || r.status === 422) throw new StoreConflict();
    if (r.status !== 200 && r.status !== 201) this.fail(r);
    const sha = String(r.json?.content?.sha ?? '');
    this.touched.set(full, ++this.seq);
    this.texts.set(sha, text);
    const mtime = ++this.clock;
    this.meta.set(full, { sha, size: new TextEncoder().encode(text).length, mtime });
    return { version: sha, mtime };
  }

  // ── личная база: перенос, удаление, папки ────────────────────────────────────────────────────

  private needBase() {
    if (this.mode !== 'base') throw new Error(REVIEW_ONLY);
  }

  /** Одна запись из нескольких изменений (Git Data API): вершина ветки → её коммит → его дерево
   *  целиком; plan по этому свежему дереву даёт изменения (или бросает: «уже есть», конфликт) —
   *  новое дерево от base_tree, коммит с родителем-вершиной, сдвиг ветки без force. Ветку успели
   *  сдвинуть (422/409) — всё заново со свежего дерева, до трёх раз; потом StoreConflict.
   *  Свои изменения сразу ложатся в кэш дерева, и опрос не примет их за чужие. */
  private async commitTree(plan: (files: Map<string, { sha: string; size: number }>) => { message: string; changes: Change[] }): Promise<void> {
    const ref = enc(`heads/${this.branch}`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const r1 = await this.call('GET', `git/ref/${ref}`);
      if (r1.status !== 200) this.fail(r1);
      const head = String(r1.json?.object?.sha ?? '');
      const r2 = await this.call('GET', `git/commits/${head}`);
      if (r2.status !== 200) this.fail(r2);
      const baseTree = String(r2.json?.tree?.sha ?? '');
      const r3 = await this.call('GET', `git/trees/${baseTree}?recursive=1`);
      if (r3.status !== 200) this.fail(r3);
      if (r3.json?.truncated) throw new Error('Хранилище слишком большое для страницы: дерево файлов пришло не целиком.');
      const files = new Map<string, { sha: string; size: number }>();
      for (const e of r3.json?.tree ?? []) if (e.type === 'blob') files.set(e.path, { sha: e.sha, size: e.size ?? 0 });
      const { message, changes } = plan(files);
      if (!changes.length) return;
      const r4 = await this.call('POST', 'git/trees', {
        base_tree: baseTree,
        // пустую метку — содержимым: такого blob в хранилище может ещё не быть
        tree: changes.map((c) => (c.sha === EMPTY_BLOB ? { path: c.path, mode: '100644', type: 'blob', content: '' } : { path: c.path, mode: '100644', type: 'blob', sha: c.sha })),
      });
      if (r4.status !== 201 && r4.status !== 200) this.fail(r4);
      const r5 = await this.call('POST', 'git/commits', { message, tree: String(r4.json?.sha ?? ''), parents: [head] });
      if (r5.status !== 201 && r5.status !== 200) this.fail(r5);
      const r6 = await this.call('PATCH', `git/refs/${ref}`, { sha: String(r5.json?.sha ?? ''), force: false });
      if (r6.status === 409 || r6.status === 422) continue; // ветку сдвинули между чтением и записью — заново
      if (r6.status !== 200) this.fail(r6);
      // время переехавших — прежнее (содержимое то же), считать до того, как старые пути уйдут из кэша
      const was = new Map(changes.map((c) => [c.path, c.from ? this.meta.get(c.from) : undefined]));
      for (const c of changes) {
        this.touched.set(c.path, ++this.seq);
        if (c.sha === null) this.meta.delete(c.path);
      }
      for (const c of changes) {
        if (c.sha === null) continue;
        const old = was.get(c.path);
        this.meta.set(c.path, { sha: c.sha, size: c.size ?? 0, mtime: old && old.sha === c.sha ? old.mtime : ++this.clock });
        if (c.sha === EMPTY_BLOB) this.texts.set(EMPTY_BLOB, '');
      }
      return;
    }
    throw new StoreConflict('Хранилище в это время меняли в другом месте — повторите через минуту');
  }

  /** Папка, откуда ушли (не корень), осталась бы без файлов — метка `.keep`: в git пустых папок нет,
   *  а у papka.py папка остаётся на месте. */
  private keepParent(from: string, files: Map<string, unknown>, changes: Change[]) {
    const parent = dirOf(from);
    if (!parent || parent === this.root || !this.inRoot(parent)) return;
    const gone = new Set(changes.filter((c) => c.sha === null).map((c) => c.path));
    const pre = parent + '/';
    if ([...files.keys()].some((p) => p.startsWith(pre) && !gone.has(p))) return;
    if (changes.some((c) => c.sha !== null && c.path.startsWith(pre))) return;
    changes.push({ path: pre + KEEP, sha: EMPTY_BLOB, size: 0 });
  }

  async move(from: string, to: string): Promise<void> {
    this.needBase();
    from = cleanPath(from);
    to = cleanPath(to);
    if (to === from || to.startsWith(from + '/')) throw new Error('Папку нельзя положить в саму себя');
    const F = this.fullOf(from);
    const T = this.fullOf(to);
    await this.commitTree((files) => {
      const src = [...files].filter(([p]) => p === F || p.startsWith(F + '/'));
      if (!src.length) throw new StoreConflict(`«${baseOf(from)}» уже нет — его убрали или переложили в другом месте. Обновите страницу (F5).`);
      if ([...files.keys()].some((p) => p === T || p.startsWith(T + '/'))) throw new Error(`уже есть: ${to}`);
      const changes: Change[] = [];
      for (const [p, m] of src) changes.push({ path: p, sha: null }, { path: T + p.slice(F.length), sha: m.sha, size: m.size, from: p });
      this.keepParent(F, files, changes);
      const same = dirOf(from) === dirOf(to);
      return { message: `${this.who}: ${same ? 'переименование' : 'перенос'} — ${baseOf(from)} → ${same ? baseOf(to) : to}`, changes };
    });
  }

  async remove(path: string): Promise<void> {
    this.needBase();
    path = cleanPath(path);
    const P = this.fullOf(path);
    const trash = this.fullOf(TRASH);
    await this.commitTree((files) => {
      const src = [...files].filter(([p]) => p === P || p.startsWith(P + '/'));
      const changes: Change[] = src.map(([p]) => ({ path: p, sha: null }));
      if (!src.length) return { message: '', changes };
      // есть что спасать — в корзину; пустая папка (одна метка) — просто убрать
      const real = src.some(([p]) => baseOf(p) !== KEEP);
      if (real) {
        const name = freeName(baseOf(path), (c) => [...files.keys()].some((p) => p === `${trash}/${c}` || p.startsWith(`${trash}/${c}/`)));
        for (const [p, m] of src) changes.push({ path: `${trash}/${name}${p.slice(P.length)}`, sha: m.sha, size: m.size });
      }
      this.keepParent(P, files, changes);
      return { message: `${this.who}: ${real ? 'в корзину' : 'убрана пустая папка'} — ${baseOf(path)}`, changes };
    });
  }

  async mkdir(path: string): Promise<void> {
    this.needBase();
    path = cleanPath(path);
    const P = this.fullOf(path);
    if (this.meta.has(P)) throw new Error(`уже есть файл: ${path}`);
    if ([...this.meta.keys()].some((p) => p.startsWith(P + '/'))) return; // папка уже есть
    const keep = `${P}/${KEEP}`;
    const r = await this.call('PUT', `contents/${enc(keep)}`, { message: `${this.who}: папка — ${baseOf(path)}`, content: '', branch: this.branch });
    if (r.status === 409 || r.status === 422) return; // метку уже завели в другом месте — папка есть
    if (r.status !== 200 && r.status !== 201) this.fail(r);
    const sha = String(r.json?.content?.sha ?? EMPTY_BLOB);
    this.touched.set(keep, ++this.seq);
    this.texts.set(sha, '');
    this.meta.set(keep, { sha, size: 0, mtime: ++this.clock });
  }

  // ── вычитка: снимки круга ─────────────────────────────────────────────────────────────────────

  private snap = (rel: string, file: string) => `${SNAP}${stem(rel)}/${file}`;

  async getReview(path: string): Promise<StoreReview | null> {
    if (this.mode !== 'review' || this.isLayer(path)) return null; // в личной базе и у слоёв снимков круга нет
    const names = ['до.md', 'после.md', 'замок'].map((f) => this.snap(path, f));
    if (!names.some((p) => this.meta.has(p))) return null;
    const [before, after, lock] = await Promise.all(names.map((p) => (this.meta.has(p) ? this.fetchText(p) : Promise.resolve(null))));
    const t = lock === null ? NaN : Number(lock.trim());
    return { lock: Number.isFinite(t) && Date.now() - t < LOCK_TTL, before, after };
  }

  async putReviewBefore(path: string, was: string, before: string): Promise<void> {
    if (this.mode !== 'review') throw new StoreConflict('В личной базе снимков вычитки нет');
    if (this.isLayer(path)) throw new StoreConflict('У слоёв снимков вычитки нет');
    const p = this.snap(path, 'до.md');
    const m = this.meta.get(p);
    if (!m) throw new StoreConflict('Снимок «до» уже другой — обновите заметку');
    if ((await this.fetchText(p)) !== was) throw new StoreConflict('Снимок «до» уже другой — обновите заметку');
    const cur = this.meta.get(p)!;
    const r = await this.call('PUT', `contents/${enc(p)}`, { message: `${this.who}: принята правка — ${nameOf(path)}`, content: toBase64(before), branch: this.branch, sha: cur.sha });
    if (r.status === 409 || r.status === 422) throw new StoreConflict('Снимок «до» уже другой — обновите заметку');
    if (r.status !== 200 && r.status !== 201) this.fail(r);
    const sha = String(r.json?.content?.sha ?? '');
    this.touched.set(p, ++this.seq);
    this.texts.set(sha, before);
    this.meta.set(p, { sha, size: new TextEncoder().encode(before).length, mtime: ++this.clock });
  }

  async dropReviewBefore(path: string): Promise<void> {
    if (this.mode !== 'review' || this.isLayer(path)) return;
    const p = this.snap(path, 'до.md');
    const m = this.meta.get(p);
    if (!m) return;
    const r = await this.call('DELETE', `contents/${enc(p)}`, { message: `${this.who}: принято всё — ${nameOf(path)}`, branch: this.branch, sha: m.sha });
    if (r.status === 404) {
      this.meta.delete(p);
      return;
    }
    if (r.status === 409 || r.status === 422) throw new StoreConflict('Снимок «до» уже другой — обновите заметку');
    if (r.status !== 200) this.fail(r);
    this.touched.set(p, ++this.seq);
    this.meta.delete(p);
  }

  // ── опрос изменений ───────────────────────────────────────────────────────────────────────────

  /** Один опрос дерева: что изменилось в видимой части — сообщить подписчикам. Ошибки сети не бросает
   *  (состояние «нет связи», повтор при следующем опросе). */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.lastPoll = Date.now();
    const dirs0 = this.dirsNow();
    this.polling = (async () => {
      let d: { changed: string[]; removed: string[] };
      try {
        d = await this.fetchTree();
      } catch {
        return; // состояние уже выставлено в call()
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
    // вернулись на вкладку — спросить сразу (но не чаще раза в 2 с: visibilitychange и focus приходят парой)
    const back = () => visible() && Date.now() - this.lastPoll > 2000 && void this.poll();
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
  /** Остановить опрос (смена хранилища). */
  dispose() {
    this.subs.clear();
    this.watchers.clear();
    this.unwatch();
  }
}
