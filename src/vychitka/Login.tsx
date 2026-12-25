// Экран входа: хранилище, ключ, имя. Под ним — хранилища, куда уже входили в этом браузере
// (переход одним нажатием), и «Посмотреть пример» (демо вычитки в памяти).
import { useState } from 'react';
import type { GithubSettings } from './githubStore.ts';
import { labelOf, type SavedLogin } from './session.ts';

export function Login({ initial, error, busy, saved, onEnter, onPick, onDemo }: {
  initial: Partial<GithubSettings>;
  error: string;
  busy: boolean;
  /** Куда уже входили в этом браузере. */
  saved: SavedLogin[];
  onEnter: (s: GithubSettings) => void;
  onPick: (s: SavedLogin) => void;
  onDemo: () => void;
}) {
  const [repo, setRepo] = useState(initial.repo ?? '');
  const [key, setKey] = useState('');
  const [name, setName] = useState(initial.name || saved[0]?.name || '');
  // один ключ GitHub может открывать несколько хранилищ: пустое поле — ключ прошлого входа
  const lastKey = saved.find((x) => (x.api ?? '') === (initial.api ?? ''))?.key ?? '';
  const useKey = key.trim() || lastKey;
  const ready = repo.trim() && useKey && name.trim() && !busy;
  const go = () => ready && onEnter({ repo: repo.trim(), key: useKey, name: name.trim(), api: initial.api, branch: initial.branch });
  return (
    <form
      className="vy-login"
      onSubmit={(e) => {
        e.preventDefault();
        go();
      }}
    >
      <h1>Вычитка и заметки</h1>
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
      {error && <div className="vy-error" role="alert">{error}</div>}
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
      <button type="button" className="vy-demo" onClick={onDemo}>
        Посмотреть пример
      </button>
      <p className="vy-hint">Хранилища, ключи и имя запоминаются только в этом браузере.</p>
    </form>
  );
}
