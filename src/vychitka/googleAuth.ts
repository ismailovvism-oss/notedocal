// Вход через Google для страницы вычитки: только firebase/app и firebase/auth (SDK Firestore сюда не
// тянется — данные идут через ./firestoreRest.ts). Подгружается динамически, когда нужен вход: страница
// по ключу GitHub и пример его не грузят.
//
// Своё приложение Firebase с именем «vychitka»: вход на этой странице не путается с входом самого
// notedocal, выложенного по тому же адресу (у SDK вход хранится под именем приложения).
// Сначала окно (signInWithPopup); браузер его не дал — переход на страницу Google (signInWithRedirect).

import { getApps, initializeApp } from 'firebase/app';
import { GoogleAuthProvider, getAuth, getRedirectResult, signInWithPopup, signInWithRedirect, signOut, type Auth, type User } from 'firebase/auth';
import { firebaseConfig } from '../lib/firebaseConfig';
import type { Account } from './account.ts';

const NAME = 'vychitka';

function auth(): Auth {
  const app = getApps().find((a) => a.name === NAME) ?? initializeApp(firebaseConfig, NAME);
  return getAuth(app);
}

function accountOf(a: Auth, u: User): Account {
  return {
    uid: u.uid,
    email: u.email ?? '',
    project: firebaseConfig.projectId,
    apiKey: firebaseConfig.apiKey,
    token: (force) => u.getIdToken(force),
    refreshToken: () => u.refreshToken,
    signOut: () => signOut(a),
  };
}

/** Ошибка входа — по-русски. */
function readable(e: unknown): Error {
  const code = String((e as { code?: unknown })?.code ?? '');
  if (code === 'auth/unauthorized-domain') return new Error('С этого адреса вход через Google не разрешён. Скажите об этом автору.');
  if (code === 'auth/network-request-failed') return new Error('Нет связи. Проверьте интернет и попробуйте ещё раз.');
  if (code === 'auth/user-disabled') return new Error('Эта учётная запись отключена.');
  if (code === 'auth/too-many-requests') return new Error('Слишком много попыток входа. Подождите немного и попробуйте снова.');
  return new Error(`Не удалось войти через Google${code ? ` (${code})` : ''}. Попробуйте ещё раз.`);
}

/** Заранее (экран входа открыт): чтобы окно Google открылось сразу по нажатию — браузеры дают открыть
 *  окно только в первые секунды после нажатия. */
export function googleWarmUp(): void {
  void auth().authStateReady();
}

/** Уже вошли (в прошлый раз или вернулись со страницы Google)? */
export async function googleRestore(): Promise<Account | null> {
  const a = auth();
  try {
    const r = await getRedirectResult(a);
    if (r?.user) return accountOf(a, r.user);
  } catch (e) {
    throw readable(e);
  }
  await a.authStateReady();
  return a.currentUser ? accountOf(a, a.currentUser) : null;
}

/** «Войти через Google». 'closed' — окно закрыли сами; 'redirect' — страница уходит на Google и вернётся. */
export async function googleSignIn(): Promise<Account | 'closed' | 'redirect'> {
  const a = auth();
  await a.authStateReady();
  if (a.currentUser) return accountOf(a, a.currentUser);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const r = await signInWithPopup(a, provider);
    return accountOf(a, r.user);
  } catch (e) {
    const code = String((e as { code?: unknown })?.code ?? '');
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return 'closed';
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-environment') {
      await signInWithRedirect(a, provider);
      return 'redirect';
    }
    throw readable(e);
  }
}
