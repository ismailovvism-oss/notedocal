// Открытая заметка в окне «База»: сразу правится, без режима чтения и всплывающих окон —
// как в Obsidian. Текст сохраняется сам (через 0,7 с после правки, Ctrl+S — сразу).
// Сверху — название, роль, теги и свойства; ниже — текст в редакторе «как видишь».
// В окне на компьютере ещё голос (🎤, Ctrl+Пробел — с места курсора) и кнопки Claude с версиями
// текста, как в быстрых заметках: оригинал, очищено, связно, перевод (./native.ts).

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Note, NoteType } from '../types';
import LiveEditor from '../components/LiveEditor';
import type { LiveEditorHandle } from '../components/liveEditorTypes';
import { useLocalStorage } from '../lib/storage';
import { extApi, native, reviewApi, type Mics, type ReviewState, type VoiceEvent } from './native';
import { useMenu, type MenuItem } from './Menu';
import { fileIcon } from './FileView';
import { calloutMeta } from '../lib/kb/callouts';
import { sendBridge } from './bridge';
import { PropsView, SchemaView, ViewResult } from '../components/Props';
import { PropsEditor, SchemaEditor, ViewEditor } from '../components/PropsEdit';
import { TYPE_LABELS } from '../lib/noteTypes';
import { useCommentRefs, useKb } from '../lib/kb/ui';
import { findAnchors, findLinks, type WikiLink } from '../lib/kb/syntax';
import type { LinkRef } from '../lib/kb/index';
import { Backlinks } from '../components/Backlinks';
import { dropEmptyAnchors, marksWithoutComment, removeAnchor, type BareMark } from '../lib/kb/edit';
import { checkNewTag, tagCards } from '../lib/kb/tags';
import { OWN_KEYS, fieldsOf, schemas } from '../lib/kb/schema';
import type { ScopeWhy } from '../lib/kb/scope';
import { onFlush } from './flush';
import { dropEmptyRemarks, forAuthor, generalItems, handedIn, handIn, parseRemarks, phraseOf, remarksText, removeRemark, toAuthor, writeGeneral, type Change, type Remark } from '../lib/kb/remarks';
import { Preview } from './Preview';
import { RemarkCard } from './RemarkCard';
import { acceptChange, claudeChanges, shiftUnit, type BlocksDiff, type FixPick } from '../lib/kb/blocks';
import { splitFrontmatter } from '../lib/kb/markdownFile';
import { fixesLeft, handInLeft, roundOf, roundTotal, type Totals } from '../lib/kb/reviewProgress';
import { HandInBox } from './HandIn';
import { goNextFix } from './reviewNav';
import { addFootnote, editFootnote, parseFootnotes, removeFootnote, type Footnote } from '../lib/kb/footnotes';

// не лениво: окно держит страницу открытой часами, а пересборка стирает старые куски —
// догружаемый потом файл мог бы уже исчезнуть (так 02.11.2026 «Свойства» роняли страницу)

/** Вариации заметки — её дочерние заметки (21.11.2026): сравнивать рядом, делать новые. */
export interface Variants {
  list: { id: string; title: string }[];
  /** Открыть заметку рядом (справа). */
  beside: (id: string) => void;
  /** Новая вариация — копия текста (без замечаний), рядом. */
  copy: () => Promise<void>;
  /** Claude по заданию — новая вариация рядом. */
  claude: (task: string, onProgress: (p: string) => void) => Promise<string>;
  /** Эта заметка сама — вариация: её заметка-родитель. */
  parent?: { id: string; title: string; makeMain: () => Promise<void> };
}

export interface PaneFocus {
  anchor?: string;
  heading?: string;
}

