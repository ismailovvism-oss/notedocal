// Вход страницы «Базы» в обычном браузере: та же страница, что в окне (DesktopApp), но вместо окна Qt —
// веб-замена (./webLink.ts) поверх хранилища. Хранилище выбирается здесь:
//   • вход через Google (docs/ВЫЧИТКА-FIREBASE.md): после входа — проверка `.вычитка/читатель.json`;
//     нет — экран «ещё не подключена» (с почтой и «Проверить ещё раз»), есть — два места читателя,
//     «Вычитка» и «Мои заметки» (Firestore), в том же переключателе слева вверху, плюс «Подключить
//     помощника», «Подключить телефон» и «Выйти». На телефоне (./phone.ts) вместо всего этого — карточка
//     «Телефон» с кодом для приложения (и подключённой, и ещё не подключённой); место не открывается,
//     пока не выбрали «Открыть полную страницу» — лишних чтений Firestore нет;
//   • прежний вход по ключу GitHub (свёрнут на экране входа), хранилища, где уже входили;
//   • пример в памяти.
// Режим страницы (вычитка или личная база) решает хранилище при входе; мост к окну подключается ДО
// отрисовки страницы: она сразу видит «окно» и не ждёт моста notedocal.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import '../desktop/desktop.css'
import './vychitka.css'
import DesktopApp from '../desktop/DesktopApp.tsx'
import { Guard } from '../desktop/Guard.tsx'
import { flushAll } from '../desktop/flush.ts'
import type { WebStores } from '../desktop/native.ts'
import { attachWeb } from './webLink.ts'
import { demoStore } from './demo.ts'
import { GithubStore, type LinkStatus } from './githubStore.ts'
import { FirestoreRest } from './firestoreRest.ts'
import { FirestoreStore, placeTitle, readerOf, type Place } from './firestoreStore.ts'
import { standAccount, type Account } from './account.ts'
import { helperTask, loginCode } from './helperTask.ts'
import { HelperBox, Login, NotConnected, PhoneBox, PhoneCard } from './Login.tsx'
import { isPhoneSize, phoneCard, screenNow, setFullOnPhone } from './phone.ts'
import {
  apiFromUrl,
  clearGoogle,
  clearSession,
  forgetSession,
  isLocalPage,
  labelOf,
  loadGoogle,
  loadSession,
  loadSessions,
  sameStore,
  saveGoogle,
  saveSession,
  type GoogleSession,
  type SavedLogin,
} from './session.ts'
import type { Store } from './store.ts'
import { isolateStore } from '../lib/notesStore.ts'
import { scopeLocalKeys } from '../lib/storage.ts'

// Страница выложена по тому же адресу, что notedocal: своя база на устройстве, чтобы не читать и не
// писать его заметки у того, кто пользуется обоими. До отрисовки — база открывается при первом обращении.
isolateStore('vychitka')

/** Что у каждого хранилища своё: открытые вкладки, раскрытые папки и связи заметок (раскладка окна — общая). */
const PER_STORE = ['dk.tabs', 'dk.active', 'dk.open', 'dk.split', 'vychitka.relations']

/** Ключи вкладок — под хранилище. Вкладки, открытые до списка хранилищ, достаются первому вошедшему. */
function scopeTo(id: string) {
  for (const k of PER_STORE) {
    try {
      const old = localStorage.getItem(k)
      if (old !== null && localStorage.getItem(`${k}@${id}`) === null) localStorage.setItem(`${k}@${id}`, old)
      localStorage.removeItem(k)
    } catch {
      /* нет хранилища браузера — вкладки просто не запомнятся */
    }
  }
  scopeLocalKeys((k) => (PER_STORE.includes(k) ? `${k}@${id}` : k))
}

/** Уйти со страницы (в другое хранилище, на вход): несохранённое — сохранить, дождаться записи, перезагрузить. */
async function leave(store: Store | null, act: () => void | Promise<void>) {
  flushAll()
  if (store instanceof GithubStore || store instanceof FirestoreStore) await store.idle()
  await act()
  location.reload()
}

/** Кнопка хранилища слева вверху (вход по ключу GitHub): открытое, куда ещё входили, вход в новое, «забыть». */
function storesFor(store: Store, cur: SavedLogin | null): WebStores {
  return {
    current: cur ? labelOf(cur) : store.title,
    others: loadSessions()
      .filter((x) => !cur || !sameStore(x, cur))
      .map((x) => ({ label: labelOf(x), open: () => void leave(store, () => saveSession(x)) })),
    login: () => void leave(store, clearSession),
    forget: cur
      ? () => {
          if (confirm(`Забыть «${labelOf(cur)}» в этом браузере? Ключ к нему тоже сотрётся здесь. Заметки в самом хранилище останутся.`)) void leave(store, () => forgetSession(cur))
        }
      : undefined,
  }
}

/** Что запомнить о входе через Google (на стенде — ещё адрес и тестовый refresh token). */
const googleSession = (acc: Account, place: Place): GoogleSession => ({ place, ...(acc.api ? { api: acc.api, rt: acc.refreshToken() } : {}) })

