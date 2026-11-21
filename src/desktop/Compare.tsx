// Сравнение рядом (21.11.2026): статья «было», вариант Claude по заданию автора и «моё» — три
// колонки, абзацы друг против друга одной лентой (листаются вместе). У абзаца «было» и варианта —
// кнопка → «в моё»; «моё» правится прямо в своей колонке; «Сделать основным» — «моё» становится
// текстом статьи, прежний текст уходит в архив рядом.
//
// Где лежит: `.zametki/сравнение/<путь статьи без .md>/` в хранилище — `ии.md` (вариант Claude;
// его может положить и Claude из терминала), `моё.md`, `задание.txt`, `архив/`. Папка с точкой:
// ни в дереве, ни на телефоне её нет. Строки сравнения, раскладка «моего» и сборка итога —
// src/lib/kb/compare.ts; переделку делает окно (baza.py, `переделать`).

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown } from '../lib/markdown';
import type { KbIndex } from '../lib/kb/index';
import { arabicChanged, joinMine, placeMine, plainForClaude, rowsOf, takeInto, type Row } from '../lib/kb/compare';
import { useLocalStorage } from '../lib/storage';
import { native, vaultApi } from './native';
import { arabicRuns } from './Preview';

const KIND: Record<Row['kind'], string> = { same: 'без изменений', changed: 'переписан', added: 'добавлен Claude', removed: 'убран Claude', only: '' };

/** Поле «моего»: высота — по тексту, без своей прокрутки. */
const Cell = memo(function Cell({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={ref} className="cmp-mine" dir="auto" value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)} rows={1} />;
});

