// «Сдать автору» (вычитка в браузере, 29.12.2026): читательница закончила слои — автор получает знак,
// что статья готова к его смысловой проверке. Знак — общее замечание `Автору · Сдано[: приписка]`
// (src/lib/kb/remarks.ts, handIn), его видит мост автора. Окно — внутри страницы (как «Подключить
// помощника», классы vy-* из src/vychitka/vychitka.css): window.confirm/prompt панель браузера не
// показывает. Не всё принято (src/lib/kb/reviewProgress.ts, handInLeft) — переспрос со списком.

import { useEffect, useState } from 'react';

export function HandInBox({ left, again, onSend, onClose }: { left: string[]; again: boolean; onSend: (note: string) => void; onClose: () => void }) {
  const [note, setNote] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const send = () => onSend(note);
  return (
    <div className="vy-overlay" role="dialog" aria-label="Сдать автору" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="vy-box vy-hand">
        <h2>Сдать автору</h2>
        {again && <p>Статья уже сдана. Сдать ещё раз — автор получит новый знак.</p>}
        {left.length ? (
          <div className="vy-warn" role="alert">
            <p>Ещё не всё принято:</p>
            <ul>
              {left.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
            <p>Всё равно сдать?</p>
          </div>
        ) : (
          <p>Все правки приняты. Автор увидит, что статья готова к его проверке.</p>
        )}
        <label>
          Приписка автору (можно пусто)
          <input
            autoFocus
            dir="auto"
            value={note}
            placeholder="например: третий абзац посмотрите особо"
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
        </label>
        <div className="vy-row">
          <button type="button" className="vy-plain" onClick={onClose}>
            Отмена
          </button>
          <button type="button" onClick={send}>
            {left.length ? 'Всё равно сдать' : 'Сдать'}
          </button>
        </div>
      </div>
    </div>
  );
}