/** Кнопка места слева вверху (вход через Google): «Вычитка» / «Мои заметки», прежние хранилища GitHub,
 *  «Подключить помощника», «Подключить телефон» (на самом телефоне — «Код для приложения»: обратно к
 *  карточке), «Выйти». */
function googleStores(store: Store, acc: Account, place: Place, onHelper: () => void, onPhone: () => void): WebStores {
  const other: Place = place === 'vychitka' ? 'zametki' : 'vychitka'
  const phone = isPhoneSize(screenNow())
  return {
    current: placeTitle(place),
    others: [
      { label: placeTitle(other), open: () => void leave(store, () => saveGoogle(googleSession(acc, other))) },
      ...loadSessions().map((x) => ({
        label: labelOf(x),
        open: () =>
          void leave(store, () => {
            clearGoogle()
            saveSession(x)
          }),
      })),
    ],
    login: () => void leave(store, clearGoogle),
    extra: [
      { label: 'Подключить помощника', icon: '🤖', run: onHelper },
      phone
        ? { label: 'Код для приложения', icon: '📱', run: () => void leave(store, () => setFullOnPhone(false)) }
        : { label: 'Подключить телефон', icon: '📱', run: onPhone },
      {
        label: `Выйти${acc.email ? ` (${acc.email})` : ''}`,
        icon: '⎋',
        run: () =>
          void leave(store, async () => {
            clearGoogle()
            await acc.signOut().catch(() => {})
          }),
      },
    ],
  }
}

