// Экран первого входа: хранилище, ключ, имя. Под ним — «Посмотреть пример» (демо в памяти).
import { useState } from 'react';
import type { GithubSettings } from './githubStore.ts';

export function Login({ initial, error, busy, onEnter, onDemo }: {
  initial: Partial<GithubSettings>;
  error: string;
  busy: boolean;
  onEnter: (s: GithubSettings) => void;
  onDemo: () => void;
}) {
  const [repo, setRepo] = useState(initial.repo ?? '');
  const [key, setKey] = useState('');
  const [name, setName] = useState(initial.name ?? '');
  const ready = repo.trim() && key.trim() && name.trim() && !busy;
  const go = () => ready && onEnter({ repo: repo.trim(), key: key.trim(), name: name.trim(), api: initial.api, branch: initial.branch });
  return (
    <form
      className="vy-login"
      onSubmit={(e) => {
        e.preventDefault();
        go();
      }}
    >
      <h1>Вычитка статьи</h1>
      <p className="vy-hint">Впервые здесь? Хранилище и ключ вам прислал автор; имя — как вас подписывать в правках.</p>
      <label>
        Хранилище <small>(владелец/название)</small>
        <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="например, avtor/vychitka" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus />
      </label>
      <label>
        Ключ
        <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      <label>
        Ваше имя
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Амина" autoComplete="off" />
      </label>
      {error && <div className="vy-error" role="alert">{error}</div>}
      <button type="submit" className="vy-go" disabled={!ready}>
        {busy ? 'Входим…' : 'Войти'}
      </button>
      <button type="button" className="vy-demo" onClick={onDemo}>
        Посмотреть пример
      </button>
      <p className="vy-hint">Хранилище, ключ и имя запоминаются только в этом браузере.</p>
    </form>
  );
}