export function NotePane({
  note,
  focus,
  allNotes,
  scope,
  picking,
  autoRecord,
  onVoiceLeft,
  toolsSlot,
  onOpenFile,
  vaultImport,
  phone,
  onDelete,
  rail,
  onRail,
  filePath,
  active = true,
  variants,
  onReviewLeave,
}: {
  /** Ушли со статьи, а правки Claude решены не все: окно ненавязчиво напомнит (сколько осталось). */
  onReviewLeave?: (left: number) => void;
  /** В этой половине окна сейчас работают (их две, когда открыто «рядом»): Ctrl+F и ★ — её. */
  active?: boolean;
  variants?: Variants;
  /** Полный путь файла заметки на диске (хранилище, открытый файл) — для вычитки с Claude. */
  filePath?: string;
  /** Какая вкладка правой панели открыта: действия, замечания и сноски рисует эта заметка. */
  rail: string;
  /** Открыть вкладку правой панели (и показать панель, если спрятана). */
  onRail: (tab: 'tools' | 'remarks' | 'foot') => void;
  /** Заметка хранилища: «📱 на телефон» — действующий режим, своя отметка, поставить. */
  /** mirror — на телефоне всё хранилище: выбирать остаётся только «с файлами» и «только на компьютере». */
  phone?: { mode: 'text' | 'files' | null; own?: 'text' | 'files' | 'off'; mirror?: boolean; set: (v: 'text' | 'files' | 'off' | null) => void };
  note: Note;
  focus?: PaneFocus;
  allNotes: Note[];
  /** Видна ли заметка в Базе и почему (src/lib/kb/scope.ts). */
  scope?: ScopeWhy;
  /** Эта заметка открыта, чтобы выделить в ней слова для ссылки из другой. */
  picking: boolean;
  /** Сразу начать запись голосом (★ с кнопки на микрофоне — новая заметка и запись). */
  autoRecord?: boolean;
  /** Ушли с заметки посреди диктовки: дораспознанное вставит окно в текст заметки. */
  onVoiceLeft: (voiceId: string, noteId: string) => void;
  /** Место в правой колонке для панели инструментов этой заметки (./desktop.css, .dk-tools). */
  toolsSlot?: HTMLElement | null;
  /** Открыть вложение (PDF, картинку…) во вкладке. */
  onOpenFile: (fileId: string, inNew: boolean) => void;
  /** Заметка из хранилища: файлы копируются в его `_файлы/`, в текст — `![[имя]]` (как в Obsidian). */
  vaultImport?: { files: () => Promise<string[]>; data: (f: File) => Promise<string[]> };
  onDelete: () => void;
}) {
  const kb = useKb()!;
  const [title, setTitle] = useState(note.title);
  const [body, setBody] = useState(note.body ?? '');
  const [tagInput, setTagInput] = useState('');
  const [propsOpen, setPropsOpen] = useState(false);
  // последнее сохранённое: пришло снаружи новое, а у нас нет несохранённого — берём новое
  const saved = useRef(note.body ?? '');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if ((note.body ?? '') !== saved.current && body === saved.current) {
      saved.current = note.body ?? '';
      setBody(note.body ?? '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.body]);
  useEffect(() => setTitle(note.title), [note.title]);

  /** Текст в базу; у заметки с версиями (быстрые) — и в текущую версию. */
  const withVersion = (clean: string) =>
    note.versions ? { body: clean, versions: { ...note.versions, [note.currentVersion ?? 'оригинал']: clean } } : { body: clean };
  // «не сохранено» видно под текстом, пока правка не ушла в файл или в облако
  const [dirty, setDirty] = useState(false);
  function save(text: string) {
    if (timer.current) clearTimeout(timer.current);
    setDirty(false);
    const clean = tidy(text);
    if (clean === saved.current) return;
    saved.current = clean;
    kb.updateNote(note.id, withVersion(clean));
  }
  function change(text: string) {
    setBody(text);
    setDirty(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => save(text), 700);
  }
  // ушли с заметки — несохранённое сохранить
  const bodyRef = useRef(body);
  bodyRef.current = body;
  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
        const clean = tidy(bodyRef.current);
        if (clean !== saved.current) kb.updateNote(note.id, withVersion(clean));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [note.id],
  );
  // перезагрузка, окно спрятали, программа выходит — сохранить сразу (./flush.ts)
  const titleRef = useRef(title);
  titleRef.current = title;
  const flushRef = useRef(() => {});
  flushRef.current = () => {
    if (titleRef.current.trim() !== (note.title ?? '').trim()) commitTitle();
    if (timer.current) save(bodyRef.current);
  };
  useEffect(() => onFlush(() => flushRef.current()), []);

  // --- голос: метка %%🎤:id%% на месте курсора, распознанное встаёт перед ней ---
  const editor = useRef<LiveEditorHandle | null>(null);
  // из md-редактора: режим Хемингуэя и просмотр рядом — для всех заметок, запоминаются
  const [hem, setHem] = useLocalStorage<boolean>('dk.hemingway', false);
  // вид: только правка, правка и просмотр рядом, только чтение; колонки можно поменять местами,
  // границу между ними — тянуть (двойной щелчок — поровну)
  const [view, setView] = useLocalStorage<'edit' | 'both' | 'read'>('dk.view', 'edit');
  const [swap, setSwap] = useLocalStorage<boolean>('dk.swap', false);
  const [ratio, setRatio] = useLocalStorage<number>('dk.ratio', 0.5);
  const work = useRef<HTMLDivElement>(null);
  const dragSplit = (e: React.PointerEvent) => {
    const box = work.current?.getBoundingClientRect();
    if (!box) return;
    e.preventDefault();
    const rtl = getComputedStyle(work.current!).direction === 'rtl';
    const move = (ev: PointerEvent) => {
      let r = (ev.clientX - box.left) / box.width;
      if (rtl) r = 1 - r;
      setRatio(Math.min(0.75, Math.max(0.25, Math.round(r * 200) / 200)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('dk-dragging');
    };
    document.body.classList.add('dk-dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const remarks = useMemo(() => parseRemarks(body), [body]);
  // показать место замечания: и в правке, и в просмотре (там — с подсветкой)
  const [jump, setJump] = useState<{ pos: number; n: number } | null>(null);
  const jumpSeq = useRef(0);
  const jumpTo = (pos: number) => {
    if (view !== 'read') editor.current?.goto(pos);
    setJump({ pos, n: ++jumpSeq.current });
  };
  const foots = useMemo(() => parseFootnotes(body), [body]);
  // обратный путь — из текста к карточке на панели «Замечания»: щелчок по номеру на плашке
  // замечания открывает панель на его карточке; курсор текста внутри замечания — подсвечивает её
  const [cur, setCur] = useState<{ key: string; n: number; show: boolean } | null>(null);
  const curSeq = useRef(0);
  const railRef = useRef(rail);
  railRef.current = rail;
  const edCol = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = edCol.current;
    if (!el) return undefined;
    const on = (e: Event) => {
      onRail('remarks');
      setCur({ key: `par-${(e as CustomEvent<number>).detail}`, n: ++curSeq.current, show: true });
    };
    el.addEventListener('kb-remark', on);
    return () => el.removeEventListener('kb-remark', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onCursor = (pos: number) => {
    if (railRef.current !== 'remarks') return;
    const r = parseRemarks(editor.current?.text() ?? '').find((x) => pos >= x.from && pos <= x.to);
    const key = r ? `${r.kind}-${r.n}` : '';
    setCur((c) => ((c?.key ?? '') === key ? c : key ? { key, n: ++curSeq.current, show: false } : null));
  };
  // вкладки «Ссылки» и «Комментарии»: ссылки — по тексту, как он сейчас набран; комментарии —
  // заметки роли «комментарий», привязанные к меткам этой заметки (место — по метке в тексте)
  const links = useMemo(() => (rail === 'links' ? findLinks(body) : []), [rail, body]);
  const commentRefs = useCommentRefs(note.id);
  const comments = useMemo(() => {
    if (rail !== 'comments') return [];
    const anchors = findAnchors(body);
    return commentRefs.map((ref) => ({ ref, pos: ref.anchor ? (anchors.get(ref.anchor)?.[0]?.start ?? anchors.get(ref.anchor.toLowerCase())?.[0]?.start) : undefined, frag: ref.anchor ? anchors.get(ref.anchor)?.map((p) => p.text).join(' … ') : ref.heading }));
  }, [rail, body, commentRefs]);
  // метки без комментария: нажали «Комментарий» и не написали (или на слова только ссылаются) —
  // их тоже показать, иначе пустую метку не найти и не снять
  const marks = useMemo(() => (rail === 'comments' ? marksWithoutComment(body, kb.index.incoming.get(note.id) ?? []) : []), [rail, body, kb.index, note.id]);
  // поиск и замена в тексте (Ctrl+F, Ctrl+H) — src/lib/kb/find.ts
  const [finder, setFinder] = useState<{ q: string; rep: string; cased: boolean; replace: boolean } | null>(null);
  const [found, setFound] = useState({ i: 0, n: 0 });
  const findInput = useRef<HTMLInputElement>(null);
  const repInput = useRef<HTMLInputElement>(null);
  const openFind = (replace: boolean) => {
    if (view === 'read') setView('both'); // искать — в правке
    const sel = editor.current?.selected() ?? '';
    const q = sel && !sel.includes('\n') ? sel : (finder?.q ?? '');
    setFinder({ q, rep: finder?.rep ?? '', cased: finder?.cased ?? false, replace });
    if (q) setFound(editor.current?.find(q, finder?.cased ?? false) ?? { i: 0, n: 0 });
    setTimeout(() => {
      const el = replace && q ? repInput.current : findInput.current;
      el?.focus();
      el?.select();
    }, 30);
  };
  const closeFind = () => {
    setFinder(null);
    editor.current?.findClear();
    editor.current?.focus();
  };
  const openFindRef = useRef(openFind);
  openFindRef.current = openFind;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!activeRef.current || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== 'f' && k !== 'h' && k !== 'а' && k !== 'р') return;
      e.preventDefault();
      e.stopPropagation();
      openFindRef.current(k === 'h' || k === 'р');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // вычитка с Claude (`zametki вычитка`): пока он правит файл — полоска и правка приостановлена;
  // после — его правки подсвечены, пока автор их не примет (src/lib/kb/blocks.ts, claudeChanges)
  const [review, setReview] = useState<ReviewState | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  useEffect(() => {
    setReview(null);
    setUnlocked(false);
    if (!filePath) return;
    let alive = true;
    const ask = () =>
      document.visibilityState === 'visible' &&
      void reviewApi.state(filePath).then((r) => {
        if (!alive || !r) return;
        setReview((old) => (old && old.lock === r.lock && old.before === r.before && old.after === r.after ? old : r));
      });
    const first = setTimeout(ask, 400);
    const t = setInterval(ask, 3000);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(t);
    };
  }, [filePath]);
  const locked = !!review?.lock && !unlocked;
  const fixes: BlocksDiff | null = useMemo(() => {
    if (!review?.before || !review.after || review.lock) return null;
    const d = claudeChanges(splitFrontmatter(review.before).body, splitFrontmatter(review.after).body, body);
    return d.now.some((b) => b.kind !== 'same') || d.removed.length ? d : null;
  }, [review, body]);
  const fixCount = fixesLeft(fixes);
  // всего за круг: запомнено на первом показе круга (принятое гаснет — «осталось» убывает, «всего» нет)
  const round = useMemo(() => (review?.after ? roundOf(review.after) : ''), [review?.after]);
  const total = useMemo(() => {
    if (!filePath || !round || !fixCount) return fixCount;
    try {
      const saved = JSON.parse(localStorage.getItem('dk.review-total') || '{}') as Totals;
      const r = roundTotal(saved, filePath, round, fixCount);
      if (r.saved !== saved) localStorage.setItem('dk.review-total', JSON.stringify(r.saved));
      return r.n;
    } catch {
      return fixCount;
    }
  }, [filePath, round, fixCount]);
  // ушли со статьи (другая заметка, вкладка закрыта) с нерешёнными правками — окно напомнит
  const leftRef = useRef({ n: 0, leave: onReviewLeave });
  leftRef.current = { n: fixCount, leave: onReviewLeave };
  useEffect(() => () => {
    if (leftRef.current.n > 0) leftRef.current.leave?.(leftRef.current.n);
  }, []);
  // «↓ К следующему»: ближайший неразобранный абзац (зелёный или «Claude убрал абзац») в просмотре
  const workRef = useRef<HTMLDivElement>(null);
  const lastNext = useRef<HTMLElement | null>(null);
  const [wantNext, setWantNext] = useState(0);
  const goNext = () => {
    if (view === 'edit') setView('both');
    setWantNext((n) => n + 1);
  };
  useEffect(() => {
    if (wantNext) lastNext.current = goNextFix(workRef.current, lastNext.current);
  }, [wantNext]);
  const acceptAll = () => {
    if (!filePath) return;
    void reviewApi.accept(filePath).then(() => setReview((r) => (r ? { ...r, before: null } : r)));
  };
  // принять одну правку: в снимке «до» этот абзац становится таким, как сейчас (blocks.ts,
  // acceptChange) — подсветка гаснет только у него и не возвращается после перезапуска;
  // принят последний — то же, что «Принять все правки»
  const acceptOne = (pick: FixPick) => {
    const was = review?.before;
    if (!filePath || !was || !review.after) return;
    const cur = splitFrontmatter(was).body;
    const next = acceptChange(cur, body, pick);
    if (next === null) return;
    const left = claudeChanges(next, splitFrontmatter(review.after).body, body);
    if (!left.now.some((b) => b.kind !== 'same') && !left.removed.length) return acceptAll();
    const before = was.slice(0, was.length - cur.length) + next;
    void reviewApi.keep(filePath, was, before).then((r) => {
      if (r.error) return setMsg(`Не принялось: ${r.error}`);
      setReview((old) => (old && old.before === was ? { ...old, before } : old));
    });
  };
  // замечание переносят к другому абзацу: следующий щелчок по блоку в просмотре — туда
  const [moving, setMoving] = useState<Remark | null>(null);
  const startMove = (r: Remark) => {
    if (view === 'edit') setView('both');
    setMoving(r);
  };
  useEffect(() => setMoving(null), [note.id]);
  // «Сдать автору» — только на странице вычитки в браузере: общее замечание `Автору · Сдано`
  // (remarks.ts, handIn); сдана ли — по его наличию. Не всё принято — переспрос (./HandIn.tsx).
  // У правил слоя ИИ (папка «Слои») сдавать нечего: их правка и так уходит автору
  const layer = native.isLayer(note.vault?.path);
  const canHandIn = native.web() && native.reviewOnly() && !!filePath && !layer;
  const handed = useMemo(() => remarks.some(handedIn), [remarks]);
  const [handing, setHanding] = useState(false);
  useEffect(() => setHanding(false), [note.id]);
  const startHandIn = () => (locked ? setMsg('ИИ сейчас правит статью — сдать можно, когда он закончит') : setHanding(true));
  const sendHandIn = (text: string) => {
    const e = editor.current;
    setHanding(false);
    if (!e) return setMsg('Не сдалось: текст ещё не загрузился — попробуйте ещё раз');
    e.apply(handIn(e.text(), text));
    setMsg('Сдано автору: он увидит знак у себя');
  };
  // кружок ✎ у абзаца в правке — под мышью
  // шапка заметки закреплена у верха страницы; когда текст уходит под неё — снизу черта
  const headRef = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const head = headRef.current;
    const page = head?.closest('.dk-page');
    if (!head || !page) return undefined;
    const on = () => setStuck(page.scrollTop > 0 && head.getBoundingClientRect().top - page.getBoundingClientRect().top < 1);
    on();
    page.addEventListener('scroll', on, { passive: true });
    return () => page.removeEventListener('scroll', on);
  }, []);
  const [voice, setVoice] = useState<{ id: string; state: string; seconds: number; level: number; waiting: number; mic: string } | null>(null);
  // с какого микрофона писать: mic — какой стоит в системе по умолчанию; выбор запоминается
  const [mic, setMic] = useLocalStorage<string>('dk.mic', 'mic');
  const [mics, setMics] = useState<Mics>({ default: '', list: [] });
  const loadMics = () => void native.mics().then(setMics);
  useEffect(loadMics, []);
  const micTitle = (name: string) =>
    name === 'mic'
      ? `по умолчанию — ${mics.list.find((m) => m.name === mics.default)?.title ?? '…'}`
      : (mics.list.find((m) => m.name === name)?.title ?? 'нет такого — по умолчанию');
  const pickMic = (name: string) => {
    setMic(name);
    if (voiceId.current) native.voice({ op: 'mic', mic: name });
  };
  const voiceId = useRef<string | null>(null);
  const [lang, setLang] = useLocalStorage<string>('dk.voiceLang', 'ru');
  const [msg, setMsg] = useState('');
  const mark = (id: string) => `%%🎤:${id}%%`;
  // идёт ли запись прямо сейчас — в ref: кнопка на микрофоне зовёт toggleVoice из подписки,
  // созданной при открытии заметки, и состояние из её замыкания было бы устаревшим
  // (02.11.2026 второе нажатие слало «продолжить» вместо «пауза»)
  const voiceState = useRef('');
  voiceState.current = voice?.state ?? '';
  function toggleVoice() {
    if (!native.available()) return setMsg('Голос — только в окне на компьютере');
    const v = voiceId.current;
    if (v) return native.voice({ op: voiceState.current === 'rec' ? 'pause' : 'resume' });
    const h = editor.current;
    if (!h) return;
    const id = Math.random().toString(36).slice(2, 8);
    h.insertAtCursor(mark(id));
    voiceId.current = id;
    setVoice({ id, state: 'rec', seconds: 0, level: 0, waiting: 0, mic: micTitle(mic) });
    setMsg('');
    native.voice({ op: 'start', id, lang, mic });
  }
  const toggleRef = useRef(toggleVoice);
  toggleRef.current = toggleVoice;
  const stopVoice = () => voiceId.current && native.voice({ op: 'stop' });
  useEffect(
    () =>
      native.onVoice((e: VoiceEvent) => {
        const id = voiceId.current;
        const h = editor.current;
        if (e.event === 'error') return setMsg(e.message);
        if (!id || !('id' in e) || e.id !== id) return;
        if (e.event === 'state') setVoice((v) => v && { ...v, state: e.state, seconds: e.seconds, level: e.level, waiting: e.waiting, mic: e.mic || v.mic });
        else if (e.event === 'text' && e.text && h) {
          const a = h.around(mark(id));
          const sp = a && a.before && !/[\s(«"'\u00a0]/.test(a.before) ? ' ' : '';
          if (!h.replaceText(mark(id), `${sp}${e.text} ${mark(id)}`)) h.insertAtCursor(`${sp}${e.text} `);
        } else if (e.event === 'done') {
          if (h && !h.replaceText(` ${mark(id)}`, '')) h.replaceText(mark(id), '');
          voiceId.current = null;
          setVoice(null);
        }
      }),
    [],
  );
  // ушли с заметки посреди диктовки — закончить; дораспознанное вставит окно (DesktopApp)
  useEffect(
    () => () => {
      const id = voiceId.current;
      if (id) {
        native.voice({ op: 'stop' });
        onVoiceLeft(id, note.id);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [note.id],
  );
  // ★ с кнопки на микрофоне: новая заметка — и сразу запись; повторное нажатие — пауза
  useEffect(() => {
    if (autoRecord) setTimeout(() => toggleRef.current(), 150);
    const onRecord = () => activeRef.current && toggleRef.current();
    window.addEventListener('dk-record', onRecord);
    return () => window.removeEventListener('dk-record', onRecord);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Claude: очистить, связно, перевести — новая версия текста, как в быстрых заметках ---
  const [busy, setBusy] = useState('');
  async function claude(kind: 'clean' | 'connect' | 'translate', label: string, to?: string) {
    const text = tidy(body);
    if (!text.trim()) return setMsg('Пустая заметка — нечего обрабатывать');
    setBusy(label);
    setMsg('');
    const res = await native.process(kind, text, { lang: note.lang ?? 'ru', to });
    setBusy('');
    if (!res.trim()) return setMsg('Claude не ответил — попробуйте ещё раз');
    const name = kind === 'clean' ? 'очищено' : kind === 'connect' ? 'связно' : `перевод-${to}`;
    const versions = { ...(note.versions ?? {}), [note.currentVersion ?? 'оригинал']: text, [name]: res };
    if (timer.current) clearTimeout(timer.current);
    saved.current = res;
    setBody(res);
    kb.updateNote(note.id, { body: res, versions, currentVersion: name });
  }
  function pickVersion(name: string) {
    if (!note.versions?.[name] && note.versions?.[name] !== '') return;
    const text = tidy(body);
    const versions = { ...note.versions, [note.currentVersion ?? 'оригинал']: text };
    if (timer.current) clearTimeout(timer.current);
    saved.current = versions[name];
    setBody(versions[name]);
    kb.updateNote(note.id, { body: versions[name], versions, currentVersion: name });
  }
  const versionNames = Object.keys(note.versions ?? {});

  // --- вложения: 📎 и перетаскивание файлов в заметку (окно кладёт их в хранилище) ---
  const [uploading, setUploading] = useState(false);
  const noteNow = useRef(note);
  noteNow.current = note;
  async function attach(p: Promise<{ attachments: NonNullable<Note['attachments']>; errors: string[] }>) {
    setUploading(true);
    const r = await p;
    setUploading(false);
    if (r.attachments.length) {
      const was = kb.index.byId.get(noteNow.current.id)?.attachments ?? noteNow.current.attachments ?? [];
      kb.updateNote(noteNow.current.id, { attachments: [...was, ...r.attachments] });
    }
    setMsg(r.errors.length ? `Не прикрепилось: ${r.errors.join('; ')}` : '');
  }
  /** Хранилище: скопировать файлы и вставить `![[имя]]` у курсора. */
  async function embedFiles(p: Promise<string[]>) {
    setUploading(true);
    try {
      const paths = await p;
      const text = paths.map((x) => `![[${x.slice(x.lastIndexOf('/') + 1)}]]`).join('\n');
      if (text) editor.current?.insertAtCursor(text + '\n');
      setMsg('');
    } catch (e) {
      setMsg(`Не прикрепилось: ${(e as Error).message}`);
    } finally {
      setUploading(false);
    }
  }
  const [dropping, setDropping] = useState(false);
  // ловим раньше редактора (capture): CodeMirror сам читает брошенный файл как текст и вставил
  // бы PDF мусором в заметку
  const onDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer.files.length) return; // перетаскивают текст или заметку — не наше
    e.preventDefault();
    e.stopPropagation();
    setDropping(false);
    // большой файл через канал не гоним: страница читает его целиком в память и падает
    // (02.11.2026 большой PDF уронил её в белый экран). Большие — 📎 «только на компьютере».
    const big = [...e.dataTransfer.files].filter((f) => f.size > DROP_LIMIT);
    if (big.length) setMsg(`Слишком большой для перетаскивания (${big.map((f) => f.name).join(', ')}) — прикрепите кнопкой 📎`);
    for (const f of e.dataTransfer.files) {
      if (f.size > DROP_LIMIT) continue;
      if (vaultImport) void embedFiles(vaultImport.data(f));
      else void attach(native.attachFile(f));
    }
  };

  // --- меню по правой кнопке в тексте (./Menu.tsx) ---
  const menu = useMenu();
  function textMenu(e: React.MouseEvent) {
    const h = editor.current;
    if (!h) return;
    // орфография: слово под мышью с ошибкой — сверху варианты и «в свой словарь» (ответ окна — мс)
    const word = !h.selected() && !locked ? h.wordAt(e.clientX, e.clientY) : null;
    if (word && native.available() && /[а-яё]/i.test(word.text)) {
      e.preventDefault();
      e.stopPropagation();
      const at = { clientX: e.clientX, clientY: e.clientY, target: e.target, preventDefault() {}, stopPropagation() {} } as unknown as React.MouseEvent;
      void native.spell(word.text).then((r) => textMenuItems(at, r.ok ? null : { ...word, suggest: r.suggest ?? [] }));
      return;
    }
    textMenuItems(e, null);
  }

  function textMenuItems(e: React.MouseEvent, wrong: { from: number; to: number; text: string; suggest: string[] } | null) {
    const h = editor.current;
    if (!h) return;
    const sel = h.selected();
    const link = (e.target as HTMLElement).closest<HTMLElement>('.kb-link');
    const words = (a: Parameters<typeof h.run>[0]) => () => h.run(a);
    const items: MenuItem[] = [];
    if (wrong) {
      for (const s of wrong.suggest.slice(0, 6)) items.push({ label: s, icon: '✓', run: () => h.apply({ from: wrong.from, to: wrong.to, insert: s }, wrong.from + s.length) });
      if (!wrong.suggest.length) items.push({ label: 'Вариантов нет', icon: '·', disabled: true, run: () => {} });
      items.push({ label: `Добавить «${wrong.text}» в свой словарь`, icon: '📖', run: () => (native.spellAdd(wrong.text), setMsg(`«${wrong.text}» — в своём словаре; подчёркивание сойдёт после перезапуска программы`)) }, 'sep');
    }
    if (link) {
      const { target, anchor, heading } = link.dataset;
      items.push({ label: 'Открыть ссылку', icon: '↗', run: () => kb.open(target ? { name: target, anchor, heading } : { id: note.id, anchor, heading }) }, 'sep');
    }
    items.push(
      { label: 'Вырезать', icon: '✂', keys: 'Ctrl+X', run: () => document.execCommand('cut'), disabled: !sel },
      { label: 'Копировать', icon: '⧉', keys: 'Ctrl+C', run: () => document.execCommand('copy'), disabled: !sel },
      {
        label: 'Вставить',
        icon: '📋',
        keys: 'Ctrl+V',
        run: () =>
          void navigator.clipboard
            ?.readText()
            .then((t) => t && h.replaceSelection(() => t))
            .catch(() => setMsg('Вставить из меню не дали — нажмите Ctrl+V')),
      },
      'sep',
      { label: phraseOf(sel) ? 'Замечание к выделенным словам' : 'Замечание к абзацу', icon: '✎', keys: 'Ctrl+Alt+M', run: () => h.remark() },
      'sep',
    );
    if (sel) {
      items.push(
        { label: 'Жирный', icon: 'Ж', keys: 'Ctrl+B', run: () => h.wrap('**') },
        { label: 'Курсив', icon: 'К', keys: 'Ctrl+I', run: () => h.wrap('*') },
        { label: 'Маркер', icon: 'М', run: () => h.wrap('==') },
        'sep',
      );
      if (!native.reviewOnly()) // вычитка в браузере: без меток, комментариев базы и наборов
        items.push(
          { label: 'Сослаться этими словами…', icon: '🔗', run: words('link') },
          { label: 'Метка на слова', icon: '⚓', run: words('anchor') },
          { label: 'Комментарий к словам…', icon: '💬', run: words('comment') },
          { label: 'В набор…', icon: '📚', run: words('set') },
          { label: 'Снять метку', icon: '✕', run: words('unanchor') },
          'sep',
        );
    }
    if (!native.reviewOnly()) items.push({ label: 'Вставить ссылку [[…]]', icon: '[[', run: () => h.startLink() });
    if (native.available()) items.push({ label: voiceId.current ? 'Пауза / дальше' : 'Диктовать сюда', icon: '🎤', keys: 'Ctrl+Пробел', run: toggleVoice });
    menu(e, items);
  }

  function commitTitle() {
    // пустое так и остаётся пустым: «Без названия» в базе мешало бы ссылкам и поиску
    const t = title.trim();
    if (t === (note.title ?? '').trim()) return setTitle(note.title);
    // ссылки на старое название переписать до сохранения: указатель ещё знает его
    // стёрли название — ссылки на заметку не трогаем: на пустое имя сослаться нельзя
    if (t && note.title) kb.renamed(note.id, note.title, t);
    kb.updateNote(note.id, { title: t });
    if (t && note.type === 'tag') kb.renameTag(note.title, t);
  }

  const tags = useMemo(() => note.tags ?? [], [note.tags]);
  const textTags = (kb.index.noteTags.get(note.id) ?? []).filter((t) => !tags.some((x) => x.toLowerCase() === t.toLowerCase()));
  function addTag(raw: string) {
    const t = raw.trim().replace(/^#/, '').replace(/\s+/g, '-');
    setTagInput('');
    if (!t || tags.some((x) => x.toLowerCase() === t.toLowerCase())) return;
    const c = checkNewTag(kb.index, tagCards(allNotes), t);
    if (!c.exists) {
      const hint = c.similar.length ? `\nПохожие: ${c.similar.join(', ')}` : '';
      if (!confirm(`Тега «${t}» ещё нет — завести новый?${hint}`)) return;
    }
    kb.updateNote(note.id, { tags: [...tags, t] });
  }

  const fields = useMemo(
    () => fieldsOf(schemas(kb.index.byId.values()), kb.index.noteTags.get(note.id) ?? tags),
    [kb.index, note.id, tags],
  );
  const setProps = (p: Record<string, unknown>) => kb.updateNote(note.id, { props: p });
  const type = note.type ?? 'note';

  // куда поставить курсор: к метке или заголовку, по которым перешли
  const cursorAt = useMemo(() => {
    const parsed = kb.index.parsed.get(note.id);
    if (focus?.anchor) return parsed?.anchors.get(focus.anchor)?.[0]?.start ?? parsed?.anchors.get(focus.anchor.toLowerCase())?.[0]?.start;
    if (focus?.heading) return parsed?.headings.find((h) => h.text.toLowerCase() === focus.heading!.toLowerCase())?.start;
    return undefined;
    // только при открытии
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id, focus]);

  return (
    <div
      className={`dk-note ${dropping ? 'dk-dropping' : ''} ${view === 'both' ? 'wide' : ''}`}
      dir="auto"
      onDragOverCapture={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        setDropping(true);
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDropping(false)}
      onDropCapture={onDrop}
    >
      <div className={`dk-note-head ${stuck ? 'stuck' : ''}`} ref={headRef}>
        {!native.reviewOnly() && ( // вычитка в браузере: роль, иконка и прочие свойства заметки не правятся
          <>
        <select
          className="dk-type"
          value={type}
          title="Роль заметки"
          onChange={(e) => kb.updateNote(note.id, { type: e.target.value as NoteType })}
        >
          {(Object.keys(TYPE_LABELS) as NoteType[]).map((t) => (
            <option key={t} value={t}>
              {TYPE_LABELS[t]}
            </option>
          ))}
        </select>
        <button
          className="dk-icon"
          title="Иконка заметки — видна в дереве и во вкладке"
          onClick={(e) =>
            menu(e, [
              ...['📕', '📗', '📘', '📜', '📖', '🕌', '📿', '⭐', '💡', '❗', '❓', '🔖', '🧩', '📝'].map((i) => ({
                label: i,
                icon: i,
                run: () => kb.updateNote(note.id, { props: { ...(note.props ?? {}), icon: i } }),
              })),
              'sep' as const,
              {
                label: 'Своя…',
                icon: '✏️',
                run: () => {
                  const i = prompt('Иконка (любой значок)', String(note.props?.icon ?? ''))?.trim();
                  if (i) kb.updateNote(note.id, { props: { ...(note.props ?? {}), icon: i } });
                },
              },
              {
                label: 'Без иконки',
                icon: '✕',
                disabled: !note.props?.icon,
                run: () => {
                  const { icon: _i, ...rest } = note.props ?? {};
                  void _i;
                  kb.updateNote(note.id, { props: rest });
                },
              },
            ])
          }
        >
          {String(note.props?.icon ?? '') || '🙂'}
        </button>
          </>
        )}
        {phone && !native.web() && (
          <button
            className={`dk-icon ${phone.mode ? 'on' : ''}`}
            title={
              phone.mode
                ? `На телефоне — ${phone.mode === 'files' ? 'текст и файлы' : 'только текст'}${phone.own || phone.mirror ? '' : ' (как у папки)'}`
                : phone.mirror
                  ? 'Только на компьютере — на телефоне её нет'
                  : 'Не на телефоне'
            }
            onClick={(e) =>
              menu(
                e,
                phone.mirror
                  ? [
                      { label: `На телефоне — текст${phone.mode === 'text' ? ' ✓' : ''}`, icon: '📱', run: () => phone.set(null) },
                      { label: `На телефоне — вместе с файлами${phone.mode === 'files' ? ' ✓' : ''}`, icon: '📎', run: () => phone.set('files') },
                      { label: `Только на компьютере${!phone.mode ? ' ✓' : ''}`, icon: '💻', run: () => phone.set('off') },
                    ]
                  : [
                      { label: `📱 На телефон — только текст${phone.own === 'text' ? ' ✓' : ''}`, icon: '📱', run: () => phone.set('text') },
                      { label: `📱 На телефон — текст и файлы${phone.own === 'files' ? ' ✓' : ''}`, icon: '📎', run: () => phone.set('files') },
                      { label: `Не на телефон${phone.own === 'off' ? ' ✓' : ''}`, icon: '🚫', run: () => phone.set('off') },
                      { label: `Как у папки${!phone.own ? ' ✓' : ''}`, icon: '↺', run: () => phone.set(null) },
                    ],
              )
            }
          >
            {phone.mode === 'files' ? '📱📎' : phone.mode ? '📱' : phone.mirror ? '💻' : '📵'}
          </button>
        )}
        {scope && !scope.shown && (
          <span className="dk-hidden-note small" title="В списке, поиске и тегах Базы её не видно">
            служебная{scope.why !== 'отметка' ? ` · ${scope.why}` : ''}
          </span>
        )}
        <span className="dk-spacer" />
        {fixes && (
          // счётчик вычитки и в закреплённой шапке: плашка сверху уезжает при чтении
          <button className="dk-review-chip" title={`Правки Claude: осталось решить ${fixCount} из ${Math.max(total, fixCount)}. Щелчок — к следующей`} onClick={goNext}>
            ✓ {fixCount} ↓
          </button>
        )}
        {layer && (
          <span className="dk-layer-chip small" title="Правила слоя: по ним работает ИИ. Поправите — правка уйдёт автору">
            правила для ИИ
          </span>
        )}
        {canHandIn && (
          <button
            className={`dk-hand-chip ${handed ? 'done' : ''}`}
            title={handed ? 'Статья сдана автору. Щелчок — сдать ещё раз' : 'Закончили все слои и всё приняли — автор получит знак, что статья готова к его проверке'}
            onClick={startHandIn}
          >
            {handed ? '✓ Сдано автору' : '📤 Сдать автору'}
          </button>
        )}
        <div className="dk-viewbar" role="group" aria-label="Вид заметки">
          <div className="dk-view-seg">
            <button className={view === 'edit' ? 'on' : ''} title="Только правка" onClick={() => setView('edit')}>
              ✏
            </button>
            <button className={view === 'both' ? 'on' : ''} title="Правка и просмотр рядом" onClick={() => setView('both')}>
              ◫
            </button>
            <button className={view === 'read' ? 'on' : ''} title="Только чтение — с кружками ✎ для замечаний" onClick={() => setView('read')}>
              📖
            </button>
          </div>
          {view === 'both' && (
            <button className="dk-icon" title="Поменять колонки местами" onClick={() => setSwap(!swap)}>
              ⇄
            </button>
          )}
          {!native.reviewOnly() && (
          <button
            className={`dk-icon ${hem ? 'on hem' : ''}`}
            title={hem ? 'Режим Хемингуэя включён: стирать нельзя. Нажмите, чтобы выключить' : 'Режим Хемингуэя: стирать написанное нельзя — пиши вперёд, правь потом'}
            onClick={() => setHem(!hem)}
          >
            ✒
          </button>
          )}
          <button
            className={`dk-remark-chip ${remarks.length ? 'has' : ''} ${remarks.some((r) => r.status === 'done' || r.status === 'ask' || r.status === 'no') ? 'answered' : ''}`}
            title={
              remarks.some((r) => r.status !== 'open')
                ? 'Есть ответы Claude на замечания — открыть вкладку справа'
                : 'Замечания к тексту — открыть вкладку справа'
            }
            onClick={() => onRail('remarks')}
          >
            ✎ {remarks.length || ''}
          </button>
          <span className="dk-vsep" />
        </div>
        {!native.reviewOnly() && ( // вычитка в браузере: ни свойств, ни удаления
          <>
        {/* «служебное» — деление notedocal; в браузере его переключателя нет, спрятанное не вернуть */}
        {scope?.why === 'отметка' && !native.web() && (
          <button
            className="dk-icon"
            title="Вернуть как по правилам (по роли и папке)"
            onClick={() => kb.updateNote(note.id, { inBase: undefined })}
          >
            ↺
          </button>
        )}
        {!native.web() && (
        <button
          className={`dk-icon ${scope && !scope.shown ? '' : 'on'}`}
          title={scope && !scope.shown ? 'Показывать в Базе' : 'Спрятать из Базы (останется в notedocal, ссылки работают)'}
          onClick={() => kb.updateNote(note.id, { inBase: !(scope?.shown ?? true) })}
        >
          {scope && !scope.shown ? '🙈' : '👁'}
        </button>
        )}
        <button className={`dk-icon ${propsOpen ? 'on' : ''}`} title="Свойства" onClick={() => setPropsOpen((v) => !v)}>
          ⚙
        </button>
        <button
          className="dk-icon"
          title="Удалить заметку"
          onClick={() => confirm(`Удалить «${note.title || 'Без названия'}»?`) && onDelete()}
        >
          🗑
        </button>
          </>
        )}
      </div>

      <input
        className="dk-title"
        readOnly={native.reviewOnly()} // вычитка в браузере: заметку не переименовывают
        value={title}
        placeholder="Название"
        dir="auto"
        onChange={(e) => setTitle(e.target.value)}
        onBlur={commitTitle}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return; // клавиатура телефона ещё набирает слово
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
        }}
      />

      {!native.reviewOnly() && (
      <div className="dk-tags">
        {tags.map((t) => (
          <span key={t} className="kb-tag">
            <button className="kb-tag-btn dk-tag-name" onClick={() => kb.openTag(t)} title="Заметки с этим тегом">
              #{t}
            </button>
            <button className="tag-x" title="Убрать тег" onClick={() => kb.updateNote(note.id, { tags: tags.filter((x) => x !== t) })}>
              ×
            </button>
          </span>
        ))}
        {textTags.map((t) => (
          <button key={t} className="kb-tag kb-tag-btn" title="Тег из текста" onClick={() => kb.openTag(t)}>
            #{t}
          </button>
        ))}
        <input
          className="dk-tag-input"
          list="dk-tag-names"
          placeholder="+ тег"
          value={tagInput}
          onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return; // клавиатура телефона ещё набирает слово
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              addTag(tagInput);
            }
          }}
          onBlur={() => tagInput.trim() && addTag(tagInput)}
        />
        <datalist id="dk-tag-names">
          {[...kb.index.tagNames.values()].map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
      </div>
      )}

      {/* вложения: 📎 — выбрать файлы, или перетащить их в заметку */}
      {((note.attachments ?? []).length > 0 || native.available()) && (
        <div className="dk-files">
          {(note.attachments ?? []).map((a) => (
            <button
              key={a.id}
              className="dk-file-chip"
              title={`${a.name} — открыть здесь (Ctrl+щелчок — в новой вкладке)`}
              onClick={(e) => onOpenFile(a.id, e.ctrlKey || e.metaKey)}
              onAuxClick={(e) => e.button === 1 && onOpenFile(a.id, true)}
              onContextMenu={(e) =>
                menu(e, [
                  { label: 'Открыть', icon: fileIcon(a), run: () => onOpenFile(a.id, false) },
                  { label: 'Открыть в новой вкладке', icon: '⧉', run: () => onOpenFile(a.id, true) },
                  a.local
                    ? { label: 'Показать в папке', icon: '📂', run: () => native.reveal(a.path) }
                    : {
                        label: 'Скачать в «Загрузки»',
                        icon: '⤓',
                        run: () => {
                          const l = document.createElement('a');
                          l.href = a.url;
                          l.download = a.name;
                          l.click();
                        },
                      },
                  'sep',
                  {
                    label: 'Убрать из заметки',
                    icon: '✕',
                    danger: true,
                    run: () => {
                      if (!confirm(a.local ? `Убрать «${a.name}» из заметки? Сам файл на диске останется.` : `Убрать «${a.name}» из заметки и стереть из облака?`)) return;
                      const was = kb.index.byId.get(note.id)?.attachments ?? note.attachments ?? [];
                      kb.updateNote(note.id, { attachments: was.filter((x) => x.id !== a.id) });
                      if (!a.local && a.path) sendBridge({ op: 'rmfile', path: a.path });
                    },
                  },
                ])
              }
              dir="auto"
            >
              {fileIcon(a)} {a.name}
              {a.local && <span className="dk-local" title="Только на этом компьютере"> 💻</span>}
            </button>
          ))}
          {native.available() && (
            <button
              className="dk-file-chip dk-file-add"
              title="Прикрепить файлы: в облако (видно на телефоне) или только на этом компьютере (для больших)"
              onClick={(e) =>
                // заметка хранилища: файл — в его папку `_файлы/`; облачная — выбор, куда
                vaultImport
                  ? void embedFiles(vaultImport.files())
                  : menu(e, [
                      { label: 'В облако — видно и на телефоне', icon: '☁', run: () => attach(native.attach()) },
                      { label: 'Только на этом компьютере — для больших', icon: '💻', run: () => attach(native.attachLocal()) },
                    ])
              }
            >
              {uploading ? 'загружаю…' : '📎 Прикрепить'}
            </button>
          )}
        </div>
      )}

      {propsOpen ? (
        <>
          {type === 'schema' && <SchemaEditor props={note.props ?? {}} setProps={setProps} />}
          {type === 'view' && <ViewEditor props={note.props ?? {}} setProps={setProps} />}
          <PropsEditor
            key={`${note.id}-${type}-${fields.length}`}
            props={note.props ?? {}}
            setProps={setProps}
            fields={fields}
            hidden={OWN_KEYS[type] ?? []}
            titles={allNotes.map((n) => n.title).filter(Boolean)}
          />
        </>
      ) : (
        type !== 'schema' && type !== 'view' && <PropsView note={note} />
      )}
      {type === 'schema' && <SchemaView note={note} />}
      {type === 'view' && <ViewResult note={note} />}

      {msg && <div className="dk-msg small">{msg}</div>}
      {handing && createPortal(<HandInBox left={handInLeft(remarks, fixCount)} again={handed} onSend={sendHandIn} onClose={() => setHanding(false)} />, document.body)}
      {picking && <div className="kb-picking">✋ Выделите слова, на которые будет ссылка, и нажмите «🎯 Сюда»</div>}

      {review?.lock && (
        <div className="dk-review-bar lock">
          <span>⏳ Claude сейчас правит эту статью. Правка приостановлена, чтобы не затереть друг друга, — текст обновится сам.</span>
          {!unlocked && (
            <button className="link-btn" title="Править можно, но ваша и его правка могут затереть друг друга" onClick={() => setUnlocked(true)}>
              Всё равно править
            </button>
          )}
        </div>
      )}
      {fixes && (
        <div className="dk-review-bar fresh">
          <span>
            ✓ Claude поправил статью —{' '}
            <button className="link-btn dk-review-left" title="Прокрутить к следующему абзацу, по которому ещё нет решения" onClick={goNext}>
              осталось решить: {fixCount} из {Math.max(total, fixCount)}
            </button>
            . Они подсвечены зелёным{view === 'edit' ? ' в просмотре (◫ или 📖)' : ''}: {reviewApi.canKeep() ? '«✓ Принять», ' : ''}«как было» и «вернуть» — у каждого абзаца; решённое гаснет.
          </span>
          <button className="link-btn" title="Прокрутить к следующему абзацу, по которому ещё нет решения" onClick={goNext}>
            ↓ К следующему
          </button>
          <button className="link-btn" title="Правки устраивают — убрать подсветку" onClick={acceptAll}>
            Принять все правки
          </button>
        </div>
      )}
      {finder && (
        <div className="dk-find" onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), closeFind())}>
          <input
            ref={findInput}
            className="dk-find-q"
            placeholder="Найти в тексте"
            dir="auto"
            value={finder.q}
            onChange={(e) => {
              setFinder({ ...finder, q: e.target.value });
              setFound(editor.current?.find(e.target.value, finder.cased) ?? { i: 0, n: 0 });
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return; // клавиатура телефона ещё набирает слово
              if (e.key === 'Enter') {
                e.preventDefault();
                setFound(editor.current?.findStep(e.shiftKey ? -1 : 1) ?? found);
              }
            }}
          />
          <span className={`dk-find-n ${finder.q && !found.n ? 'none' : ''}`}>{finder.q ? (found.n ? `${found.i} из ${found.n}` : 'нет') : ''}</span>
          <button title="Предыдущее (Shift+Enter)" onClick={() => setFound(editor.current?.findStep(-1) ?? found)}>
            ↑
          </button>
          <button title="Следующее (Enter)" onClick={() => setFound(editor.current?.findStep(1) ?? found)}>
            ↓
          </button>
          <button
            className={finder.cased ? 'on' : ''}
            title="Учитывать регистр"
            onClick={() => {
              setFinder({ ...finder, cased: !finder.cased });
              setFound(editor.current?.find(finder.q, !finder.cased) ?? found);
            }}
          >
            Аа
          </button>
          <button className={finder.replace ? 'on' : ''} title="Замена (Ctrl+H)" onClick={() => setFinder({ ...finder, replace: !finder.replace })}>
            ⇆
          </button>
          {finder.replace && (
            <>
              <span className="dk-vsep" />
              <input
                ref={repInput}
                className="dk-find-q"
                placeholder="Заменить на"
                dir="auto"
                value={finder.rep}
                onChange={(e) => setFinder({ ...finder, rep: e.target.value })}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return; // клавиатура телефона ещё набирает слово
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    setFound(editor.current?.replaceOne(finder.rep) ?? found);
                  }
                }}
              />
              <button disabled={!found.n} title="Заменить текущее (Enter в поле замены)" onClick={() => setFound(editor.current?.replaceOne(finder.rep) ?? found)}>
                Заменить
              </button>
              <button
                disabled={!found.n}
                title="Заменить все совпадения; Ctrl+Z в тексте вернёт разом"
                onClick={() => {
                  const n = editor.current?.replaceAll(finder.rep) ?? 0;
                  setFound(editor.current?.find(finder.q, finder.cased) ?? { i: 0, n: 0 });
                  setMsg(`Заменено: ${n}`);
                }}
              >
                Все
              </button>
            </>
          )}
          <span className="dk-spacer" />
          <button title="Закрыть (Esc)" onClick={closeFind}>
            ✕
          </button>
        </div>
      )}
      <div
        ref={workRef}
        className={`dk-work ${view} ${swap ? 'swap' : ''}`}
        style={view === 'both' ? ({ '--dk-ratio': String(ratio) } as React.CSSProperties) : undefined}
      >
      {/* значки ✎ справа от текста — полоса редактора (src/lib/kb/remarkGutter.ts) */}
      <div className="dk-edit-col" ref={edCol} onContextMenu={textMenu}>
      <LiveEditor
        key={note.id}
        hemingway={hem}
        locked={locked}
        review
        onCursor={onCursor}
        value={body}
        onChange={change}
        onCommit={save}
        noteId={note.id}
        noteTitle={note.title}
        placeholder="Текст заметки… [[ — ссылка, # — тег"
        autoFocus={cursorAt !== undefined || !body}
        cursorAt={cursorAt}
        voice={false}
        handle={editor}
        className="dk-editor"
        keys={[
          {
            key: 'Ctrl-Space',
            run: () => {
              toggleVoice();
              return true;
            },
          },
          {
            key: 'Mod-s',
            run: (v) => {
              save(v.state.doc.toString());
              return true;
            },
          },
          // абзац под курсором — выше или ниже, вместе со своими замечаниями
          ...([-1, 1] as const).map((dir) => ({
            key: dir < 0 ? 'Alt-ArrowUp' : 'Alt-ArrowDown',
            run: (v: { state: { doc: { toString: () => string }; selection: { main: { head: number } } }; dispatch: (tr: object) => void }) => {
              const m = shiftUnit(v.state.doc.toString(), v.state.selection.main.head, dir);
              if (m) v.dispatch({ changes: m.changes, selection: { anchor: m.cursor }, scrollIntoView: true, userEvent: 'move.line' });
              return true;
            },
          })),
        ]}
      />
      </div>
      {view === 'both' && (
        <div
          className="dk-divider"
          title="Потяните, чтобы изменить ширину колонок; двойной щелчок — поровну"
          onPointerDown={dragSplit}
          onDoubleClick={() => setRatio(0.5)}
        />
      )}
      {view !== 'edit' && (
        <Preview
          body={body}
          noteId={note.id}
          index={kb.index}
          remarks={remarks}
          onApply={(c: Change | Change[]) => (locked ? setMsg('Claude сейчас правит статью — подождите, пока закончит') : editor.current?.apply(c))}
          fixes={fixes}
          authorNotes={native.reviewOnly()}
          onAcceptFix={reviewApi.canKeep() ? acceptOne : undefined}
          moving={moving}
          onMoveStart={startMove}
          onMoveEnd={() => setMoving(null)}
          onOpenLink={({ target, anchor, heading }) => kb.open(target ? { name: target, anchor, heading } : { id: note.id, anchor, heading })}
          onJumpEdit={view === 'both' ? (pos) => editor.current?.goto(pos) : undefined}
          jump={jump}
        />
      )}
      </div>
      <div className="dk-stat muted small">
        {body.length.toLocaleString('ru')} знаков · {(body.match(/[\p{L}\p{N}]+/gu)?.length ?? 0).toLocaleString('ru')} слов
        {remarks.length ? ` · замечаний: ${remarks.length}` : ''}
        {hem ? ' · ✒ режим Хемингуэя' : ''}
        <span className={`dk-saved ${dirty ? 'dirty' : ''}`}>{dirty ? '● сохраняю…' : '✓ сохранено'}</span>
      </div>
      {/* где эта заметка лежит: файл на диске (хранилище или открытый с диска) или облако */}
      <div className="dk-where muted small">
        {filePath ? (
          <>
            <span className="dk-where-path" title={`${filePath}\nПравки сохраняются в этот файл`} dir="ltr">
              📁 {filePath.replace(/^\/home\/[^/]+/, '~')}
            </span>
            <button
              className="link-btn"
              title="Скопировать полный путь файла"
              onClick={() =>
                void navigator.clipboard
                  .writeText(filePath)
                  .then(() => setMsg('Путь скопирован'))
                  .catch(() => setMsg('Скопировать не дали'))
              }
            >
              копировать путь
            </button>
            {!native.web() && ( // в браузере проводника нет
              <button className="link-btn" title="Открыть проводник на этом файле" onClick={() => extApi.reveal(filePath)}>
                показать в папке
              </button>
            )}
          </>
        ) : (
          <span>☁ заметка в облаке notedocal — отдельного файла на диске нет</span>
        )}
      </div>
      {toolsSlot &&
        createPortal(
          <Tools
            editor={editor}
            voice={voice}
            toggleVoice={toggleVoice}
            stopVoice={stopVoice}
            mic={mic}
            mics={mics}
            micTitle={micTitle}
            loadMics={loadMics}
            pickMic={pickMic}
            lang={lang}
            setLang={setLang}
            busy={busy}
            claude={claude}
            versions={versionNames}
            version={note.currentVersion ?? 'оригинал'}
            pickVersion={pickVersion}
            setMsg={setMsg}
            remarks={remarks}
            jumpTo={jumpTo}
            canCursor={view !== 'read'}
            tab={rail}
            onMove={startMove}
            foots={foots}
            onRail={onRail}
            openFind={openFind}
            cur={cur}
            links={links}
            comments={comments}
            marks={marks}
            noteId={note.id}
            variants={variants}
          />,
          toolsSlot,
        )}
    </div>
  );
}

