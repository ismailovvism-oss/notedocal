// Клиент Firestore REST — общий для страницы вычитки (FirestoreStore) и помощника `вычитка.mjs`.
// Без SDK Firestore: страница и помощник ходят одними и теми же запросами, стенд
// (scripts/vychitka-stand.mjs) отвечает на них же. Договорённость — docs/ВЫЧИТКА-FIREBASE.md.
//
// Документ = файл: id — encodeURIComponent(path) (в адресе кодируется ещё раз), поля path, text,
// mtime (мс), by; версия файла — updateTime документа. Запись поверх — с предусловием updateTime,
// новый файл — exists=false; не совпало — StoreConflict, а не затирание.
//
// Беречь чтения (проект общий с notedocal): список коллекции — одно чтение на документ, даже с маской,
// поэтому опрос изменений — runQuery `mtime >= …` (пустой ответ — одно чтение), а полный список — редко.
//
// Работает и в браузере, и под Node 18+ (fetch, btoa, TextEncoder — глобальные). Только стираемый
// TypeScript: помощник запускает этот файл под Node напрямую.

import { StoreConflict } from './store.ts';
import type { LinkStatus } from './githubStore.ts';

export const FIRESTORE_API = 'https://firestore.googleapis.com';
export const SECURETOKEN_API = 'https://securetoken.googleapis.com';
/** Больше — отказ: предел документа Firestore 1 МиБ, с запасом на поля и id. */
export const MAX_TEXT = 900_000;
/** Сколько документов за раз в batchGet и на странице списка. */
const CHUNK = 100;
const PAGE = 300;
/** Предел одного commit у Firestore. */
export const MAX_WRITES = 500;

/** Файл из Firestore. text есть, если его спрашивали (в списке с маской его нет). */
export interface FsFile {
  path: string;
  /** Версия — updateTime документа. */
  version: string;
  /** Поле mtime: мс последней записи (часы того, кто писал). */
  mtime: number;
  text?: string;
  by?: string;
}

/** Предусловие записи: версия, от которой правили, или «файла ещё нет» / «файл есть». */
export type Precondition = { updateTime: string } | { exists: boolean } | null;

/** Одна запись в commit. */
export type FsWrite =
  | { op: 'put'; path: string; text: string; mtime: number; by: string; pre: Precondition }
  | { op: 'delete'; path: string; pre: Precondition };

/** id документа по пути файла. */
export function docId(path: string): string {
  const id = encodeURIComponent(path);
  if (/^__.*__$/.test(id)) throw new Error(`недопустимое имя файла: ${path}`);
  return id;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Ошибка Firestore с кодом (FAILED_PRECONDITION, PERMISSION_DENIED, …). */
export class FsError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'FsError';
    this.status = status;
    this.code = code;
  }
}

/** Ответ «предусловие не выполнено» в любом его виде. */
const isConflict = (status: number, code: string) =>
  code === 'FAILED_PRECONDITION' || code === 'ALREADY_EXISTS' || code === 'ABORTED' || (status === 404 && code === 'NOT_FOUND') || status === 409;

interface Resp {
  status: number;
  json: any;
}

export interface FsOptions {
  /** Адрес API; по умолчанию https://firestore.googleapis.com (стенд — http://127.0.0.1:8787). */
  api?: string;
  project: string;
  /** ID token вошедшего; force — взять новый (после 401). */
  token: (force: boolean) => Promise<string>;
}

// ── значения полей ─────────────────────────────────────────────────────────────────────────────

function fieldsOf(f: { path: string; text: string; mtime: number; by: string }) {
  return {
    path: { stringValue: f.path },
    text: { stringValue: f.text },
    mtime: { integerValue: String(Math.round(f.mtime)) },
    by: { stringValue: f.by },
  };
}

/** Документ REST → файл; path — из поля (истина), без поля — из id. */
function fileOf(doc: any): FsFile | null {
  if (!doc || typeof doc.name !== 'string') return null;
  const f = doc.fields ?? {};
  let path = typeof f.path?.stringValue === 'string' ? f.path.stringValue : '';
  if (!path) {
    try {
      path = decodeURIComponent(doc.name.slice(doc.name.lastIndexOf('/') + 1));
    } catch {
      return null;
    }
  }
  const m = f.mtime?.integerValue ?? f.mtime?.doubleValue;
  const out: FsFile = { path, version: String(doc.updateTime ?? ''), mtime: Number(m ?? 0) || 0 };
  if (typeof f.text?.stringValue === 'string') out.text = f.text.stringValue;
  if (typeof f.by?.stringValue === 'string') out.by = f.by.stringValue;
  return out;
}

