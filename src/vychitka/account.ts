// Вошедший через Google читатель — то, что нужно странице: uid, почта, ID token для Firestore REST,
// refresh token для кода помощника, выход. Две реализации: настоящий вход (./googleAuth.ts, Firebase
// Auth — подгружается только когда нужен) и тестовый на стенде (здесь, только на localhost).

import { firebaseConfig } from '../lib/firebaseConfig';
import { refreshIdToken, tokenSource } from './firestoreRest.ts';

export interface Account {
  uid: string;
  email: string;
  project: string;
  apiKey: string;
  /** Адрес Firestore и службы входа — только на стенде; иначе настоящие. */
  api?: string;
  token(force: boolean): Promise<string>;
  /** Refresh token вошедшего — для кода помощника. */
  refreshToken(): string;
  signOut(): Promise<void>;
}

/** Почта из ID token (JWT); не разобрать — пусто. */
export function emailOf(idToken: string): string {
  try {
    const p = idToken.split('.')[1] ?? '';
    const j = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (p.length % 4)) % 4)));
    return typeof j.email === 'string' ? j.email : '';
  } catch {
    return '';
  }
}

/** Тестовый вход на стенде (scripts/vychitka-stand.mjs): refresh token стенда → ID token. Без Google. */
export async function standAccount(api: string, rt: string): Promise<Account> {
  const first = await refreshIdToken({ api, apiKey: firebaseConfig.apiKey, refreshToken: rt });
  const token = tokenSource({ api, apiKey: firebaseConfig.apiKey, refreshToken: rt });
  return {
    uid: first.uid,
    email: emailOf(first.idToken),
    project: firebaseConfig.projectId,
    apiKey: firebaseConfig.apiKey,
    api,
    token,
    refreshToken: () => rt,
    signOut: async () => {},
  };
}