/** Выбор микрофона. Видно, с какого пишем сейчас; список обновляется при каждом открытии. */
function MicSelect({
  value,
  mics,
  title,
  current,
  onFocus,
  onChange,
}: {
  value: string;
  mics: Mics;
  title: (name: string) => string;
  /** Запись идёт: как называется микрофон, с которого пишет окно. */
  current?: string;
  onFocus: () => void;
  onChange: (name: string) => void;
}) {
  return (
    <select
      className="dk-mic"
      value={value}
      title={current ? `Пишу с: ${current}` : `Микрофон: ${title(value)}`}
      onFocus={onFocus}
      onMouseDown={onFocus}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="mic">🎙 {title('mic')}</option>
      {mics.list.map((m) => (
        <option key={m.name} value={m.name}>
          {m.name === 'monitor' ? m.title : `🎙 ${m.title}`}
        </option>
      ))}
      {value !== 'mic' && !mics.list.some((m) => m.name === value) && <option value={value}>🎙 {title(value)}</option>}
    </select>
  );
}

const LANGS: [string, string][] = [
  ['ru', 'рус'],
  ['ar', 'араб'],
  ['ar-dia', 'диалект'],
  ['en', 'англ'],
];

/** Больше — перетаскиванием не прикрепляем: файл идёт через канал целиком в памяти. */
const DROP_LIMIT = 20 * 1024 * 1024;