function preOf(pre: Precondition): Record<string, unknown> | undefined {
  if (!pre) return undefined;
  return 'updateTime' in pre ? { updateTime: pre.updateTime } : { exists: pre.exists };
}
function preQuery(pre: Precondition): string {
  if (!pre) return '';
  return 'updateTime' in pre ? `currentDocument.updateTime=${encodeURIComponent(pre.updateTime)}` : `currentDocument.exists=${pre.exists}`;
}

// ── клиент ─────────────────────────────────────────────────────────────────────────────────────

export class FirestoreRest {
  readonly project: string;
  status: LinkStatus = 'ok';
  /** Сколько записей сейчас в пути: перед уходом со страницы их дожидаются. */
  writing = 0;
  private readonly api: string;
  private readonly token: (force: boolean) => Promise<string>;
  private watchers = new Set<(s: LinkStatus) => void>();

  constructor(o: FsOptions) {
    this.api = (o.api || FIRESTORE_API).replace(/\/+$/, '');
    this.project = o.project;
    this.token = o.token;
  }

  /** Корень имён документов. */
  get root(): string {
    return `projects/${this.project}/databases/(default)/documents`;
  }
  /** Полное имя документа (как в теле запросов — id не кодируется). */
  name(coll: string, path: string): string {
    return `${this.root}/${coll}/${docId(path)}`;
  }
  /** Адрес документа (id кодируется ещё раз — так он доходит до Firestore как есть). */
  private docUrl(coll: string, path: string): string {
    return `${this.api}/v1/${this.root}/${coll}/${encodeURIComponent(docId(path))}`;
  }

  private setStatus(s: LinkStatus) {
    if (s === this.status) return;
    this.status = s;
    for (const w of this.watchers) w(s);
  }
  /** Подписка на состояние связи; сразу сообщает текущее. */
  onStatus(cb: (s: LinkStatus) => void): () => void {
    this.watchers.add(cb);
    cb(this.status);
    return () => void this.watchers.delete(cb);
  }

