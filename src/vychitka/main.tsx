// Вход страницы вычитки в обычном браузере: та же страница, что «База» (DesktopApp), но вместо
// окна Qt — веб-замена (./webLink.ts) поверх хранилища. Хранилище выбирается здесь: сохранённый
// вход (GitHub), экран входа или пример в памяти. Мост к окну подключается ДО отрисовки страницы:
// она сразу видит «окно» и не ждёт моста notedocal.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import '../desktop/desktop.css'
import './vychitka.css'
import DesktopApp from '../desktop/DesktopApp.tsx'
import { Guard } from '../desktop/Guard.tsx'
import { attachNative } from '../desktop/native.ts'
import { createWebLink } from './webLink.ts'
import { demoStore } from './demo.ts'
import { GithubStore, type GithubSettings, type LinkStatus } from './githubStore.ts'
import { Login } from './Login.tsx'
import { apiFromUrl, clearSession, isLocalPage, loadSession, saveSession } from './session.ts'
import type { Store } from './store.ts'
import { isolateStore } from '../lib/notesStore.ts'

// Страница выложена по тому же адресу, что notedocal: своя база на устройстве, чтобы не читать и не
// писать его заметки у того, кто пользуется обоими. До отрисовки — база открывается при первом обращении.
isolateStore('vychitka')

/** Страницу рисуют один раз на хранилище: мост `link` меняется только перезагрузкой страницы. */
function Root() {
  const saved = useRef(loadSession()).current
  const [store, setStore] = useState<Store | null>(null)
  const [mode, setMode] = useState<'start' | 'login' | 'page'>(saved ? 'start' : 'login')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<LinkStatus>('ok')
  const api = apiFromUrl()

  const enter = useCallback(async (s: GithubSettings, remember: boolean) => {
    setBusy(true)
    setError('')
    try {
      const st = await GithubStore.open({ ...s, api: api ?? (isLocalPage() ? s.api : undefined) })
      if (remember) saveSession(s)
      st.onStatus(setLink)
      attachNative(createWebLink(st), { web: true })
      setStore(st)
      setMode('page')
    } catch (e) {
      setError((e as Error).message)
      setMode('login')
    } finally {
      setBusy(false)
    }
  }, [api])

  // сохранённый вход — сразу в хранилище; не вышло (ключ отозвали) — на экран входа с причиной
  useEffect(() => {
    if (saved) void enter(saved, false)
  }, [saved, enter])

  // «Сменить хранилище или ключ» (кнопка в панели страницы): стереть сохранённое и вернуться на вход
  useEffect(() => {
    const h = () => {
      if (!confirm('Сменить хранилище или ключ? Сохранённый вход в этом браузере будет стёрт.')) return
      clearSession()
      location.reload()
    }
    window.addEventListener('vychitka:settings', h)
    return () => window.removeEventListener('vychitka:settings', h)
  }, [])

  if (mode === 'page' && store) {
    return (
      <Guard>
        {link !== 'ok' && (
          <div className="vy-status" role="status">
            {link === 'offline' ? 'Нет связи с хранилищем — страница повторит сама, набранное не потеряно.' : 'Ключ не подошёл — смените его кнопкой «⚙ Сменить хранилище или ключ» слева вверху.'}
          </div>
        )}
        <DesktopApp />
      </Guard>
    )
  }
  if (mode === 'start') return <div className="vy-wait">Входим…</div>
  return (
    <Login
      initial={{ ...(saved ?? {}), repo: saved?.repo ?? '', name: saved?.name ?? '', api, branch: saved?.branch }}
      error={error}
      busy={busy}
      onEnter={(s) => void enter(s, true)}
      onDemo={() => {
        const st = demoStore()
        attachNative(createWebLink(st), { web: true })
        setStore(st)
        setMode('page')
      }}
    />
  )
}

// без StrictMode: вход в хранилище — сетевое действие, его не повторяют дважды
createRoot(document.getElementById('root')!).render(<Root />)