const keep = (e: React.MouseEvent) => e.preventDefault();

/** Что уходит в базу: без пустых меток и пустых замечаний (их оставляют, когда передумали). */
const tidy = (text: string) => dropEmptyRemarks(dropEmptyAnchors(text));


/** Кнопка панели: не отнимает фокус у текста — выделение в редакторе остаётся. Отдельным
 *  компонентом, а не внутри Tools: панель перерисовывается 5 раз в секунду во время записи,
 *  и кнопка, объявленная внутри, пересоздавалась бы между нажатием и отпусканием. */
function B({ t, title, on, wide, active }: { t: React.ReactNode; title: string; on: () => void; wide?: boolean; active?: boolean }) {
  return (
    <button className={`dk-tool ${wide ? 'wide' : ''} ${active ? 'on' : ''}`} title={title} onMouseDown={keep} onClick={on}>
      {t}
    </button>
  );
}

/** Блок панели инструментов: заголовок сворачивает; что свёрнуто — запоминается. */
function Block({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  const [shut, setShut] = useLocalStorage<boolean>(`dk.tools.${id}`, false);
  return (
    <section className={`dk-block ${shut ? 'shut' : ''}`}>
      <button className="dk-block-head" onClick={() => setShut(!shut)}>
        <span>{title}</span>
        <span className="dk-caret">{shut ? '▸' : '▾'}</span>
      </button>
      {!shut && <div className="dk-block-body">{children}</div>}
    </section>
  );
}

/** Панель инструментов справа: голос, оформление, метки и ссылки, Claude. Кнопки не отнимают
 *  фокус у текста (mousedown без действия) — выделение в редакторе остаётся. */
function Tools({
  editor,
  voice,
  toggleVoice,
  stopVoice,
  mic,
  mics,
  micTitle,
  loadMics,
  pickMic,
  lang,
  setLang,
  busy,
  claude,
  versions,
  version,
  pickVersion,
  setMsg,
  remarks,
  jumpTo,
  canCursor,
  tab,
  foots,
  onRail,
  openFind,
  onMove,
  cur,
  links,
  comments,
  marks,
  noteId,
  variants,
}: {
  variants?: Variants;
  /** Карточка замечания, на которую показали из текста (show — открыть на ней панель). */
  cur: { key: string; n: number; show: boolean } | null;
  /** Ссылки в тексте заметки — по порядку. */
  links: WikiLink[];
  /** Комментарии к словам этой заметки: заметка-комментарий, место её метки в тексте, слова. */
  comments: { ref: LinkRef; pos?: number; frag?: string }[];
  /** Метки в тексте, к которым комментария нет (пустые и те, на которые только ссылаются). */
  marks: BareMark[];
  noteId: string;
  /** Перенести замечание к другому абзацу (дальше — щелчок по абзацу в просмотре). */
  onMove: (r: Remark) => void;
  /** Вкладка правой панели: действия (tools), замечания (remarks), сноски (foot). */
  tab: string;
  foots: Footnote[];
  onRail: (tab: 'tools' | 'remarks' | 'foot') => void;
  openFind: (replace: boolean) => void;
  editor: React.MutableRefObject<LiveEditorHandle | null>;
  voice: { id: string; state: string; seconds: number; level: number; waiting: number; mic: string } | null;
  toggleVoice: () => void;
  stopVoice: () => void;
  mic: string;
  mics: Mics;
  micTitle: (name: string) => string;
  loadMics: () => void;
  pickMic: (name: string) => void;
  lang: string;
  setLang: (l: string) => void;
  busy: string;
  claude: (kind: 'clean' | 'connect' | 'translate', label: string, to?: string) => void;
  versions: string[];
  version: string;
  pickVersion: (name: string) => void;
  setMsg: (m: string) => void;
  remarks: Remark[];
  /** Показать место замечания в правке и в просмотре. */
  jumpTo: (pos: number) => void;
  /** Курсор правки виден (не режим чтения): «к абзацу» ставит замечание у курсора. */
  canCursor: boolean;
}) {
  const h = () => editor.current;
  const [arScale, setArScale] = useLocalStorage<number>('dk.arScale', 1.3);
  useEffect(() => document.documentElement.style.setProperty('--ar-scale', String(arScale)), [arScale]);
  /** Замечание с тем же номером — по свежему тексту (позиции могли сдвинуться). */
  const fresh = (r: Remark) => {
    const t = h()?.text() ?? '';
    return { t, r: parseRemarks(t).find((x) => x.n === r.n && x.kind === r.kind) };
  };
  // комментарий правится на месте (вкладка «Комментарии»)
  const [cEdit, setCEdit] = useState<{ id: string; text: string } | null>(null);
  // новое общее замечание пишется на месте; на странице вычитки — ещё и кому: ИИ или автору
  const [gen, setGen] = useState<string | null>(null);
  const [genAuthor, setGenAuthor] = useState(false);
  const authorNotes = native.reviewOnly();
  const saveGen = () => {
    const e = h();
    const v = (gen ?? '').trim();
    if (e && v) {
      const t = e.text();
      e.apply(writeGeneral(t, [...generalItems(t), authorNotes && genAuthor ? toAuthor(v) : v]));
    }
    setGen(null);
    setGenAuthor(false);
  };
  const genField = (
    <div className="dk-remark-edit">
      {authorNotes && (
        <div className="pv-to" role="group" aria-label="Кому замечание">
          <span className="muted small">Кому:</span>
          <button className={genAuthor ? '' : 'on'} aria-pressed={!genAuthor} onMouseDown={keep} onClick={() => setGenAuthor(false)}>
            ИИ
          </button>
          <button className={genAuthor ? 'on author' : ''} aria-pressed={genAuthor} title="Замечание автору: ИИ его не трогает, автор увидит у себя" onMouseDown={keep} onClick={() => setGenAuthor(true)}>
            Автору
          </button>
        </div>
      )}
      <textarea
        autoFocus
        dir="auto"
        placeholder={authorNotes && genAuthor ? 'Замечание автору ко всему тексту…' : 'Замечание ко всему тексту…'}
        value={gen ?? ''}
        onChange={(e) => setGen(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            saveGen();
          } else if (e.key === 'Escape') setGen(null);
        }}
      />
      <div className="dk-remark-edit-row">
        <button className="btn-primary" onClick={saveGen}>
          {authorNotes && genAuthor ? 'Сохранить — автору' : 'Сохранить'}
        </button>
        <button onClick={() => setGen(null)}>Отмена</button>
      </div>
    </div>
  );
  // что показывать: открытые, вопросы Claude, учтённые (с «не принято») или все
  const [flt, setFlt] = useLocalStorage<'open' | 'ask' | 'done' | 'all'>('dk.remarkFilter', 'all');
  const count = { open: remarks.filter((r) => r.status === 'open').length, ask: remarks.filter((r) => r.status === 'ask').length, done: remarks.filter((r) => r.status === 'done' || r.status === 'no').length };
  const shown = remarks.filter((r) => flt === 'all' || (flt === 'done' ? r.status === 'done' || r.status === 'no' : r.status === flt));
  const general = shown.filter((r) => r.kind === 'gen');
  const toPara = shown.filter((r) => r.kind === 'par');
  /** Что снимает «Принять все учтённые»: ответ «сделано»; на странице вычитки — не у замечаний автору. */
  const bulkDone = (r: Remark) => r.status === 'done' && !(native.web() && forAuthor(r));
  const card = (r: Remark) => (
    <div key={`${r.kind}-${r.n}`} data-rk={`${r.kind}-${r.n}`} className={cur?.key === `${r.kind}-${r.n}` ? 'rk-cur' : undefined}>
      <RemarkCard
        r={r}
        where
        resolve={() => {
          const { t, r: x } = fresh(r);
          return x ? { doc: t, r: x } : null;
        }}
        onApply={(c) => h()?.apply(c)}
        onJump={r.kind === 'par' ? () => jumpTo(fresh(r).r?.from ?? r.from) : undefined}
        onMove={r.inline ? undefined : () => onMove(r)}
      />
    </div>
  );
  // из текста показали на замечание: карточка должна быть видна — и в списке, и на экране
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!cur || tab !== 'remarks') return;
    if (cur.show && !shown.some((r) => `${r.kind}-${r.n}` === cur.key)) return setFlt('all');
    pane.current?.querySelector(`[data-rk="${cur.key}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.n, tab, flt]);
  const kb = useKb()!;
  const [backAnchor, setBackAnchor] = useState('');

  // сноски: поле открытой (id) — пишется на месте, как в «Вычитке»
  const [fn, setFn] = useState<{ id: string; text: string } | null>(null);
  const addFoot = () => {
    const e = h();
    if (!e) return;
    if (!canCursor) return setMsg('Сноска ставится у курсора — переключитесь в правку (✏ или ◫)');
    const { changes, id } = addFootnote(e.text(), e.cursor());
    e.apply(changes);
    setFn({ id, text: '' });
  };
  const saveFn = () => {
    const e = h();
    if (!fn || !e) return setFn(null);
    const t = e.text();
    const f = parseFootnotes(t).find((x) => x.id === fn.id);
    if (f) {
      // пустая новая сноска — убрать и ссылку, а не оставлять «[^3]» без текста
      if (!fn.text.trim() && !f.text) e.apply(removeFootnote(t, f));
      else e.apply(editFootnote(t, f, fn.text));
    }
    setFn(null);
  };
  const fnField = (
    <div className="dk-remark-edit">
      <textarea
        autoFocus
        dir="auto"
        placeholder="Текст сноски…"
        value={fn?.text ?? ''}
        onChange={(e) => fn && setFn({ ...fn, text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            saveFn();
          } else if (e.key === 'Escape') saveFn();
        }}
      />
      <div className="dk-remark-edit-row">
        <button className="btn-primary" onClick={saveFn}>
          Сохранить
        </button>
        <span className="muted small">Ctrl+Enter</span>
      </div>
    </div>
  );
  const menu = useMenu();
  /** Действие над словами — только когда они выделены. */
  const onWords = (a: Parameters<LiveEditorHandle['run']>[0]) => () => {
    if (!h()?.selected()) return setMsg('Сначала выделите слова в тексте');
    setMsg('');
    h()?.run(a);
  };
  const time = voice ? `${Math.floor(voice.seconds / 60)}:${String(voice.seconds % 60).padStart(2, '0')}` : '';
  const native_ = native.available();
  if (tab === 'remarks') {
    return (
      <div className="dk-tools dk-rail-pane" ref={pane}>
        <div className="dk-list-tools">
          <B
            wide
            t="✎ К абзацу"
            title={canCursor ? 'Замечание к абзацу, где курсор; выделены слова — к ним (Ctrl+Alt+M). Или значок ✎ справа от абзаца' : 'В режиме чтения — значок ✎ справа от абзаца'}
            on={() => (canCursor ? h()?.remark() : setMsg('В режиме чтения нажмите кружок ✎ справа от нужного абзаца'))}
          />
          <B wide t="＋ Общее" title="Замечание ко всему тексту, не к абзацу" on={() => setGen('')} />
        </div>
        {gen !== null && genField}
        {remarks.length > 0 && (
          <div className="rk-filters">
            {(
              [
                ['all', 'Все', remarks.length],
                ['open', 'Открытые', count.open],
                ['ask', 'Вопросы', count.ask],
                ['done', 'Учтённые', count.done],
              ] as const
            ).map(([id, label, n]) => (
              <button key={id} className={`${flt === id ? 'on' : ''} ${id}`} onMouseDown={keep} onClick={() => setFlt(id)}>
                {label} {n || ''}
              </button>
            ))}
          </div>
        )}
        {remarks.length === 0 && gen === null && (
          <p className="dk-remark-hint muted small">
            Замечаний нет. Нажмите значок ✎ справа от абзаца — замечание ляжет в сам файл, сразу после абзаца. Выделите слова — будет замечание к этим словам.
          </p>
        )}
        {remarks.length > 0 && shown.length === 0 && <p className="dk-remark-hint muted small">Таких сейчас нет.</p>}
        {general.length > 0 && (
          <>
            <div className="dk-remark-group">Общие</div>
            {general.map(card)}
          </>
        )}
        {toPara.length > 0 && (
          <>
            <div className="dk-remark-group">К абзацам</div>
            {toPara.map(card)}
          </>
        )}
        {remarks.some(bulkDone) && (flt === 'done' || flt === 'all') && (
          <B
            wide
            t={`✓ Принять все учтённые (${remarks.filter(bulkDone).length})`}
            title="Убрать из файла все замечания, на которые Claude ответил «сделано». Вопросы и «не принято» останутся"
            on={() => {
              const e = h();
              if (!e) return;
              // по одному с конца: места в тексте не съезжают
              let t = e.text();
              const before = t;
              for (;;) {
                const x = parseRemarks(t).reverse().find(bulkDone);
                if (!x) break;
                const c = removeRemark(t, x);
                t = t.slice(0, c.from) + c.insert + t.slice(c.to);
              }
              if (t !== before) e.apply({ from: 0, to: before.length, insert: t });
            }}
          />
        )}
        {remarks.length > 0 && (
          <B
            wide
            t="⧉ Скопировать все"
            title="Все замечания списком вместе с местами и перепиской — отдать Claude"
            on={() =>
              void navigator.clipboard
                .writeText(remarksText(remarks))
                .then(() => setMsg(`Скопировано замечаний: ${remarks.length}`))
                .catch(() => setMsg('Скопировать не дали'))
            }
          />
        )}
      </div>
    );
  }
  if (tab === 'comments') {
    /** Снять метку со слов: одной правкой текста, от первого отличия до последнего. */
    const unmark = (name: string) => {
      const e = h();
      if (!e) return;
      const t = e.text();
      const next = removeAnchor(t, name);
      if (next === t) return;
      let a = 0;
      while (a < next.length && t[a] === next[a]) a++;
      let z = 0;
      while (z < next.length - a && t[t.length - 1 - z] === next[next.length - 1 - z]) z++;
      e.apply({ from: a, to: t.length - z, insert: next.slice(a, next.length - z) });
    };
    /** Кто ещё ссылается на метку, кроме заметки `except`. */
    const refsTo = (name: string, except: string) => (kb.index.incoming.get(noteId) ?? []).filter((r) => r.anchor?.toLowerCase() === name.toLowerCase() && r.from !== except).length;
    const dropComment = (ref: LinkRef) => {
      if (!confirm('Удалить этот комментарий?')) return;
      kb.removeNote(ref.from);
      // метка стояла только ради него — снять и её; на слова ещё ссылаются — оставить
      if (ref.anchor && !refsTo(ref.anchor, ref.from)) unmark(ref.anchor);
      setCEdit(null);
    };
    const saveEdit = () => {
      if (!cEdit) return;
      const v = cEdit.text.trim();
      if (v && v !== (kb.index.byId.get(cEdit.id)?.body ?? '').trim()) kb.updateNote(cEdit.id, { body: v });
      setCEdit(null);
    };
    const dropMark = (m: BareMark) => {
      if (m.refs && !confirm(`На эти слова ссылаются (${m.refs}). Снять метку? Ссылки на них станут пустыми.`)) return;
      unmark(m.name);
    };
    const writeTo = (m: BareMark) =>
      kb.comment({ noteId, title: kb.index.byId.get(noteId)?.title ?? '', anchor: m.name, excerpt: m.text.length > 40 ? m.text.slice(0, 40).replace(/\s+\S*$/, '') + '…' : m.text });
    /** Щелчок по карточке не уводит выделение из текста — кроме поля правки комментария. */
    const keepText = (e: React.MouseEvent) => !(e.target as HTMLElement).closest('textarea') && e.preventDefault();
    const stop = (e: React.MouseEvent) => e.stopPropagation();
    const empty = marks.filter((m) => !m.refs);
    const linked = marks.filter((m) => m.refs);
    const markCard = (m: BareMark) => (
      <div key={m.name} className="dk-remark-card" onMouseDown={keep} onClick={() => jumpTo(m.start)} title="Показать место в тексте">
        <div dir="auto">«{m.text.slice(0, 160) || '…'}»</div>
        <div className="dk-remark-at">{m.refs ? `комментария нет · ссылок на эти слова: ${m.refs}` : 'метка без комментария'}</div>
        <div className="rk-acts" onClick={stop}>
          <button title="Написать комментарий к этим словам" onClick={() => writeTo(m)}>
            💬 Написать
          </button>
          <button title={m.refs ? 'Убрать метку с этих слов — ссылки на них станут пустыми' : 'Убрать метку с этих слов: текст останется, подсветка исчезнет'} onClick={() => dropMark(m)}>
            ✕ Снять метку
          </button>
        </div>
      </div>
    );
    return (
      <div className="dk-tools dk-rail-pane">
        <div className="dk-rail-actions">
          <B wide t="💬 К выделенным словам" title="Комментарий — отдельная заметка в Базе, привязанная к этим словам" on={onWords('comment')} />
        </div>
        {comments.length === 0 && marks.length === 0 && (
          <p className="dk-remark-hint muted small">
            Комментариев нет. Выделите слова в тексте и нажмите кнопку выше. Комментарий — ваша мысль об этом месте: отдельная заметка, остаётся в Базе насовсем. Нужно
            что-то исправить в самом тексте — это замечание (вкладка ✎): оно снимается, когда исправлено.
          </p>
        )}
        {comments.map(({ ref, pos, frag }, i) => {
          const text = kb.index.byId.get(ref.from)?.body ?? '';
          const editing = cEdit?.id === ref.from;
          return (
            <div
              key={`${ref.from}-${i}`}
              className="dk-remark-card"
              onMouseDown={keepText}
              onClick={() => !editing && (pos !== undefined ? jumpTo(pos) : kb.open({ id: ref.from }))}
              title={editing ? undefined : pos !== undefined ? 'Показать место в тексте' : 'Открыть комментарий'}
            >
              {frag && (
                <div className="dk-remark-at" dir="auto">
                  «{frag.slice(0, 120)}»
                </div>
              )}
              {editing ? (
                <div className="rk-edit" onClick={stop}>
                  <textarea
                    autoFocus
                    dir="auto"
                    placeholder="Комментарий…"
                    value={cEdit.text}
                    onChange={(e) => setCEdit({ id: ref.from, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        saveEdit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setCEdit(null);
                      }
                    }}
                  />
                  <div className="rk-acts">
                    <button className="primary" disabled={!cEdit.text.trim()} onClick={saveEdit}>
                      Сохранить
                    </button>
                    <button onClick={() => setCEdit(null)}>Отмена</button>
                    <span className="muted small">Ctrl+Enter</span>
                  </div>
                </div>
              ) : (
                <>
                  <div dir="auto">{text.slice(0, 300) || 'пусто'}</div>
                  <div className="rk-acts" onClick={stop}>
                    <button onClick={() => setCEdit({ id: ref.from, text })}>Изменить</button>
                    <button title="Удалить комментарий; метка со слов снимется, если на них больше ничего не ссылается" onClick={() => dropComment(ref)}>
                      Удалить
                    </button>
                  </div>
                </>
              )}
              <button
                className="dk-remark-x"
                title="Открыть комментарий как заметку — поправить, добавить теги"
                onClick={(e) => {
                  e.stopPropagation();
                  kb.open({ id: ref.from });
                }}
              >
                ↗
              </button>
            </div>
          );
        })}
        {empty.length > 0 && <div className="dk-remark-group">Метки без комментария · {empty.length}</div>}
        {empty.map(markCard)}
        {linked.length > 0 && <div className="dk-remark-group">На эти слова ссылаются · {linked.length}</div>}
        {linked.map(markCard)}
      </div>
    );
  }
  if (tab === 'links') {
    return (
      <div className="dk-tools dk-rail-pane">
        <div className="dk-rail-actions">
          <B wide t="[[ Ссылка" title="Ссылка на заметку — у курсора" on={() => (canCursor ? h()?.startLink() : setMsg('Ссылка ставится у курсора — переключитесь в правку (✏ или ◫)'))} />
          <B wide t="🔗 Словами" title="Сослаться выделенными словами на заметку или её место" on={onWords('link')} />
        </div>
        <div className="dk-remark-group">В тексте · {links.length}</div>
        {links.length === 0 && <p className="dk-remark-hint muted small">В тексте ссылок нет. Наберите [[ и начните название заметки — или выделите слова и нажмите «🔗 Словами».</p>}
        {links.map((l, i) => {
          const to = l.target ? kb.index.byName.get(l.target.toLowerCase())?.[0] : kb.index.byId.get(noteId);
          const part = l.anchor ? ` · ^${l.anchor}` : l.heading ? ` · ${l.heading}` : '';
          return (
            <div key={`${l.start}-${i}`} className={`dk-remark-card ${to ? '' : 'warn'}`} onMouseDown={keep} onClick={() => jumpTo(l.start)} title="Показать место в тексте">
              <div dir="auto">
                {l.embed ? '⧉ ' : ''}
                {l.alias || l.target || 'эта заметка'}
              </div>
              <div className="dk-remark-at" dir="auto">
                {l.alias && l.target ? `→ ${l.target}` : l.target ? '' : '→ эта заметка'}
                {part}
                {!to && ' · такой заметки нет'}
              </div>
              <button
                className="dk-remark-x"
                title={to ? 'Открыть заметку, на которую ссылка' : 'Заметки нет — открыть, чтобы создать'}
                onClick={(e) => {
                  e.stopPropagation();
                  kb.open(l.target ? { name: l.target, anchor: l.anchor, heading: l.heading } : { id: noteId, anchor: l.anchor, heading: l.heading });
                }}
              >
                ↗
              </button>
            </div>
          );
        })}
        {(kb.index.incoming.get(noteId) ?? []).every((r) => r.kind === 'comment') && (
          <>
            <div className="dk-remark-group">Ссылаются сюда</div>
            <p className="dk-remark-hint muted small">Пока никто. Когда в другой заметке появится ссылка на эту, она будет видна здесь.</p>
          </>
        )}
        <Backlinks noteId={noteId} anchor={backAnchor} setAnchor={setBackAnchor} noComments />
      </div>
    );
  }
  if (tab === 'foot') {
    return (
      <div className="dk-tools dk-rail-pane">
        <div className="dk-rail-actions">
          <B wide t="＋ Сноска у курсора" title="Поставить ссылку [^n] у курсора и написать текст сноски здесь" on={addFoot} />
        </div>
        {foots.length === 0 && !fn && (
          <p className="dk-remark-hint muted small">
            Сносок нет. Поставьте курсор в текст и нажмите «＋ Сноска»: в тексте появится номер, а текст сноски пишется здесь.
          </p>
        )}
        {foots.map((f) =>
          fn && fn.id === f.id ? (
            <div key={f.id}>
              <div className="dk-remark-at">сноска {f.n || '—'}</div>
              {fnField}
            </div>
          ) : (
            <div
              key={f.id}
              className={`dk-remark-card ${f.defFrom === undefined || !f.refs.length ? 'warn' : ''}`}
              onMouseDown={keep}
              onClick={() => setFn({ id: f.id, text: f.text })}
              title="Щёлкните, чтобы поправить текст сноски"
            >
              <div className="dk-remark-at">
                <button
                  className="dk-fn-go"
                  title="Показать место в тексте"
                  disabled={!f.refs.length}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpTo(f.refs[0]);
                  }}
                >
                  {f.n ? `${f.n}` : '—'}
                </button>
                {f.id !== String(f.n) && <span> [^{f.id}]</span>}
                {!f.refs.length && <span> · в тексте на неё нет ссылки</span>}
                {f.defFrom === undefined && <span> · нет текста сноски</span>}
                {f.refs.length > 1 && <span> · ссылок: {f.refs.length}</span>}
              </div>
              <div dir="auto">{f.text || '…'}</div>
              <button
                className="dk-remark-x"
                title="Убрать сноску: текст и ссылки на неё"
                onClick={(e) => {
                  e.stopPropagation();
                  const ed = h();
                  if (!ed) return;
                  const t = ed.text();
                  const x = parseFootnotes(t).find((y) => y.id === f.id);
                  if (x) ed.apply(removeFootnote(t, x));
                }}
              >
                ✕
              </button>
            </div>
          ),
        )}
      </div>
    );
  }
  return (
    <div className="dk-tools dk-rail-pane">
      {native_ && (
        <Block id="voice" title="🎤 Голос">
          <div className={`dk-rec ${voice ? voice.state : ''}`}>
            {!voice ? (
              <B wide t={<>● Записать <span className="muted small">Ctrl+Пробел</span></>} title="Диктовать с места курсора" on={toggleVoice} />
            ) : voice.state === 'wait' ? (
              <div className="dk-rec-wait">распознаю… {voice.waiting || ''}</div>
            ) : (
              <>
                <B wide t={voice.state === 'rec' ? `⏸ Пауза · ${time}` : `● Дальше · ${time}`} title="Пауза / дальше (Ctrl+Пробел, кнопка на микрофоне)" on={toggleVoice} />
                <B t="✓" title="Готово — дораспознать и закончить" on={stopVoice} />
              </>
            )}
          </div>
          {voice?.state === 'rec' && (
            <div className="dk-level">
              <span style={{ width: `${Math.min(100, voice.level * 400)}%` }} />
            </div>
          )}
          {voice?.state === 'pause' && <div className="muted small">пауза — заговорите, и запись продолжится сама</div>}
          <MicSelect value={mic} mics={mics} title={micTitle} onFocus={loadMics} onChange={pickMic} current={voice?.mic} />
          <div className="dk-seg">
            {LANGS.map(([k, t]) => (
              <button key={k} className={lang === k ? 'on' : ''} onMouseDown={keep} onClick={() => setLang(k)} title="Язык диктовки">
                {t}
              </button>
            ))}
          </div>
        </Block>
      )}

      <Block id="format" title="Оформление">
        <div className="dk-grid">
          <B t={<b>Ж</b>} title="Жирный (Ctrl+B)" on={() => h()?.wrap('**')} />
          <B t={<i>К</i>} title="Курсив (Ctrl+I)" on={() => h()?.wrap('*')} />
          <B t={<u>Ч</u>} title="Подчёркнутый (Ctrl+U)" on={() => h()?.wrap('<u>', '</u>')} />
          <B t={<s>З</s>} title="Зачёркнутый" on={() => h()?.wrap('~~')} />
          <B t={<mark>М</mark>} title="Маркер" on={() => h()?.wrap('==')} />
          <B t={<code>{'<>'}</code>} title="Код" on={() => h()?.wrap('`')} />
          <B t="H1" title="Заголовок 1" on={() => h()?.prefixLine('# ')} />
          <B t="H2" title="Заголовок 2" on={() => h()?.prefixLine('## ')} />
          <B t="H3" title="Заголовок 3" on={() => h()?.prefixLine('### ')} />
          <B t="•" title="Список" on={() => h()?.prefixLine('- ')} />
          <B t="1." title="Нумерованный список" on={() => h()?.prefixLine('1. ')} />
          <B t="☐" title="Задача" on={() => h()?.prefixLine('- [ ] ')} />
          <B t="❝" title="Цитата" on={() => h()?.prefixLine('> ')} />
          <button
            className="dk-tool"
            title="Выноска (callout): заметка, совет, важно, внимание…"
            onMouseDown={keep}
            onClick={(e) =>
              menu(
                e,
                ['note', 'tip', 'important', 'warning', 'question', 'example', 'quote', 'danger', 'success'].map((type) => ({
                  label: calloutMeta(type).title,
                  icon: calloutMeta(type).icon,
                  run: () => h()?.replaceSelection((sel) => `> [!${type}] ${calloutMeta(type).title}\n> ${sel.split('\n').join('\n> ') || 'текст'}\n`),
                })),
              )
            }
          >
            💡
          </button>
          <B t="—" title="Черта-разделитель" on={() => h()?.insertAtCursor('\n\n---\n\n')} />
          <B t="%%" title="Скрытый текст (виден только в правке)" on={() => h()?.wrap('%%')} />
        </div>
        <div className="dk-seg">
          <span className="muted small">арабский:</span>
          <B t="ар −" title="Арабский мельче" on={() => setArScale(Math.max(0.8, Math.round((arScale - 0.1) * 10) / 10))} />
          <span className="small">{Math.round(arScale * 100)}%</span>
          <B t="ар +" title="Арабский крупнее" on={() => setArScale(Math.min(2.5, Math.round((arScale + 0.1) * 10) / 10))} />
        </div>
      </Block>

      <Block id="text" title="Текст">
        <div className="dk-list-tools">
          <B wide t="🔍 Найти" title="Поиск в тексте (Ctrl+F)" on={() => openFind(false)} />
          <B wide t="⇆ Заменить" title="Поиск и замена (Ctrl+H)" on={() => openFind(true)} />
          <B
            wide
            t="¹ Сноска"
            title="Поставить сноску у курсора — текст пишется во вкладке «Сноски»"
            on={() => {
              onRail('foot');
              addFoot();
            }}
          />
          <B
            wide
            t="✎ Замечание"
            title="Замечание к абзацу, где курсор; выделены слова — к ним (Ctrl+Alt+M)"
            on={() => (canCursor ? h()?.remark() : setMsg('В режиме чтения нажмите кружок ✎ справа от нужного абзаца'))}
          />
        </div>
      </Block>

      {!native.reviewOnly() && (
      <Block id="links" title="Метки и ссылки">
        <div className="dk-list-tools">
          <B wide t="[[ Ссылка" title="Вставить [[ и выбрать заметку из подсказки" on={() => h()?.startLink()} />
          <B wide t="🔗 Сослаться" title="Выделенные слова — ссылкой на заметку или её фрагмент" on={onWords('link')} />
          <B wide t="⚓ Метка" title="Поставить метку: на выделенные слова можно будет сослаться" on={onWords('anchor')} />
          <B wide t="💬 Коммент." title="Прокомментировать выделенные слова — заметка на полях" on={onWords('comment')} />
          <B wide t="📚 В набор" title="Добавить выделенные слова в набор (сборку кусков разных заметок)" on={onWords('set')} />
          <B wide t="＋ Кусок" title="Отложить этот кусок и выделить следующий: метка ляжет на все куски" on={onWords('piece')} />
          <B wide t="✕ Снять" title="Убрать метку с выделенных слов" on={onWords('unanchor')} />
          <B wide t="# Тег" title="Вставить # и выбрать тег" on={() => h()?.insertAtCursor('#')} />
        </div>
      </Block>
      )}

      {variants && !native.reviewOnly() && <VariantsBlock v={variants} native={native_} />}

      {native_ && (
        <Block id="claude" title="✨ Claude">
          <div className="dk-list-tools">
            <B wide t="✨ Очистить" title="Исправить ослышки и пунктуацию — новая версия" on={() => !busy && claude('clean', 'чищу…')} />
            <B wide t="≡ Связно" title="Свести надиктованное в связный текст — новая версия" on={() => !busy && claude('connect', 'собираю…')} />
          </div>
          <div className="dk-seg">
            <span className="muted small">перевод:</span>
            <button onMouseDown={keep} onClick={() => !busy && claude('translate', 'перевожу…', 'ru')}>рус</button>
            <button onMouseDown={keep} onClick={() => !busy && claude('translate', 'перевожу…', 'ar')}>араб</button>
            <button onMouseDown={keep} onClick={() => !busy && claude('translate', 'перевожу…', 'en')}>англ</button>
          </div>
          {busy && <div className="dk-busy">{busy}</div>}
          {versions.length > 1 && (
            <>
              <div className="muted small">версии текста:</div>
              <div className="dk-seg dk-versions">
                {versions.map((v) => (
                  <button key={v} className={v === version ? 'on' : ''} onMouseDown={keep} onClick={() => pickVersion(v)}>
                    {v}
                  </button>
                ))}
              </div>
            </>
          )}
        </Block>
      )}
    </div>
  );
}