  private async request(method: string, url: string, body?: unknown): Promise<Resp> {
    const write = method !== 'GET' && !url.endsWith(':batchGet') && !url.endsWith(':runQuery');
    if (write) this.writing++;
    try {
      for (let attempt = 0; ; attempt++) {
        let tok: string;
        try {
          tok = await this.token(attempt > 0);
        } catch (e) {
          // вход отозван или нет сети: страница и помощник покажут причину
          const msg = e instanceof Error ? e.message : String(e);
          this.setStatus(/связи/i.test(msg) ? 'offline' : 'auth');
          throw e;
        }
        let r: Response;
        try {
          r = await fetch(url, {
            method,
            cache: 'no-store',
            headers: { Authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
        } catch {
          this.setStatus('offline');
          throw new Error('Нет связи с хранилищем. Проверьте интернет — страница повторит сама, набранное не потеряно.');
        }
        const json = await r.json().catch(() => null);
        if (r.status === 401 && attempt === 0) continue; // ID token устарел — взять новый и повторить
        if (r.status === 401 || r.status === 403) this.setStatus('auth');
        else this.setStatus('ok');
        return { status: r.status, json };
      }
    } finally {
      if (write) this.writing--;
    }
  }

  /** Ответ не 2xx → ошибка: конфликт версий — StoreConflict (если conflict задан), остальное — по-русски. */
  private fail(r: Resp, conflict?: string): never {
    const e = r.json?.error ?? {};
    const code = String(e.status ?? '');
    const msg = String(e.message ?? '');
    if (conflict !== undefined && isConflict(r.status, code)) throw new StoreConflict(conflict || undefined);
    if (r.status === 401 || r.status === 403) throw new FsError(r.status, code, 'Вход не подошёл: хранилище не пустило эту учётную запись. Выйдите и войдите снова.');
    if (r.status === 429 || code === 'RESOURCE_EXHAUSTED') throw new FsError(r.status, code, 'Хранилище просит подождать: превышен суточный лимит запросов. Повторите позже.');
    throw new FsError(r.status, code, `Хранилище ответило ошибкой ${r.status}${msg ? `: ${msg.slice(0, 200)}` : ''}`);
  }

  /** Вся коллекция (постранично); mask — какие поля (по умолчанию все). Одно чтение на документ. */
  async list(coll: string, mask?: string[]): Promise<FsFile[]> {
    const out: FsFile[] = [];
    let token = '';
    for (;;) {
      const q = [`pageSize=${PAGE}`, ...(mask ?? []).map((f) => `mask.fieldPaths=${encodeURIComponent(f)}`), ...(token ? [`pageToken=${encodeURIComponent(token)}`] : [])];
      const r = await this.request('GET', `${this.api}/v1/${this.root}/${coll}?${q.join('&')}`);
      if (r.status !== 200) this.fail(r);
      for (const d of r.json?.documents ?? []) {
        const f = fileOf(d);
        if (f) out.push(f);
      }
      token = String(r.json?.nextPageToken ?? '');
      if (!token) return out;
    }
  }

  /** Изменённое с момента: документы коллекции с полем mtime ≥ since (запрос runQuery; пустой ответ —
   *  одно чтение). Удалений не видит — их ловит полный список. */
  async changedSince(coll: string, since: number, mask: string[] = ['path', 'mtime']): Promise<FsFile[]> {
    const cut = coll.lastIndexOf('/');
    const parent = cut > 0 ? `/${coll.slice(0, cut)}` : '';
    const body = {
      structuredQuery: {
        from: [{ collectionId: coll.slice(cut + 1) }],
        where: { fieldFilter: { field: { fieldPath: 'mtime' }, op: 'GREATER_THAN_OR_EQUAL', value: { integerValue: String(Math.max(0, Math.floor(since))) } } },
        ...(mask.length ? { select: { fields: mask.map((fieldPath) => ({ fieldPath })) } } : {}),
      },
    };
    const r = await this.request('POST', `${this.api}/v1/${this.root}${parent}:runQuery`, body);
    if (r.status !== 200) this.fail(r);
    const out: FsFile[] = [];
    for (const x of Array.isArray(r.json) ? r.json : []) {
      const f = x?.document ? fileOf(x.document) : null;
      if (f) out.push(f);
    }
    return out;
  }

  /** Один файл; нет — null. */
  async get(coll: string, path: string): Promise<FsFile | null> {
    const r = await this.request('GET', this.docUrl(coll, path));
    if (r.status === 404) return null;
    if (r.status !== 200) this.fail(r);
    return fileOf(r.json);
  }

  /** Несколько файлов сразу; нет файла — нет ключа в ответе. */
  async batchGet(coll: string, paths: string[], mask?: string[]): Promise<Map<string, FsFile>> {
    const out = new Map<string, FsFile>();
    const byName = new Map(paths.map((p) => [this.name(coll, p), p]));
    const names = [...byName.keys()];
    for (let i = 0; i < names.length; i += CHUNK) {
      const r = await this.request('POST', `${this.api}/v1/${this.root}:batchGet`, { documents: names.slice(i, i + CHUNK), ...(mask ? { mask: { fieldPaths: mask } } : {}) });
      if (r.status !== 200) this.fail(r);
      for (const x of Array.isArray(r.json) ? r.json : []) {
        if (!x?.found) continue;
        const f = fileOf(x.found);
        // путь — тот, о котором спрашивали (поле path с ним совпадает)
        const asked = byName.get(x.found.name);
        if (f && asked !== undefined) out.set(asked, { ...f, path: asked });
      }
    }
    return out;
  }

  /** Записать файл целиком. Предусловие не выполнено — StoreConflict. Ответ — новая версия. */
  async put(coll: string, path: string, text: string, meta: { mtime: number; by: string }, pre: Precondition): Promise<FsFile> {
    if (bytes(text) > MAX_TEXT) throw new Error(`Файл «${path}» слишком большой для хранилища (больше 900 КБ).`);
    const q = preQuery(pre);
    const r = await this.request('PATCH', `${this.docUrl(coll, path)}${q ? `?${q}` : ''}`, { fields: fieldsOf({ path, text, ...meta }) });
    if (r.status !== 200) this.fail(r, '');
    const f = fileOf(r.json);
    return { path, version: f?.version ?? '', mtime: meta.mtime, text, by: meta.by };
  }

  /** Удалить файл (с предусловием). Нет файла и предусловия нет — молча. */
  async delete(coll: string, path: string, pre: Precondition): Promise<void> {
    const q = preQuery(pre);
    const r = await this.request('DELETE', `${this.docUrl(coll, path)}${q ? `?${q}` : ''}`);
    if (r.status !== 200) this.fail(r, '');
  }

  /** Несколько записей атомарно (documents:commit): все или ни одной. Ответ — новые версии по порядку
   *  ('' у удалений). Хоть одно предусловие не выполнено — StoreConflict, ничего не записано. */
  async commit(coll: string, writes: FsWrite[]): Promise<string[]> {
    if (!writes.length) return [];
    if (writes.length > MAX_WRITES) throw new Error(`Слишком много файлов для одной записи (${writes.length} > ${MAX_WRITES}).`);
    const body = {
      writes: writes.map((w) => {
        const pre = preOf(w.pre);
        if (w.op === 'delete') return { delete: this.name(coll, w.path), ...(pre ? { currentDocument: pre } : {}) };
        if (bytes(w.text) > MAX_TEXT) throw new Error(`Файл «${w.path}» слишком большой для хранилища (больше 900 КБ).`);
        return { update: { name: this.name(coll, w.path), fields: fieldsOf(w) }, ...(pre ? { currentDocument: pre } : {}) };
      }),
    };
    const r = await this.request('POST', `${this.api}/v1/${this.root}:commit`, body);
    if (r.status !== 200) this.fail(r, '');
    const res = Array.isArray(r.json?.writeResults) ? r.json.writeResults : [];
    return writes.map((w, i) => (w.op === 'delete' ? '' : String(res[i]?.updateTime ?? r.json?.commitTime ?? '')));
  }
}

// ── вход: refresh token → ID token ────────────────────────────────────────────────────────────

export interface IdToken {
  idToken: string;
  refreshToken: string;
  uid: string;
  /** Когда истечёт, мс. */
  expiresAt: number;
}

/** Обменять refresh token на ID token (securetoken.googleapis.com, как делает SDK Firebase Auth). */
export async function refreshIdToken(o: { api?: string; apiKey: string; refreshToken: string }): Promise<IdToken> {
  const api = (o.api || SECURETOKEN_API).replace(/\/+$/, '');
  let r: Response;
  try {
    r = await fetch(`${api}/v1/token?key=${encodeURIComponent(o.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(o.refreshToken)}`,
    });
  } catch {
    throw new Error('Нет связи со службой входа. Проверьте интернет и повторите.');
  }
  const j: any = await r.json().catch(() => null);
  if (r.status !== 200 || typeof j?.id_token !== 'string') {
    const why = String(j?.error?.message ?? r.status);
    if (/TOKEN_EXPIRED|INVALID_REFRESH_TOKEN|USER_DISABLED|USER_NOT_FOUND|INVALID_GRANT/i.test(why)) {
      throw new Error('Вход больше не действует (код отозван или учётная запись отключена). Возьмите новый код на странице вычитки: «Подключить помощника».');
    }
    throw new Error(`Служба входа ответила ошибкой: ${why}`);
  }
  return {
    idToken: j.id_token,
    refreshToken: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : o.refreshToken,
    uid: String(j.user_id ?? ''),
    expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000,
  };
}

/** Источник ID token поверх refresh token: держит его до истечения (с запасом 5 минут). */
export function tokenSource(o: { api?: string; apiKey: string; refreshToken: string; onRefresh?: (t: IdToken) => void }): (force: boolean) => Promise<string> {
  let cur: IdToken | null = null;
  let rt = o.refreshToken;
  return async (force) => {
    if (!force && cur && cur.expiresAt - Date.now() > 5 * 60 * 1000) return cur.idToken;
    cur = await refreshIdToken({ api: o.api, apiKey: o.apiKey, refreshToken: rt });
    rt = cur.refreshToken;
    o.onRefresh?.(cur);
    return cur.idToken;
  };
}

// ── код помощника ──────────────────────────────────────────────────────────────────────────────

/** Что страница передаёт помощнику: проект, веб-ключ (публичный), uid и refresh token вошедшего. */
export interface HelperCode {
  v: 1;
  project: string;
  apiKey: string;
  uid: string;
  rt: string;
}

const b64url = (s: string) => {
  const b = new TextEncoder().encode(s);
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/** Код для `node вычитка.mjs войти <код>`: base64url(JSON). */
export function makeCode(c: Omit<HelperCode, 'v'>): string {
  return b64url(JSON.stringify({ v: 1, project: c.project, apiKey: c.apiKey, uid: c.uid, rt: c.rt }));
}

/** Разобрать код; не тот — понятная ошибка (без самого кода в сообщении). */
export function readCode(code: string): HelperCode {
  let j: any;
  try {
    j = JSON.parse(unb64url(String(code ?? '').trim()));
  } catch {
    throw new Error('Код не читается: скопируйте его со страницы вычитки заново, целиком («Подключить помощника»).');
  }
  if (j?.v !== 1 || ![j.project, j.apiKey, j.uid, j.rt].every((x) => typeof x === 'string' && x)) {
    throw new Error('Код не подходит: скопируйте его со страницы вычитки заново, целиком («Подключить помощника»).');
  }
  return { v: 1, project: j.project, apiKey: j.apiKey, uid: j.uid, rt: j.rt };
}
