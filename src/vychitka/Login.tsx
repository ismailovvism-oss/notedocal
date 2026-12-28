// Экраны входа страницы вычитки.
//   • Login — главная кнопка «Войти через Google»; прежний вход по ключу GitHub (хранилище, ключ, имя и
//     хранилища, куда уже входили в этом браузере) свёрнут под ссылку «Войти по ключу GitHub»;
//     «Посмотреть пример» — демо вычитки в памяти. На стенде (localhost) — ещё «Тестовый вход».
//   • NotConnected — вошли через Google, а вычитку для этой почты автор ещё не подключил.
//   • HelperBox — поручение для ИИ («Подключить помощника»): скопировано в буфер и видно целиком.
import { useState } from 'react';
import type { GithubSettings } from './githubStore.ts';
import { HELPER_WARNING } from './helperTask.ts';
import { labelOf, type SavedLogin } from './session.ts';

export function Login({ initial, error, busy, saved, githubOpen, onGoogle, onStand, onEnter, onPick, onDemo }: {
  initial: Partial<GithubSettings>;
  error: string;
  busy: boolean;
  /** Куда уже входили по ключу GitHub в этом браузере. */
  saved: SavedLogin[];
  /** Раскрыть вход по ключу сразу (ошибка была там). */
  githubOpen?: boolean;
  onGoogle: () => void;
  /** Тестовый вход на стенде — только на localhost. */
  onStand?: () => void;
  onEnter: (s: GithubSettings) => void;
  onPick: (s: SavedLogin) => void;
  onDemo: () => void;
}) {
  const [open, setOpen] = useState(!!githubOpen);
  const [repo, setRepo] = useState(initial.repo ?? '');
  const [key, setKey] = useState('');
  const [name, setName] = useState(initial.name || saved[0]?.name || '');
  // один ключ GitHub может открывать несколько хранилищ: пустое поле — ключ прошлого входа
  const lastKey = saved.find((x) => (x.api ?? '') === (initial.api ?? ''))?.key ?? '';
  const useKey = key.trim() || lastKey;
  const ready = repo.trim() && useKey && name.trim() && !busy;
  const go = () => ready && onEnter({ repo: repo.trim(), key: useKey, name: name.trim(), api: initial.api, branch: initial.branch });
  return (
    <div className="vy-login">
      <h1>Вычитка и заметки</h1>
      <p className="vy-hint">Войдите своей учётной записью Google — той почтой, которую вы назвали автору.</p>
      <button type="button" className="vy-go vy-google" disabled={busy} onClick={onGoogle}>
        {busy ? 'Входим…' : 'Войти через Google'}
      </button>
      {onStand && (
        <button type="button" disabled={busy} onClick={onStand}>
          Тестовый вход (стенд)
        </button>
      )}
      {error && <div className="vy-error" role="alert">{error}</div>}
      <button type="button" className="vy-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} Войти по ключу GitHub
      </button>
      {open && (
        <form
          className="vy-github"
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <p className="vy-hint">Хранилище — это «владелец/название» на GitHub; для папки внутри него — «владелец/название/папка». Имя — как вас подписывать в правках.</p>
          <label>
            Хранилище <small>(владелец/название)</small>
            <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="например, avtor/vychitka" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus />
          </label>
          <label>
            Ключ
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder={lastKey ? 'пусто — тот же, что в прошлый раз' : ''} />
          </label>
          <label>
            Ваше имя
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Амина" autoComplete="off" />
          </label>
          <button type="submit" className="vy-go" disabled={!ready}>
            {busy ? 'Входим…' : 'Войти'}
          </button>
          {saved.length > 0 && (
            <div className="vy-saved">
              <div className="vy-hint">Уже входили в этом браузере:</div>
              {saved.map((s) => (
                <button key={`${s.api ?? ''}|${s.repo}`} type="button" className="vy-pick" disabled={busy} onClick={() => onPick(s)}>
                  🗄 {labelOf(s)}
                </button>
              ))}
            </div>
          )}
          <p className="vy-hint">Хранилища, ключи и имя запоминаются только в этом браузере.</p>
        </form>
      )}
      <button type="button" className="vy-demo" onClick={onDemo}>
        Посмотреть пример
      </button>
    </div>
  );
}

/** Вошли через Google, а `.вычитка/читатель.json` для этой учётной записи ещё нет. */
export function NotConnected({ email, busy, error, onRetry, onSignOut }: { email: string; busy: boolean; error: string; onRetry: () => void; onSignOut: () => void }) {
  return (
    <div className="vy-login">
      <h1>Вычитка и заметки</h1>
      <p>Вычитка для вашей почты ещё не подключена. Попросите автора.</p>
      <p className="vy-hint">
        Вы вошли как <b>{email || 'почта не видна'}</b>. Если это не та почта — нажмите «Выйти» и войдите другой.
      </p>
      <p className="vy-hint">Если вас только что подключили — подождите пару минут и нажмите «Проверить ещё раз».</p>
      {error && <div className="vy-error" role="alert">{error}</div>}
      <button type="button" className="vy-go" disabled={busy} onClick={onRetry}>
        {busy ? 'Проверяем…' : 'Проверить ещё раз'}
      </button>
      <button type="button" disabled={busy} onClick={onSignOut}>
        Выйти
      </button>
    </div>
  );
}

/** Поручение для ИИ: скопировано (или нет — тогда выделить и скопировать самой). */
export function HelperBox({ text, copied, onClose }: { text: string; copied: boolean; onClose: () => void }) {
  return (
    <div className="vy-overlay" role="dialog" aria-label="Подключить помощника" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="vy-box">
        <h2>Подключить помощника</h2>
        <p>{copied ? 'Поручение скопировано. Вставьте его ИИ в терминале на своём ноутбуке — он скачает помощника и войдёт.' : 'Скопировать само не вышло — выделите текст ниже и скопируйте его, потом вставьте ИИ в терминале на своём ноутбуке.'}</p>
        <p className="vy-warn">{HELPER_WARNING}</p>
        <textarea readOnly value={text} rows={12} onFocus={(e) => e.currentTarget.select()} spellCheck={false} />
        <button type="button" className="vy-go" onClick={onClose}>
          Закрыть
        </button>
      </div>
    </div>
  );
}