/** Вариации: дочерние заметки — открыть рядом; новая копией или от Claude по заданию; у самой
 *  вариации — «сделать основной» (её текст становится текстом заметки-родителя). */
function VariantsBlock({ v, native }: { v: Variants; native: boolean }) {
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const ask = async () => {
    const t = task.trim();
    if (!t) return setErr('Напишите, что сделать: «упрости», «сократи вдвое», «перепиши слогом классиков»…');
    setErr('');
    setBusy('Claude пишет вариацию…');
    const msg = await v.claude(t, (p) => setBusy(`Claude пишет вариацию — часть ${p.replace('/', ' из ')}…`));
    setBusy('');
    setErr(msg);
    if (!msg) setTask('');
  };
  return (
    <Block id="variants" title="⧉ Вариации">
      {v.parent && (
        <div className="dk-var-parent">
          <div className="muted small">Это вариация «{v.parent.title}».</div>
          <div className="dk-list-tools">
            <B wide t="◫ Рядом: исходная" title={`Открыть «${v.parent.title}» рядом — сравнить`} on={() => v.beside(v.parent!.id)} />
            <B wide t="⬆ Сделать основной" title={`Текст этой вариации станет текстом «${v.parent.title}»; прежний сохранится вариацией «было …»`} on={() => void v.parent!.makeMain()} />
          </div>
        </div>
      )}
      {v.list.length > 0 && (
        <div className="dk-var-list">
          {v.list.map((x) => (
            <button key={x.id} className="dk-var" title="Открыть рядом — сравнить" onMouseDown={keep} onClick={() => v.beside(x.id)}>
              ◫ {x.title}
            </button>
          ))}
        </div>
      )}
      <div className="dk-list-tools">
        <B wide t="⧉ Копия — править рядом" title="Новая вариация: копия текста (без замечаний) — дочерней заметкой, рядом" on={() => void v.copy()} />
      </div>
      {native && (
        <>
          <textarea
            className="dk-var-task"
            dir="auto"
            rows={2}
            value={task}
            placeholder="Задание Claude: «упрости для подростка», «сократи вдвое»…"
            onChange={(e) => setTask(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void ask();
              }
            }}
          />
          <B wide t="✨ Claude — вариацией рядом" title="Claude переделает текст по заданию — новой дочерней заметкой (Ctrl+Enter)" on={() => !busy && void ask()} />
        </>
      )}
      {busy && <div className="dk-busy">{busy}</div>}
      {err && <div className="muted small">{err}</div>}
    </Block>
  );
}
