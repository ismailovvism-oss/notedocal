// Что запоминает страница вычитки в этом браузере: хранилище, ключ, имя (localStorage).
// Ключ не покидает браузера: он идёт только заголовком запросов к API хранилища.

import type { GithubSettings } from './githubStore.ts';

const KEY = 'vychitka.вход';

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

export function loadSession(): GithubSettings | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null') as Partial<GithubSettings> | null;
    if (!s || typeof s.repo !== 'string' || typeof s.key !== 'string' || !s.repo || !s.key) return null;
    return { repo: s.repo, key: s.key, name: typeof s.name === 'string' ? s.name : '', branch: s.branch, api: s.api };
  } catch {
    return null;
  }
}

export function saveSession(s: GithubSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* браузер не даёт хранить — войти придётся заново, это не беда */
  }
}

export function clearSession() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* нечего стирать */
  }
}