/** Страницу рисуют один раз на хранилище: мост `link` меняется только перезагрузкой страницы. */
function Root() {
  const google0 = useRef(loadGoogle()).current
  const saved = useRef(google0 ? null : loadSession()).current
  const [sessions, setSessions] = useState(loadSessions)
  const [store, setStore] = useState<Store | null>(null)
  const [mode, setMode] = useState<'start' | 'login' | 'page' | 'nobody' | 'phone'>(google0 || saved ? 'start' : 'login')
  const [kind, setKind] = useState<'github' | 'google' | 'demo'>('github')
  const [error, setError] = useState('')
  const [ghError, setGhError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<LinkStatus>('ok')
  const [account, setAccount] = useState<Account | null>(null)
  const [helper, setHelper] = useState<{ text: string; copied: boolean } | null>(null)
  const [phoneHelp, setPhoneHelp] = useState(false)
  // карточка «Телефон»: имя читателя (пусто — не подключена)
  const [reader, setReader] = useState<{ имя: string } | null>(null)
  const api = apiFromUrl()
  // тестовый вход — только на этом компьютере и только на стенде (?api=…); ?rt=… — другая учётная запись стенда
  const standRt = isLocalPage() && api ? new URLSearchParams(location.search).get('rt') || 'test-rt' : null

  const enter = useCallback(async (s: SavedLogin) => {
    setBusy(true)
    setError('')
    try {
      // адрес API подменяют только на этом компьютере (стенд); сохранённое ходит туда, где в него входили
      const st = await GithubStore.open({ ...s, api: isLocalPage() ? (s.api ?? api) : undefined })
      const login: SavedLogin = { ...s, mode: st.mode }
      saveSession(login)
      clearGoogle()
      st.onStatus(setLink)
      scopeTo(`${s.api ?? ''}|${s.repo.trim()}`)
      document.title = st.mode === 'base' ? 'База' : 'Вычитка статьи'
      attachWeb(st, storesFor(st, login))
      setKind('github')
      setStore(st)
      setMode('page')
    } catch (e) {
      setError((e as Error).message)
      setGhError(true)
      setSessions(loadSessions())
      setMode('login')
    } finally {
      setBusy(false)
    }
  }, [api])

  /** Поручение для ИИ с кодом входа — в буфер и на экран. */
  const showHelper = useCallback((acc: Account) => {
    const text = helperTask(loginCode(acc))
    const done = (copied: boolean) => setHelper({ text, copied })
    try {
      navigator.clipboard.writeText(text).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }, [])

  /** Вошли через Google (или тестово на стенде): подключён ли читатель → место. */
  const enterGoogle = useCallback(async (acc: Account, place: Place) => {
    setBusy(true)
    setError('')
    setAccount(acc)
    saveGoogle(googleSession(acc, place))
    try {
      const rest = new FirestoreRest({ api: acc.api, project: acc.project, token: (f) => acc.token(f) })
      const reader = await readerOf(rest, acc.uid)
      // телефон: карточка с кодом для приложения, место не открываем (./phone.ts)
      if (phoneCard()) {
        setReader(reader)
        setMode('phone')
        return
      }
      if (!reader) {
        setMode('nobody')
        return
      }
      const st = await FirestoreStore.open({ rest, uid: acc.uid, place, name: reader.имя })
      clearSession() // открытого хранилища GitHub нет: после перезагрузки — снова сюда
      st.onStatus(setLink)
      scopeTo(`google|${acc.api ?? ''}|${acc.uid}|${place}`)
      document.title = place === 'zametki' ? 'База' : 'Вычитка статьи'
      attachWeb(st, googleStores(st, acc, place, () => showHelper(acc), () => setPhoneHelp(true)))
      setKind('google')
      setStore(st)
      setMode('page')
    } catch (e) {
      setError((e as Error).message)
      setGhError(false)
      setMode((m) => (m === 'nobody' || m === 'phone' ? m : 'login'))
    } finally {
      setBusy(false)
    }
  }, [showHelper])

  const signInGoogle = async () => {
    setBusy(true)
    setError('')
    const place = loadGoogle()?.place ?? 'vychitka'
    // запомнить до входа: если браузер не даст окно, страница уйдёт на Google и вернётся сюда
    saveGoogle({ place })
    try {
      const { googleSignIn } = await import('./googleAuth.ts')
      const r = await googleSignIn()
      if (r === 'redirect') return
      if (r === 'closed') {
        clearGoogle()
        setBusy(false)
        return
      }
      await enterGoogle(r, place)
    } catch (e) {
      clearGoogle()
      setError((e as Error).message)
      setGhError(false)
      setBusy(false)
    }
  }

  const signInStand = async () => {
    if (!api || !standRt) return
    setBusy(true)
    setError('')
    try {
      await enterGoogle(await standAccount(api, standRt), 'vychitka')
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  // открытое в прошлый раз — сразу в него; не вышло — на экран входа с причиной
  useEffect(() => {
    if (google0) {
      void (async () => {
        try {
          const acc = google0.api && google0.rt ? await standAccount(google0.api, google0.rt) : await (await import('./googleAuth.ts')).googleRestore()
          if (acc) await enterGoogle(acc, google0.place)
          else {
            clearGoogle()
            setMode('login')
          }
        } catch (e) {
          setError((e as Error).message)
          setMode('login')
        }
      })()
    } else if (saved) void enter(saved)
  }, [google0, saved, enter, enterGoogle])

  // экран входа: подгрузить вход через Google заранее (на стенде — не нужно)
  useEffect(() => {
    if (mode === 'login' && !standRt) void import('./googleAuth.ts').then((m) => m.googleWarmUp()).catch(() => {})
  }, [mode, standRt])

  if (mode === 'page' && store) {
    return (
      <Guard>
        {link !== 'ok' && (
          <div className="vy-status" role="status">
            {link === 'offline'
              ? 'Нет связи с хранилищем — страница повторит сама, набранное не потеряно.'
              : kind === 'google'
                ? 'Вход не подошёл — выйдите и войдите снова (кнопка места слева вверху → «Выйти»).'
                : 'Ключ не подошёл — войдите заново кнопкой хранилища слева вверху («Войти в другое хранилище…»).'}
          </div>
        )}
        <DesktopApp />
        {helper && <HelperBox text={helper.text} copied={helper.copied} onClose={() => setHelper(null)} />}
        {phoneHelp && <PhoneBox url={location.origin + location.pathname} onClose={() => setPhoneHelp(false)} />}
      </Guard>
    )
  }
  if (mode === 'start') return <div className="vy-wait">Входим…</div>
  document.title = 'Вычитка и заметки'
  const signOut = async (acc: Account) => {
    setBusy(true)
    clearGoogle()
    await acc.signOut().catch(() => {})
    setAccount(null)
    setReader(null)
    setError('')
    setBusy(false)
    setMode('login')
  }
  const again = (acc: Account) => void enterGoogle(acc, loadGoogle()?.place ?? 'vychitka')
  if (mode === 'phone' && account) {
    document.title = 'Вычитка — телефон'
    return (
      <PhoneCard
        email={account.email}
        name={reader?.имя ?? ''}
        connected={!!reader}
        busy={busy}
        error={error}
        code={() => loginCode(account)}
        onFull={() => {
          setFullOnPhone(true)
          again(account)
        }}
        onRetry={() => again(account)}
        onSignOut={() => void signOut(account)}
      />
    )
  }
  if (mode === 'nobody' && account) {
    return <NotConnected email={account.email} busy={busy} error={error} onRetry={() => again(account)} onSignOut={() => void signOut(account)} />
  }
  return (
    <Login
      initial={{ repo: saved?.repo ?? '', name: saved?.name ?? '', api, branch: saved?.branch }}
      error={error}
      busy={busy}
      saved={sessions}
      githubOpen={ghError}
      onGoogle={() => void signInGoogle()}
      onStand={standRt ? () => void signInStand() : undefined}
      onEnter={(s) => void enter(s)}
      onPick={(s) => void enter(s)}
      onDemo={() => {
        const st = demoStore()
        scopeTo('пример')
        document.title = 'Вычитка (пример)'
        attachWeb(st, storesFor(st, null))
        setKind('demo')
        setStore(st)
        setMode('page')
      }}
    />
  )
}

// без StrictMode: вход в хранилище — сетевое действие, его не повторяют дважды
createRoot(document.getElementById('root')!).render(<Root />)
