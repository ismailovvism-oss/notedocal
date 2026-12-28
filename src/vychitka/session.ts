// Что запоминает страница в этом браузере: хранилища, в которые входили (хранилище, ключ, имя),
// и какое из них открыто (localStorage). Ключ не покидает браузера: он идёт только заголовком
// запросов к API хранилища.

import type { GithubSettings } from './githubStore.ts';
import type { StoreMode } from './store.ts';

/** Открытое сейчас (прежнее имя ключа: вход, сохранённый до списка, подхватывается). */
const KEY = 'vychitka.вход';
/** Все, куда входили в этом браузере, свежие впереди. */
const LIST = 'vychitka.входы';
const MAX = 5;

/** Вход в хранилище и (после первого входа) его режим — для подписи «Вычитка» / «Мои заметки». */
export interface SavedLogin extends GithubSettings {
  mode?: StoreMode;
}

/** Страница открыта с этого же компьютера: только тогда можно подменить адрес API (стенд). */
export const isLocalPage = () => typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');

/** Адрес API стенда из `?api=…` — только на localhost / 127.0.0.1 и только на localhost / 127.0.0.1. */
export function apiFromUrl(): string | undefined {
  if (!isLocalPage()) return undefined;
  const v = new URLSearchParams(location.search).get('api');
  if (!v) return undefined;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === 'localhost' || u.hostname === '127.0.0.1') ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

function valid(x: unknown): SavedLogin | null {
  const s = x as Partial<SavedLogin> | null;
  if (!s || typeof s.repo !== 'string' || typeof s.key !== 'string' || !s.repo || !s.key) return null;
  return {
    repo: s.repo,
    key: s.key,
    name: typeof s.name === 'string' ? s.name : '',
    branch: typeof s.branch === 'string' ? s.branch : undefined,
    api: typeof s.api === 'string' ? s.api : undefined,
    mode: s.mode === 'review' || s.mode === 'base' ? s.mode : undefined,
  };
}
const read = (k: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(k) || 'null');
  } catch {
    return null;
  }
};
const write = (k: string, v: unknown) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* браузер не даёт хранить — войти придётся заново, это не беда */
  }
};

/** Одно и то же хранилище: тот же «владелец/название[/папка]» на том же адресе API. */
export const sameStore = (a: GithubSettings, b: GithubSettings) => a.repo.trim().toLowerCase() === b.repo.trim().toLowerCase() && (a.api ?? '') === (b.api ?? '');

/** Как назвать хранилище в списке: «Вычитка · avtor/vychitka», «Мои заметки · amina/zametki». */
export const labelOf = (s: SavedLogin) => `${s.mode === 'review' ? 'Вычитка' : s.mode === 'base' ? 'Мои заметки' : 'Хранилище'} · ${s.repo}`;

/** Открытое сейчас; null — нет (первый вход или вышли к экрану входа). */
export function loadSession(): SavedLogin | null {
  return valid(read(KEY));
}

/** Все, куда входили в этом браузере (открытое — тоже), свежие впереди. */
export function loadSessions(): SavedLogin[] {
  const raw = read(LIST);
  const list = (Array.isArray(raw) ? raw : []).map(valid).filter((x): x is SavedLogin => !!x);
  const cur = loadSession();
  if (cur && !list.some((x) => sameStore(x, cur))) list.unshift(cur);
  return list.slice(0, MAX);
}

/** Войти: это хранилище — открытое и первое в списке. */
export function saveSession(s: SavedLogin) {
  const clean = valid(s);
  if (!clean) return;
  write(KEY, clean);
  write(LIST, [clean, ...loadSessions().filter((x) => !sameStore(x, clean))].slice(0, MAX));
}

/** Забыть хранилище в этом браузере (вместе с ключом). */
export function forgetSession(s: GithubSettings) {
  write(LIST, loadSessions().filter((x) => !sameStore(x, s)));
  const cur = loadSession();
  if (cur && sameStore(cur, s)) write(KEY, null);
}

/** Выйти к экрану входа: открытого нет, список остаётся. */
export function clearSession() {
  write(KEY, null);
}

// ── вход через Google ──────────────────────────────────────────────────────────────────────────
// Сам вход держит Firebase Auth (своё хранилище SDK); здесь — только какое место открыто, чтобы после
// перезагрузки вернуться в него. На стенде — ещё адрес стенда и тестовый refresh token (не настоящий).

const GOOGLE = 'vychitka.google';

export interface GoogleSession {
  place: 'vychitka' | 'zametki';
  /** Только стенд (localhost): адрес и тестовый refresh token. */
  api?: string;
  rt?: string;
}

/** Открыто место под учётной записью Google; null — нет. */
export function loadGoogle(): GoogleSession | null {
  const g = read(GOOGLE) as Partial<GoogleSession> | null;
  if (!g || (g.place !== 'vychitka' && g.place !== 'zametki')) return null;
  const local = isLocalPage() && typeof g.api === 'string' && typeof g.rt === 'string';
  return { place: g.place, ...(local ? { api: g.api, rt: g.rt } : {}) };
}

export function saveGoogle(g: GoogleSession) {
  write(GOOGLE, g);
}

export function clearGoogle() {
  write(GOOGLE, null);
}
