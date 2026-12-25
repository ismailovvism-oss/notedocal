// Вход страницы «Базы» в обычном браузере: та же страница, что в окне (DesktopApp), но вместо окна Qt —
// веб-замена (./webLink.ts) поверх хранилища. Хранилище выбирается здесь: открытое в прошлый раз
// (GitHub), экран входа, переход в другое, где уже входили, или пример в памяти. Режим страницы
// (вычитка или личная база) решает хранилище при входе; мост к окну подключается ДО отрисовки страницы:
// она сразу видит «окно» и не ждёт моста notedocal.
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
import { Login } from './Login.tsx'
import { apiFromUrl, clearSession, forgetSession, isLocalPage, labelOf, loadSession, loadSessions, sameStore, saveSession, type SavedLogin } from './session.ts'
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
async function leave(store: Store | null, act: () => void) {
  flushAll()
  if (store instanceof GithubStore) await store.idle()
  act()
  location.reload()
}

/** Кнопка хранилища слева вверху: открытое, куда ещё входили, вход в новое, «забыть». */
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

/** Страницу рисуют один раз на хранилище: мост `link` меняется только перезагрузкой страницы. */
function Root() {
  const saved = useRef(loadSession()).current
  const [sessions, setSessions] = useState(loadSessions)
  const [store, setStore] = useState<Store | null>(null)
  const [mode, setMode] = useState<'start' | 'login' | 'page'>(saved ? 'start' : 'login')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<LinkStatus>('ok')
  const api = apiFromUrl()

  const enter = useCallback(async (s: SavedLogin) => {
    setBusy(true)
    setError('')
    try {
      // адрес API подменяют только на этом компьютере (стенд); сохранённое ходит туда, где в него входили
      const st = await GithubStore.open({ ...s, api: isLocalPage() ? (s.api ?? api) : undefined })
      const login: SavedLogin = { ...s, mode: st.mode }
      saveSession(login)
      st.onStatus(setLink)
      scopeTo(`${s.api ?? ''}|${s.repo.trim()}`)
      document.title = st.mode === 'base' ? 'База' : 'Вычитка статьи'
      attachWeb(st, storesFor(st, login))
      setStore(st)
      setMode('page')
    } catch (e) {
      setError((e as Error).message)
      setSessions(loadSessions())
      setMode('login')
    } finally {
      setBusy(false)
    }
  }, [api])

  // открытое в прошлый раз — сразу в него; не вышло (ключ отозвали) — на экран входа с причиной
  useEffect(() => {
    if (saved) void enter(saved)
  }, [saved, enter])

  if (mode === 'page' && store) {
    return (
      <Guard>
        {link !== 'ok' && (
          <div className="vy-status" role="status">
            {link === 'offline' ? 'Нет связи с хранилищем — страница повторит сама, набранное не потеряно.' : 'Ключ не подошёл — войдите заново кнопкой хранилища слева вверху («Войти в другое хранилище…»).'}
          </div>
        )}
        <DesktopApp />
      </Guard>
    )
  }
  if (mode === 'start') return <div className="vy-wait">Входим…</div>
  document.title = 'Вычитка и заметки'
  return (
    <Login
      initial={{ repo: saved?.repo ?? '', name: saved?.name ?? '', api, branch: saved?.branch }}
      error={error}
      busy={busy}
      saved={sessions}
      onEnter={(s) => void enter(s)}
      onPick={(s) => void enter(s)}
      onDemo={() => {
        const st = demoStore()
        scopeTo('пример')
        document.title = 'Вычитка (пример)'
        attachWeb(st, storesFor(st, null))
        setStore(st)
        setMode('page')
      }}
    />
  )
}

// без StrictMode: вход в хранилище — сетевое действие, его не повторяют дважды
createRoot(document.getElementById('root')!).render(<Root />)