export function Compare({
  path,
  base,
  index,
  noteId,
  locked,
  onMakeMain,
  onClose,
}: {
  /** Путь статьи в хранилище. */
  path: string;
  /** Текст статьи сейчас (без шапки) — колонка «было». */
  base: string;
  index: KbIndex;
  noteId: string;
  /** Claude из терминала сейчас правит статью — «сделать основным» нельзя. */
  locked: boolean;
  onMakeMain: (text: string) => void;
  onClose: () => void;
}) {
  const dir = `.zametki/сравнение/${path.replace(/\.md$/i, '')}`;
  const [loaded, setLoaded] = useState(false);
  const [ai, setAi] = useState<string | null>(null);
  const [task, setTask] = useState('');
  const [cells, setCells] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [onlyDiff, setOnlyDiff] = useLocalStorage<boolean>('dk.cmp.onlyDiff', false);
  const rows = useMemo(() => rowsOf(base, ai), [base, ai]);
  // «моё» одним текстом — по нему ячейки раскладываются заново, когда меняются строки
  const mine = useRef('');
  const joined = (list: string[]) => list.filter((c) => c.trim()).join('\n\n');

  useEffect(() => {
    let alive = true;
    setLoaded(false);
    vaultApi
      .read([`${dir}/ии.md`, `${dir}/моё.md`, `${dir}/задание.txt`])
      .then((r) => {
        if (!alive) return;
        setAi(r[`${dir}/ии.md`] ?? null);
        setTask(r[`${dir}/задание.txt`] ?? '');
        mine.current = r[`${dir}/моё.md`] ?? '';
      })
      .catch((e) => setMsg(`Не прочиталось: ${(e as Error).message}`))
      .finally(() => alive && setLoaded(true));
    return () => {
      alive = false;
    };
  }, [dir]);
  // строки поменялись (пришёл вариант Claude) — «моё» раскладывается по новым строкам
  useEffect(() => {
    if (loaded) setCells(placeMine(rows, mine.current));
  }, [rows, loaded]);
  // «моё» — в файл через секунду после правки и при закрытии
  const dirty = useRef(false);
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(() => {
      dirty.current = false;
      void vaultApi.write(`${dir}/моё.md`, mine.current).catch((e) => setMsg(`«Моё» не сохранилось: ${(e as Error).message}`));
    }, 800);
    return () => clearTimeout(t);
  }, [cells, dir]);
  useEffect(
    () => () => {
      if (dirty.current) void vaultApi.write(`${dir}/моё.md`, mine.current);
    },
    [dir],
  );
  const setMine = (next: string[]) => {
    mine.current = joined(next);
    dirty.current = true;
    setCells(next);
  };
  const setCell = (i: number, v: string) => setMine(cells.map((c, k) => (k === i ? v : c)));

  // отрисованные абзацы запоминаются по тексту
  const cache = useRef(new Map<string, string>());
  const html = (raw: string) => {
    let h = cache.current.get(raw);
    if (h === undefined) {
      // номер сноски — значком, как в просмотре
      h = arabicRuns(renderMarkdown(raw.replace(/\[\^([^\]\s]+)\](?!:)/g, '<sup class="kb-fn">$1</sup>'), { index, noteId }));
      cache.current.set(raw, h);
    }
    return h;
  };

  async function ask() {
    const t = task.trim();
    if (!t) return setMsg('Напишите, что сделать со статьёй: «упрости для подростка», «сократи вдвое», «перепиши слогом классиков»…');
    if (ai !== null && !confirm('Заменить нынешний вариант Claude новым? Он уйдёт в архив рядом со статьёй.')) return;
    setMsg('');
    setBusy('Claude переделывает статью…');
    void vaultApi.write(`${dir}/задание.txt`, t).catch(() => {});
    const res = await native.rework(plainForClaude(base), t, (p) => setBusy(`Claude переделывает статью — часть ${p.replace('/', ' из ')}…`));
    setBusy('');
    if (!res.trim()) return setMsg('Claude не ответил. Попробуйте ещё раз; если не выходит — перезапустите окно «База» (переделка в нём появилась 21.11.2026).');
    try {
      if (ai !== null) await vaultApi.move(`${dir}/ии.md`, `${dir}/архив/${stamp()} ии.md`).catch(() => {});
      await vaultApi.write(`${dir}/ии.md`, res);
    } catch (e) {
      setMsg(`Вариант не сохранился в файл: ${(e as Error).message}`);
    }
    setAi(res);
  }

  async function makeMain() {
    if (!cells.some((c) => c.trim())) return setMsg('«Моё» пусто — перенесите абзацы кнопками → или напишите своё.');
    if (locked) return setMsg('Claude сейчас правит эту статью — подождите, пока закончит.');
    if (!confirm('Сделать «моё» текстом статьи?\n\nПрежний текст, вариант Claude и «моё» сохранятся в архиве рядом со статьёй. Замечания автора остаются при своих абзацах.')) return;
    const text = joinMine(rows, cells, base, ai);
    const s = stamp();
    try {
      await vaultApi.write(`${dir}/архив/${s} было.md`, base);
      dirty.current = false;
      await vaultApi.write(`${dir}/моё.md`, mine.current);
      // рабочие файлы — в архив (переименованием: в корзину хранилища ничего не падает)
      for (const f of ['ии.md', 'задание.txt', 'моё.md']) await vaultApi.move(`${dir}/${f}`, `${dir}/архив/${s} ${f}`).catch(() => {});
    } catch (e) {
      return setMsg(`Архив не записался, статья не тронута: ${(e as Error).message}`);
    }
    onMakeMain(text);
    onClose();
  }

  const counts = useMemo(() => {
    const c = { changed: 0, added: 0, removed: 0 };
    for (const r of rows) if (r.kind === 'changed' || r.kind === 'added' || r.kind === 'removed') c[r.kind]++;
    return c;
  }, [rows]);
  const arabic = useMemo(() => (ai ? arabicChanged(base, ai) : []), [base, ai]);
  const shown = onlyDiff && ai !== null ? rows.map((r, i) => [r, i] as const).filter(([r]) => r.kind !== 'same') : rows.map((r, i) => [r, i] as const);

  if (!loaded) return <div className="cmp muted">Открываю сравнение…</div>;
  return (
    <div className="cmp">
      <div className="cmp-bar">
        <textarea
          className="cmp-task"
          dir="auto"
          rows={2}
          value={task}
          placeholder="Что сделать со статьёй? Например: «упрости для подростка», «сократи вдвое», «перепиши живее, доводы оставь»"
          onChange={(e) => setTask(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void ask();
            }
          }}
        />
        <div className="cmp-acts">
          <button className="btn-primary" disabled={!!busy} onClick={() => void ask()} title="Ctrl+Enter">
            {ai === null ? '✨ Попросить Claude' : '✨ Переделать заново'}
          </button>
          <label className="small" title="Скрыть абзацы, которые Claude не менял">
            <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} disabled={ai === null} /> только разница
          </label>
          <span className="dk-spacer" />
          <button className="btn-primary" onClick={() => void makeMain()} title="«Моё» станет текстом статьи; прежний — в архив рядом">
            ✓ Сделать основным
          </button>
          <button onClick={onClose} title="Вернуться к статье. «Моё» и вариант Claude останутся до следующего раза">
            ✕ Закрыть
          </button>
        </div>
      </div>
      {busy && <div className="cmp-msg busy">{busy} Длинная статья — несколько минут; окно можно не трогать.</div>}
      {msg && (
        <div className="cmp-msg" onClick={() => setMsg('')} title="Щёлкните, чтобы убрать">
          {msg}
        </div>
      )}
      {arabic.length > 0 && (
        <div className="cmp-msg warn" title={arabic.join('\n')}>
          ⚠ Claude изменил или добавил арабский текст в {arabic.length} {arabic.length === 1 ? 'месте' : 'местах'} — сверьте, прежде чем брать эти абзацы (наведите мышь — какие).
        </div>
      )}
      <div className="cmp-grid">
        <div className="cmp-row cmp-headrow">
        <div className="cmp-head">Было</div>
        <div className="cmp-head">
          Вариант Claude
          {ai !== null && (
            <span className="muted small">
              {' '}
              · переписано {counts.changed} · добавлено {counts.added} · убрано {counts.removed}
            </span>
          )}
        </div>
        <div className="cmp-head">
          Моё
          <span className="cmp-head-acts">
            <button title="Начать с текста статьи — потом менять абзацы на вариант Claude" onClick={() => setMine(rows.map((r) => r.a?.raw ?? ''))}>
              всё из «было»
            </button>
            <button disabled={ai === null} title="Начать с варианта Claude — потом возвращать абзацы из «было»" onClick={() => setMine(rows.map((r) => r.b?.raw ?? ''))}>
              всё от Claude
            </button>
            <button disabled={!cells.some((c) => c.trim())} title="Очистить «моё»" onClick={() => confirm('Очистить «моё»?') && setMine(rows.map(() => ''))}>
              очистить
            </button>
          </span>
        </div>
        </div>
        {shown.map(([r, i], k) => (
          <div key={i} className={`cmp-row ${r.kind}`}>
            <div className="cmp-cell a">
              {r.a ? (
                <>
                  <div className="cmp-html md" dir="auto" dangerouslySetInnerHTML={{ __html: html(r.a.raw) }} />
                  {r.a.notes.length > 0 && (
                    <span className="cmp-notes" title={r.a.notes.map((n) => n.text).join('\n')}>
                      ✎ {r.a.notes.length}
                    </span>
                  )}
                  <button className="cmp-take" title="Этот абзац — в «моё»" onClick={() => setCell(i, takeInto(r, cells[i] ?? '', r.a!.raw))}>
                    →
                  </button>
                </>
              ) : (
                <div className="cmp-none muted small">—</div>
              )}
            </div>
            <div className={`cmp-cell b ${r.kind}`} title={KIND[r.kind]}>
              {r.b ? (
                <>
                  <div className="cmp-html md" dir="auto" dangerouslySetInnerHTML={{ __html: html(r.b.raw) }} />
                  <button className="cmp-take" title="Этот абзац — в «моё»" onClick={() => setCell(i, takeInto(r, cells[i] ?? '', r.b!.raw))}>
                    →
                  </button>
                </>
              ) : (
                <div className="cmp-none muted small">{ai === null ? (k === 0 ? 'Здесь будет вариант Claude: напишите задание сверху и нажмите «Попросить Claude».' : '') : '— убран —'}</div>
              )}
            </div>
            <div className="cmp-cell c">
              <Cell value={cells[i] ?? ''} onChange={(v) => setCell(i, v)} hint={k === 0 ? 'Пусто. Нажмите → у абзаца слева или в середине — или пишите своё прямо здесь' : undefined} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Метка времени для архива: «2026-11-21 17-40». */
function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`;
}
