// Карточка замечания — одна на оба места: под абзацем в просмотре и во вкладке «Замечания».
// Показывает слова автора, фразу, переписку с Claude и состояние (src/lib/kb/remarks.ts):
// открыто → Claude ответил ✓ (учтено) / ❓ (вопрос) / ✗ (не принято) → автор принимает
// (замечание уходит из файла), возвращает («не то») или отвечает на вопрос.
//
// Замечание автору (`Автору · …`, remarks.ts, forAuthor) помечено «автору». На странице вычитки
// (native.web()) — это замечание читательницы автору: без «Автору ·» в словах, ответы подписаны
// «автор», кнопок, обращённых к ИИ («Не то», «Настаиваю», «Принять»), нет — только изменить,
// дописать или ответить автору и снять. В настольной «Базе» — только пометка, остальное как было.

import { useState } from 'react';
import { authorWords, editRemark, forAuthor, handedIn, handInNote, removeRemark, replyRemark, STATUS_LABEL, toAuthor, type Change, type Remark } from '../lib/kb/remarks';
import { native } from './native';

export function RemarkCard({
  r,
  resolve,
  onApply,
  onJump,
  onMove,
  where,
  missing,
}: {
  r: Remark;
  /** Свежий текст и это же замечание в нём (места могли сдвинуться); null — уже нет. */
  resolve: () => { doc: string; r: Remark } | null;
  onApply: (c: Change | Change[]) => void;
  /** Показать место в тексте (в панели). */
  onJump?: () => void;
  /** Перенести к другому абзацу: дальше щелчок по абзацу в просмотре. */
  onMove?: () => void;
  /** Подпись «к какому месту» (в панели; под абзацем не нужна). */
  where?: boolean;
  /** Фразы, к которой замечание, в абзаце уже нет. */
  missing?: boolean;
}) {
  // правим свои слова или дописываем ответ (↩) — на месте
  const [edit, setEdit] = useState<{ mode: 'edit' | 'reply'; text: string } | null>(null);
  const toAu = forAuthor(r);
  // замечание читательницы автору на странице вычитки: свои слова, подписи и кнопки
  const mine = toAu && native.web();
  const handed = mine && handedIn(r);
  const run = (fn: (doc: string, x: Remark) => Change | Change[]) => {
    const cur = resolve();
    if (cur) onApply(fn(cur.doc, cur.r));
    setEdit(null);
  };
  const save = () => {
    if (!edit) return;
    const t = edit.text.trim();
    if (edit.mode === 'edit') run((doc, x) => (t ? editRemark(doc, x, mine ? toAuthor(t) : t) : removeRemark(doc, x)));
    else run((doc, x) => replyRemark(doc, x, '↩', t));
  };
  const reply = (text = '') => setEdit({ mode: 'reply', text });
  const drop = () => run((doc, x) => removeRemark(doc, x));
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const words = mine ? authorWords(r.text) : r.text;

  return (
    <div className={`rk-card st-${r.status} ${r.kind} ${toAu ? 'to-author' : ''}`} onClick={onJump} title={onJump ? 'Показать место в тексте' : undefined}>
      <div className="rk-head">
        <span className="rk-n">{r.n}</span>
        {toAu && (
          <span className="rk-to" title={mine ? 'Замечание автору: ИИ его не выполняет, автор увидит у себя' : 'Замечание читательницы автору — с вычитки'}>
            {mine ? 'автору' : 'читательница → автору'}
          </span>
        )}
        {!(mine && r.status === 'open') && <span className={`rk-st ${r.status}`}>{STATUS_LABEL[r.status]}</span>}
        {where && (
          <span className="rk-where" dir="auto">
            {r.kind === 'gen' ? (r.gone ? 'к удалённому тексту' : 'ко всему тексту') : r.anchor}
          </span>
        )}
        <button
          className="rk-x"
          title={r.status === 'open' ? 'Снять замечание' : 'Убрать из файла'}
          onClick={(e) => {
            stop(e);
            drop();
          }}
        >
          ✕
        </button>
      </div>
      {r.gone && (
        <div className="rk-quote" dir="auto">
          абзац удалён: «{r.gone}»
        </div>
      )}
      {r.phrase && (
        <div className={`rk-quote ${missing ? 'missing' : ''}`} dir="auto">
          к словам «{r.phrase}»{missing ? ' — этих слов здесь больше нет' : ''}
        </div>
      )}
      {edit?.mode === 'edit' ? null : handed ? (
        <div className="rk-text" dir="auto">
          📤 Сдано автору{handInNote(r) ? `: ${handInNote(r)}` : ''}
        </div>
      ) : (
        <div className="rk-text" dir="auto">
          {words || '…'}
        </div>
      )}
      {r.thread.map((m, i) => (
        <div key={i} className={`rk-msg ${m.by} ${m.mark === '✓' ? 'done' : m.mark === '❓' ? 'ask' : m.mark === '✗' ? 'no' : ''}`} dir="auto">
          <span className="rk-by">{m.by === 'claude' ? `${m.mark} ${mine ? 'автор' : 'Claude'}` : '↩ вы'}</span>
          {m.text}
        </div>
      ))}
      {edit ? (
        <div className="rk-edit" onClick={stop}>
          <textarea
            autoFocus
            dir="auto"
            placeholder={edit.mode === 'edit' ? (mine ? 'Замечание автору…' : 'Замечание…') : mine ? 'Автору…' : r.status === 'ask' ? 'Ответ на вопрос…' : 'Что не так? (можно пусто)'}
            value={edit.text}
            onChange={(e) => setEdit({ ...edit, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                save();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setEdit(null);
              }
            }}
          />
          <div className="rk-acts">
            <button className="primary" onClick={save}>
              {edit.mode === 'edit' ? 'Сохранить' : mine ? 'Дописать' : r.status === 'ask' ? 'Ответить' : 'Вернуть в работу'}
            </button>
            <button onClick={() => setEdit(null)}>Отмена</button>
            <span className="muted small">Ctrl+Enter</span>
          </div>
        </div>
      ) : mine ? (
        // замечание автору: ни «Принять», ни «Не то» — это ответы ИИ; автору можно только дописать
        <div className="rk-acts" onClick={stop}>
          {r.status === 'open' && !handed && <button onClick={() => setEdit({ mode: 'edit', text: words })}>Изменить</button>}
          {r.status === 'open' && r.thread.length > 0 && <button onClick={() => reply()}>Дописать</button>}
          {r.status !== 'open' && (
            <button className="primary" title="Ответить автору — замечание снова ждёт его" onClick={() => reply()}>
              Ответить автору
            </button>
          )}
          {r.status !== 'open' && (
            <button title="Ответ автора понятен — убрать замечание из файла" onClick={drop}>
              Понятно — снять
            </button>
          )}
          {onMove && !handed && (
            <button title="Перенести замечание к другому абзацу: дальше — щелчок по абзацу" onClick={onMove}>
              ↪ Перенести
            </button>
          )}
        </div>
      ) : (
        <div className="rk-acts" onClick={stop}>
          {r.status === 'open' && <button onClick={() => setEdit({ mode: 'edit', text: r.text })}>Изменить</button>}
          {r.status === 'open' && r.thread.length > 0 && <button onClick={() => reply()}>Дописать</button>}
          {r.status === 'done' && (
            <button className="primary ok" title="Правка устраивает — убрать замечание из файла" onClick={drop}>
              ✓ Принять
            </button>
          )}
          {r.status === 'done' && (
            <button title="Сделано не то — вернуть в работу, можно дописать почему" onClick={() => reply()}>
              ↩ Не то
            </button>
          )}
          {r.status === 'ask' && (
            <button className="primary" onClick={() => reply()}>
              Ответить
            </button>
          )}
          {r.status === 'no' && (
            <button className="primary ok" title="Согласен с доводом — убрать замечание" onClick={drop}>
              Согласен — снять
            </button>
          )}
          {r.status === 'no' && (
            <button title="Не согласен — вернуть в работу со своим доводом" onClick={() => reply()}>
              ↩ Настаиваю
            </button>
          )}
          {onMove && (
            <button title="Перенести замечание к другому абзацу: дальше — щелчок по абзацу" onClick={onMove}>
              ↪ Перенести
            </button>
          )}
        </div>
      )}
    </div>
  );
}
