import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, ContactMethod, ContactType, Note, NoteType, Relation } from '../types';
import { uid, useListActions } from '../lib/storage';
import { fromKey } from '../lib/dates';
import { renderMarkdown } from '../lib/markdown';
import { deleteAttachment } from '../lib/attachments';
import { CONTACT_META, CONTACT_TYPES, effectiveContacts } from '../lib/persons';
import { listLocations, mapLink } from '../lib/locations';
import { DOC_KINDS, splitUsedIn } from '../lib/docs';
import { AttachmentAdder, AttachmentList } from './Attachments';
import { ContactLinks } from './ContactLinks';
import {
  getBacklinks,
  getChildren,
  getLinks,
  getParents,
  getTags,
  wouldCreateCycle,
} from '../lib/relations';
import { TYPE_BADGE, TYPE_LABELS } from '../lib/noteTypes';
import { Backlinks } from './Backlinks';
import { focusFragment, handleKbClick, handleKbHover, textBefore, useCommentRefs, useKb } from '../lib/kb/ui';
import { FragmentButtons } from './FragmentButtons';
import { LiveEditor } from './LazyLiveEditor';
import type { LiveEditorHandle } from './liveEditorTypes';
import { CommentsMargin } from './Comments';
import { addAnchor, dropEmptyAnchors, anchorsAt, excerpt, locateSelection, removeAnchor, type Span } from '../lib/kb/edit';
import { runFragmentAction, type FragmentAction } from '../lib/kb/fragmentActions';
import { checkNewTag, tagCards } from '../lib/kb/tags';
import { notesWithTag } from '../lib/kb/index';
import { PropsView, SchemaView, ViewResult } from './Props';
import { OWN_KEYS, fieldsOf, schemas } from '../lib/kb/schema';

// правка свойств тянет разбор YAML — грузится, только когда открыли правку
const PropsEditor = lazy(() => import('./PropsEdit').then((m) => ({ default: m.PropsEditor })));
const SchemaEditor = lazy(() => import('./PropsEdit').then((m) => ({ default: m.SchemaEditor })));
const ViewEditor = lazy(() => import('./PropsEdit').then((m) => ({ default: m.ViewEditor })));

/** Что сохраняет карточка заметки. */
export type NotePatch = Pick<
  Note,
  | 'title'
  | 'body'
  | 'date'
  | 'type'
  | 'attachments'
  | 'phone'
  | 'contacts'
  | 'address'
  | 'locationId'
  | 'category'
  | 'docNumber'
  | 'expires'
  | 'usedIn'
> &
  Partial<Pick<Note, 'tags' | 'aliases' | 'props'>>;

interface Props {
  notes: Note[];
  setNotes: React.Dispatch<React.SetStateAction<Note[]>>;
  fixedDate?: string;
  /** Связи между заметками (включает блок «Связи» в модалке). */
  relations?: Relation[];
  setRelations?: React.Dispatch<React.SetStateAction<Relation[]>>;
}

export function NotesView({ notes, setNotes, fixedDate, relations, setRelations }: Props) {
  const { add, update, remove } = useListActions(setNotes);
  const [editing, setEditing] = useState<Note | 'new' | null>(null);

  const list = useMemo(() => {
    // Записи дневника здоровья показываются в своей секции, не здесь.
    const base = fixedDate
      ? notes.filter((n) => n.date === fixedDate && !n.health)
      : notes.filter((n) => !n.health);
    return [...base].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [notes, fixedDate]);

  function save(patch: NotePatch) {
    const now = Date.now();
    if (editing && editing !== 'new') {
      // Существующую обновляем и оставляем окно открытым (модалка сама уйдёт в отображение).
      update(editing.id, { ...patch, updatedAt: now });
    } else {
      // Новую создаём; окно закроет сама модалка (onClose).
      add({
        id: uid(),
        title: patch.title || 'Без названия',
        body: patch.body,
        type: patch.type ?? 'note',
        date: fixedDate ?? patch.date ?? null,
        attachments: patch.attachments ?? [],
        contacts: patch.contacts,
        phone: patch.phone,
        address: patch.address,
        locationId: patch.locationId,
        ...(patch.tags?.length ? { tags: patch.tags } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  return (
    <section className="view">
      {!fixedDate && (
        <div className="view-head">
          <h2>Заметки</h2>
          <button className="btn btn-small btn-primary" onClick={() => setEditing('new')}>
            ＋ Заметка
          </button>
        </div>
      )}
      {fixedDate && (
        <button className="btn btn-small ev-add" onClick={() => setEditing('new')}>
          ＋ Заметка
        </button>
      )}

      <ul className="list notes-grid">
        {list.length === 0 && <li className="empty">Заметок пока нет</li>}
        {list.map((n) => {
          const type = n.type ?? 'note';
          return (
            <li key={n.id} className="note-card" onClick={() => setEditing(n)}>
              <div className="note-head">
                <h3>
                  {type !== 'note' && <span className={`type-badge type-${type}`}>{TYPE_BADGE[type]}</span>}
                  {n.title}
                </h3>
                <button
                  className="icon-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    remove(n.id);
                  }}
                  aria-label="Удалить"
                >
                  ✕
                </button>
              </div>
              {n.body && (
                <div className="md note-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(n.body) }} />
              )}
              <div className="note-foot">
                {n.date && <span className="chip">{fromKey(n.date).toLocaleDateString('ru-RU')}</span>}
                <span className="muted small">{relTime(n.updatedAt)}</span>
              </div>
            </li>
          );
        })}
      </ul>

      {editing && (
        <NoteModal
          note={editing === 'new' ? null : editing}
          fixedDate={fixedDate}
          allNotes={notes}
          relations={relations}
          setRelations={setRelations}
          onSave={save}
          onDelete={
            editing !== 'new'
              ? () => {
                  remove(editing.id);
                  setEditing(null);
                }
              : undefined
          }
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

export function NoteModal({
  note,
  fixedDate,
  allNotes,
  relations,
  setRelations,
  initialMode,
  focus,
  picking,
  onSave,
  onDelete,
  onClose,
}: {
  note: Note | null;
  fixedDate?: string;
  allNotes: Note[];
  relations?: Relation[];
  setRelations?: React.Dispatch<React.SetStateAction<Relation[]>>;
  /** С какого режима открыть (по умолчанию: существующая — чтение, новая — правка). */
  initialMode?: 'view' | 'edit';
  /** Перейти к фрагменту после открытия: метка (`^k3f9`) или заголовок — так открывают по ссылке. */
  focus?: { anchor?: string; heading?: string };
  /** Идёт выбор слов для ссылки из другой заметки: у выделения есть кнопка «Сюда». */
  picking?: boolean;
  onSave: (patch: NotePatch) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(note?.title ?? '');
  const [body, setBody] = useState(note?.body ?? '');
  const [date, setDate] = useState(note?.date ?? '');
  const [type, setType] = useState<NoteType>(note?.type ?? 'note');
  const [attachments, setAttachments] = useState<Attachment[]>(note?.attachments ?? []);
  const [contacts, setContacts] = useState<ContactMethod[]>(note ? effectiveContacts(note) : []);
  const [address, setAddress] = useState(note?.address ?? '');
  const [locationId, setLocationId] = useState(note?.locationId ?? '');
  const [category, setCategory] = useState(note?.category ?? '');
  const [docNumber, setDocNumber] = useState(note?.docNumber ?? '');
  const [expires, setExpires] = useState(note?.expires ?? '');
  // «Где задействован» правится текстом: по строке на сервис.
  const [usedIn, setUsedIn] = useState((note?.usedIn ?? []).join('\n'));
  // Существующая заметка открывается отрендеренной; новая — сразу в правке.
  const [mode, setMode] = useState<'view' | 'edit'>(initialMode ?? (note ? 'view' : 'edit'));
  const [tags, setTags] = useState<string[]>(note?.tags ?? []);
  const [tagInput, setTagInput] = useState('');
  // карточка тега (роль «тег»): синонимы — aliases, остальное — свойства (src/lib/kb/tags.ts)
  const listOf = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []).join(', ');
  const [synonyms, setSynonyms] = useState((note?.aliases ?? []).join(', '));
  const [seeAlso, setSeeAlso] = useState(listOf(note?.props?.['смотри-также']));
  const [tagParents, setTagParents] = useState(listOf(note?.props?.['родители']));
  const [mergedInto, setMergedInto] = useState(listOf(note?.props?.['слит-в']));
  // свойства заметки (frontmatter): поля схем, схема, вид — src/lib/kb/schema.ts
  const [noteProps, setNoteProps] = useState<Record<string, unknown>>(note?.props ?? {});
  const editor = useRef<LiveEditorHandle | null>(null);
  // куда поставить курсор при переходе в правку — туда, куда нажали в чтении
  const [cursorAt, setCursorAt] = useState<number | undefined>(undefined);
  const kb = useKb();
  const readRef = useRef<HTMLDivElement>(null);
  // «Ссылаются сюда» только на этот фрагмент — щелчок по помеченным словам
  const [anchorFilter, setAnchorFilter] = useState(focus?.anchor ?? '');
  useEffect(() => {
    if (focus && mode === 'view') focusFragment(readRef.current, focus);
    // только при открытии: переход по ссылке ведёт к фрагменту один раз
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // заметка как она сейчас в базе: карточку часто открывают со снимком (список «Заметок»,
  // документы), а после сохранения или правки с телефона нужен свежий текст и свойства
  const live = note ? (allNotes.find((n) => n.id === note.id) ?? note) : null;
  // в чтении текст всегда свежий: его могли поменять ссылка из другой заметки, комментарий,
  // правка с телефона. В правке не трогаем — там свой, ещё не сохранённый текст.
  useEffect(() => {
    if (mode !== 'view' || !live) return;
    setBody(live.body ?? '');
    setTitle(live.title ?? '');
    setTags(live.tags ?? []);
    setNoteProps(live.props ?? {});
    // только эти поля: остальное карточка правит сама
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, live?.body, live?.title, live?.tags, live?.props]);
  // поля схем для правки — по тегам, какие стоят сейчас в форме (и из текста)
  const editFields = useMemo(() => {
    if (!kb) return [];
    return fieldsOf(schemas(kb.index.byId.values()), [...tags, ...(note ? (kb.index.noteTags.get(note.id) ?? []) : [])]);
  }, [kb, tags, note]);
  // теги из свойства и из текста — в чтении; в правке — только свойство (текстовые правятся в тексте)
  const shownTags = note && kb ? (kb.index.noteTags.get(note.id) ?? []) : [];
  const [readEl, setReadEl] = useState<HTMLDivElement | null>(null);
  const readHtml = useMemo(
    () =>
      renderMarkdown(
        body.trim() ||
          (type === 'view' || type === 'schema' ? '_Нажмите здесь, чтобы настроить…_' : '_Пусто. Нажмите, чтобы добавить текст…_'),
        kb && note ? { index: kb.index, noteId: note.id } : undefined,
      ),
    [body, kb, note, type],
  );

  const isPerson = type === 'person';
  const isLocation = type === 'location';
  const isDocument = type === 'document';
  const isContact = isPerson || isLocation;
  const locationOptions = useMemo(() => listLocations(allNotes), [allNotes]);
  const linkedLocation = locationId ? allNotes.find((n) => n.id === locationId) : undefined;

  function setContactAt(i: number, patch: Partial<ContactMethod>) {
    setContacts((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  }

  function patchOf(over?: Partial<Pick<Note, 'attachments' | 'body'>>) {
    const cleanContacts = contacts.filter((c) => c.value.trim());
    return {
      title: title.trim() || 'Без названия',
      body: dropEmptyAnchors(body),
      tags,
      date: date || null,
      type,
      attachments,
      contacts: cleanContacts,
      phone: cleanContacts.find((c) => c.type === 'phone')?.value ?? '',
      address: address.trim(),
      locationId: locationId || null,
      category: category.trim(),
      docNumber: docNumber.trim(),
      expires: expires || '',
      // Поле только у документов: остальным заметкам пустой массив ни к чему.
      ...(isDocument ? { usedIn: splitUsedIn(usedIn) } : {}),
      ...(Object.keys(noteProps).length || note?.props ? { props: noteProps } : {}),
      ...(type === 'tag' ? tagCardPatch() : {}),
      ...over,
    };
  }
  function handleSave() {
    const patch = patchOf();
    // переименовали — ссылки на старое название в других заметках переписать (до сохранения:
    // указатель ещё знает старое название)
    if (note && kb && patch.title !== note.title) kb.renamed(note.id, note.title, patch.title);
    onSave(patch);
    // карточку тега переименовали — сам тег переписать во всех заметках (с вопросом)
    if (note && kb && note.type === 'tag' && patch.type === 'tag' && patch.title !== note.title) kb.renameTag(note.title, patch.title);
    // Существующую оставляем открытой в режиме отображения; новую закрываем.
    if (note) setMode('view');
    else onClose();
  }
  // Файлы сохраняем сразу (у существующей заметки), не дожидаясь «Сохранить».
  function onAttach(added: Attachment[]) {
    const next = [...attachments, ...added];
    setAttachments(next);
    if (note) onSave(patchOf({ attachments: next }));
  }
  function onDetach(a: Attachment) {
    const next = attachments.filter((x) => x.id !== a.id);
    setAttachments(next);
    deleteAttachment(a);
    if (note) onSave(patchOf({ attachments: next }));
  }
  // «Назад» из правки: откатываем несохранённые текстовые правки и возвращаемся
  // к отображению. Вложения не откатываем — они сохраняются сразу при загрузке.
  function cancelEdit() {
    setTitle(live?.title ?? '');
    setBody(live?.body ?? '');
    setDate(live?.date ?? '');
    setType(live?.type ?? 'note');
    setContacts(live ? effectiveContacts(live) : []);
    setAddress(live?.address ?? '');
    setLocationId(live?.locationId ?? '');
    setCategory(live?.category ?? '');
    setDocNumber(live?.docNumber ?? '');
    setExpires(live?.expires ?? '');
    setUsedIn((live?.usedIn ?? []).join('\n'));
    setTags(live?.tags ?? []);
    setSynonyms((live?.aliases ?? []).join(', '));
    setSeeAlso(listOf(live?.props?.['смотри-также']));
    setTagParents(listOf(live?.props?.['родители']));
    setMergedInto(listOf(live?.props?.['слит-в']));
    setNoteProps(live?.props ?? {});
    setMode('view');
  }

  // Кнопки оформления над полем правки — работают с редактором (src/components/LiveEditor.tsx)
  const surround = (before: string, after = before) => editor.current?.wrap(before, after);
  const linePrefix = (prefix: string) => editor.current?.prefixLine(prefix);
  const insertCallout = () => editor.current?.replaceSelection((sel) => `> [!note] Заметка\n> ${sel || 'текст'}\n`);
  function tagCardPatch(): Pick<Note, 'aliases' | 'props'> {
    const split = (v: string) => v.split(',').map((x) => x.trim().replace(/^#/, '')).filter(Boolean);
    const props: Record<string, unknown> = { ...noteProps };
    const put = (k: string, v: unknown) => {
      if ((Array.isArray(v) && v.length) || (typeof v === 'string' && v)) props[k] = v;
      else delete props[k];
    };
    put('смотри-также', split(seeAlso));
    put('родители', split(tagParents));
    put('слит-в', split(mergedInto)[0] ?? '');
    return { aliases: split(synonyms), props };
  }
  function addTag(raw: string) {
    const t = raw.trim().replace(/^#/, '').replace(/\s+/g, '-');
    if (!t || tags.some((x) => x.toLowerCase() === t.toLowerCase())) return setTagInput('');
    // новый тег — явным согласием, а не опечаткой (docs/ЗАМЕТКИ.md, 3.3)
    if (kb) {
      const c = checkNewTag(kb.index, tagCards(allNotes), t);
      if (!c.exists) {
        const hint = c.similar.length ? `\nПохожие: ${c.similar.join(', ')}` : '';
        if (!confirm(`Тега «${t}» ещё нет — завести новый?${hint}`)) return;
      }
    }
    setTags([...tags, t]);
    setTagInput('');
  }

  // --- Чтение: выделил слова — панель действий (метка, ссылка, комментарий, набор) ---
  const [readBar, setReadBar] = useState<{ top: number; left: number; span: Span | null; error?: string } | null>(null);
  const [readPieces, setReadPieces] = useState<Span[]>([]);
  const [commentsOpen, setCommentsOpen] = useState<Set<string>>(new Set());
  const commentRefs = useCommentRefs(note?.id);
  useEffect(() => {
    if (mode !== 'view') return;
    const onSel = () => {
      const root = readRef.current;
      const sel = window.getSelection();
      if (!root || !sel || sel.isCollapsed || !sel.rangeCount) {
        if (!document.activeElement?.closest('.fragment-bar')) setReadBar((b) => (b && !readPieces.length ? null : b));
        return;
      }
      const range = sel.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) return;
      const box = root.getBoundingClientRect();
      const r = range.getBoundingClientRect();
      const touch = matchMedia('(pointer: coarse)').matches;
      const before = textBefore(root, range.startContainer, range.startOffset);
      const span = locateSelection(body, sel.toString(), before);
      setReadBar({
        top: (touch ? r.bottom + 8 : r.top - 6) - box.top,
        left: Math.max(0, Math.min(r.left - box.left, box.width - 280)),
        span,
        error: span ? undefined : 'Не нашёл это место в тексте — поставьте метку в правке',
      });
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, [mode, body, readPieces.length]);

  /** Сохранить новый текст из чтения (метка, ссылка) — сразу, без «Сохранить». */
  function saveBody(next: string) {
    setBody(next);
    onSave(patchOf({ body: next }));
  }
  async function readAction(action: FragmentAction | 'piece') {
    if (!note || !readBar) return;
    const spans = [...readPieces, ...(readBar.span ? [readBar.span] : [])];
    if (action === 'piece') {
      if (readBar.span) setReadPieces(spans);
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (!spans.length) return;
    try {
      // окно комментария (набора) закрыли, ничего не написав: метку ставили ради него — снять
      let cur = body;
      const next = await runFragmentAction(action, body, spans, { id: note.id, title }, kb, (name) => saveBody(removeAnchor(cur, name)));
      if (next !== null) saveBody((cur = next));
      setReadPieces([]);
      setReadBar(null);
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      setReadBar({ ...readBar, error: (e as Error).message });
    }
  }
  function pickHere() {
    if (!note || !readBar || !kb) return;
    const spans = [...readPieces, ...(readBar.span ? [readBar.span] : [])];
    try {
      const r = addAnchor(body, spans);
      if (!r.existed) saveBody(r.text);
      kb.pickHere({ noteId: note.id, title, anchor: r.name, excerpt: excerpt(body, spans) });
    } catch (e) {
      setReadBar({ ...readBar, error: (e as Error).message });
    }
  }
  /** Нажатие в чтении — правка с курсором на том же слове. */
  function editAt(e: React.MouseEvent) {
    const root = readRef.current;
    const doc = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null;
    let offset = 0;
    const cp = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
    if (cp) {
      node = cp.offsetNode;
      offset = cp.offset;
    } else {
      const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
      if (r) {
        node = r.startContainer;
        offset = r.startOffset;
      }
    }
    if (root && node && node.nodeType === Node.TEXT_NODE) {
      const t = node.textContent ?? '';
      const word = t.slice(Math.max(0, offset - 12), offset + 12).trim();
      const start = Math.max(0, offset - 12) + (t.slice(Math.max(0, offset - 12), offset + 12).length - t.slice(Math.max(0, offset - 12), offset + 12).trimStart().length);
      const before = textBefore(root, node, start);
      const at = word ? locateSelection(body, word, before) : null;
      setCursorAt(at ? Math.min(at.to, at.from + (offset - start)) : undefined);
    }
    setMode('edit');
  }

  // В режиме отображения клик по фону закрывает; в правке — нет (чтобы не терять текст).
  const overlayClose = mode === 'view' ? onClose : undefined;

  // --- Отображение: отрендеренная заметка, клик по тексту → правка ---
  if (mode === 'view' && note) {
    return (
      <div className="modal-overlay" onClick={overlayClose}>
        <div className="modal modal-note" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <div className="note-read-meta">
              {type !== 'note' && (
                <span className={`type-badge type-${type}`}>{TYPE_BADGE[type]}</span>
              )}
              {date && <span className="chip">{fromKey(date).toLocaleDateString('ru-RU')}</span>}
            </div>
            <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
              ✕
            </button>
          </div>

          <h2 className="note-read-title">{title || 'Без названия'}</h2>

          {isContact && (
            <>
              <ContactLinks contacts={contacts} />
              {(linkedLocation || address) && (
                <div className="note-contact">
                  {linkedLocation ? (
                    <a
                      className="note-contact-row"
                      href={mapLink(linkedLocation.address || linkedLocation.title)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span aria-hidden>📍</span> {linkedLocation.title}
                      {linkedLocation.address ? (
                        <span className="muted small"> · {linkedLocation.address}</span>
                      ) : null}
                    </a>
                  ) : (
                    <a
                      className="note-contact-row"
                      href={mapLink(address)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span aria-hidden>📍</span> {address}
                    </a>
                  )}
                </div>
              )}
            </>
          )}

          {isDocument && (
            <div className="doc-facts">
              {category && (
                <span className="doc-fact">
                  <span className="muted small">Вид</span> {category}
                </span>
              )}
              {docNumber && (
                <span className="doc-fact">
                  <span className="muted small">Номер</span> {docNumber}
                </span>
              )}
              {date && (
                <span className="doc-fact">
                  <span className="muted small">Выдан</span> {fromKey(date).toLocaleDateString('ru-RU')}
                </span>
              )}
              {expires && (
                <span className="doc-fact">
                  <span className="muted small">До</span> {fromKey(expires).toLocaleDateString('ru-RU')}
                </span>
              )}
              {splitUsedIn(usedIn).length > 0 && (
                <span className="doc-fact">
                  <span className="muted small">Задействован</span> {splitUsedIn(usedIn).join(' · ')}
                </span>
              )}
            </div>
          )}

          {type === 'tag' && kb && (
            <div className="doc-facts tag-card-facts">
              <button className="btn btn-small" onClick={() => kb.openTag(title)}>
                Заметки с этим тегом · {notesWithTag(kb.index, title).size} →
              </button>
              {synonyms && (
                <span className="doc-fact">
                  <span className="muted small">Синонимы</span> {synonyms}
                </span>
              )}
              {[
                ['Смотри также', seeAlso],
                ['Вторые родители', tagParents],
                ['Слит в', mergedInto],
              ].map(
                ([label, v]) =>
                  v && (
                    <span key={label} className="doc-fact">
                      <span className="muted small">{label}</span>{' '}
                      {v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (
                        <button key={x} className="kb-tag kb-tag-btn" onClick={() => kb.openTag(x)}>
                          #{x}
                        </button>
                      ))}
                    </span>
                  ),
              )}
            </div>
          )}

          {shownTags.length > 0 && (
            <div className="kb-tags">
              {shownTags.map((t) => (
                <button key={t} className="kb-tag kb-tag-btn" title="Все заметки с этим тегом" onClick={() => kb?.openTag(t)}>
                  #{t}
                </button>
              ))}
            </div>
          )}

          {live && type !== 'schema' && type !== 'view' && <PropsView note={live} />}
          {live && type === 'schema' && <SchemaView note={live} />}
          {live && type === 'view' && <ViewResult note={live} />}

          {picking && (
            <div className="kb-picking">✋ Выделите слова, на которые будет ссылка, и нажмите «🎯 Сюда»</div>
          )}

          <div className={`note-read-wrap ${commentRefs.length ? 'with-margin' : ''}`}>
            <div
              ref={(el) => {
                readRef.current = el;
                setReadEl(el);
              }}
              className="md note-read-body note-read-tap"
              onClick={(e) => {
                if (handleKbClick(e, kb, note.id, (a) => {
                  setAnchorFilter(a);
                  setCommentsOpen((s) => {
                    const n = new Set(s);
                    if (n.has(a)) n.delete(a);
                    else n.add(a);
                    return n;
                  });
                }))
                  return;
                if ((e.target as HTMLElement).closest('.kb-cm-slot')) return;
                // выделяли слова — это не нажатие «править»
                if (!window.getSelection()?.isCollapsed) return;
                editAt(e);
              }}
              onMouseOver={(e) => handleKbHover(e, true)}
              onMouseLeave={(e) => handleKbHover(e, false)}
              title="Нажмите, чтобы редактировать; выделите слова — метка, ссылка, комментарий"
              dangerouslySetInnerHTML={{ __html: readHtml }}
            />
            <CommentsMargin noteId={note.id} root={readEl} html={readHtml} open={commentsOpen} setOpen={setCommentsOpen} />
            {readBar && (
              <div className="fragment-bar" style={{ top: readBar.top, left: readBar.left }} onMouseDown={(e) => e.preventDefault()}>
                <FragmentButtons
                  onAction={readAction}
                  pieces={readPieces.length}
                  canNoteActions
                  inAnchor={!!readBar.span && anchorsAt(body, readBar.span.from).length > 0}
                  picking={picking}
                  onPickHere={pickHere}
                />
                {readBar.error && <div className="fragment-err">{readBar.error}</div>}
              </div>
            )}
          </div>

          <AttachmentList items={attachments} />

          <Backlinks noteId={note.id} anchor={anchorFilter} setAnchor={setAnchorFilter} />
        </div>
      </div>
    );
  }

  // --- Правка ---
  return (
    <div className="modal-overlay" onClick={overlayClose}>
      <div className="modal modal-note modal-note-edit" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head note-edit-head">
          {note ? (
            <button className="ne-backbtn" onClick={cancelEdit} title="Назад без сохранения">
              ‹ Назад
            </button>
          ) : (
            <span className="field-label">Новая заметка</span>
          )}
          <div className="ne-head-actions">
            {onDelete && (
              <button className="ne-trash" onClick={onDelete} title="Удалить" aria-label="Удалить">
                🗑
              </button>
            )}
            <button className="ne-save" onClick={handleSave}>
              Сохранить
            </button>
            <button className="icon-btn" onClick={onClose} aria-label="Закрыть">
              ✕
            </button>
          </div>
        </div>

        <div className="note-edit-body">
          <input
            className="input modal-title"
            placeholder="Заголовок"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />

          <label className="field">
            <span className="field-label">Тип</span>
            <select className="input" value={type} onChange={(e) => setType(e.target.value as NoteType)}>
              {(Object.keys(TYPE_LABELS) as NoteType[]).map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>

          {type === 'tag' && (
            <>
              <p className="muted small">Карточка тега: название — сам тег (путь вроде «тема/фикх/закят»), текст — описание.</p>
              <label className="field">
                <span className="field-label">Синонимы, в том числе по-арабски (через запятую)</span>
                <input className="input" value={synonyms} onChange={(e) => setSynonyms(e.target.value)} placeholder="закят, زكاة" />
              </label>
              <label className="field">
                <span className="field-label">Смотри также</span>
                <input className="input" list="kb-tag-names" value={seeAlso} onChange={(e) => setSeeAlso(e.target.value)} placeholder="тема/фикх/садака" />
              </label>
              <label className="field">
                <span className="field-label">Вторые родители — тег стоит и в этих ветках</span>
                <input className="input" list="kb-tag-names" value={tagParents} onChange={(e) => setTagParents(e.target.value)} placeholder="тема/имущество" />
              </label>
              <label className="field">
                <span className="field-label">Слит в (этот тег больше не используется)</span>
                <input className="input" list="kb-tag-names" value={mergedInto} onChange={(e) => setMergedInto(e.target.value)} />
              </label>
            </>
          )}

          {isDocument && (
            <>
              <label className="field">
                <span className="field-label">Вид документа</span>
                <input
                  className="input"
                  list="doc-kinds"
                  placeholder="Паспорт, ВНЖ, ИНН…"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                />
                <datalist id="doc-kinds">
                  {DOC_KINDS.map((k) => (
                    <option key={k} value={k} />
                  ))}
                </datalist>
              </label>
              <label className="field">
                <span className="field-label">Номер</span>
                <input
                  className="input"
                  placeholder="Номер / серия"
                  value={docNumber}
                  onChange={(e) => setDocNumber(e.target.value)}
                />
              </label>
              <div className="task-form-row">
                <label className="field">
                  <span className="field-label">Выдан</span>
                  <input
                    className="input"
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Действует до</span>
                  <input
                    className="input"
                    type="date"
                    value={expires}
                    onChange={(e) => setExpires(e.target.value)}
                  />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Где задействован</span>
                <textarea
                  className="input"
                  rows={3}
                  placeholder={'WhatsApp\nTelegram\nБанк…'}
                  value={usedIn}
                  onChange={(e) => setUsedIn(e.target.value)}
                />
              </label>
            </>
          )}

          {isPerson && (
            <div className="field">
              <span className="field-label">Контакты</span>
              {contacts.map((c, i) => (
                <div key={i} className="ct-row">
                  <select
                    className="input ct-type"
                    value={c.type}
                    onChange={(e) => setContactAt(i, { type: e.target.value as ContactType })}
                  >
                    {CONTACT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {CONTACT_META[t].icon} {CONTACT_META[t].label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="input ct-value"
                    placeholder={c.type === 'telegram' ? '@ник или номер' : 'номер / адрес'}
                    value={c.value}
                    onChange={(e) => setContactAt(i, { value: e.target.value })}
                  />
                  <input
                    className="input ct-label"
                    placeholder="подпись"
                    value={c.label ?? ''}
                    onChange={(e) => setContactAt(i, { label: e.target.value })}
                  />
                  <button
                    className="icon-btn"
                    onClick={() => setContacts((cs) => cs.filter((_, j) => j !== i))}
                    aria-label="Убрать"
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                className="btn btn-small"
                onClick={() => setContacts((cs) => [...cs, { type: 'phone', value: '' }])}
              >
                ＋ Контакт
              </button>
            </div>
          )}

          {isContact && (
            <label className="field">
              <span className="field-label">{isLocation ? 'Адрес' : 'Адрес / место'}</span>
              {isPerson && locationOptions.length > 0 && (
                <select
                  className="input"
                  value={locationId ?? ''}
                  onChange={(e) => setLocationId(e.target.value)}
                >
                  <option value="">— свой адрес —</option>
                  {locationOptions.map((l) => (
                    <option key={l.id} value={l.id}>
                      📍 {l.title || 'Без названия'}
                    </option>
                  ))}
                </select>
              )}
              {!(isPerson && locationId) && (
                <input
                  className="input"
                  placeholder="Адрес, координаты или ссылка Google Maps"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
              )}
            </label>
          )}

          <div className="md-toolbar">
          <button className="md-btn" title="Жирный" onClick={() => surround('**')}>
            <b>Ж</b>
          </button>
          <button className="md-btn" title="Курсив" onClick={() => surround('*')}>
            <i>К</i>
          </button>
          <button className="md-btn" title="Подчёркнутый" onClick={() => surround('<u>', '</u>')}>
            <u>Ч</u>
          </button>
          <button className="md-btn" title="Зачёркнутый" onClick={() => surround('~~')}>
            <s>З</s>
          </button>
          <span className="md-sep" />
          <button className="md-btn" title="Заголовок" onClick={() => linePrefix('## ')}>
            H
          </button>
          <button className="md-btn" title="Список" onClick={() => linePrefix('- ')}>
            •
          </button>
          <button className="md-btn" title="Цитата" onClick={() => linePrefix('> ')}>
            ❝
          </button>
          <button className="md-btn" title="Коллаут" onClick={insertCallout}>
            💡
          </button>
          <button className="md-btn" title="Код" onClick={() => surround('`')}>
            {'</>'}
          </button>
          <button className="md-btn" title="Задача" onClick={() => linePrefix('- [ ] ')}>
            ☐
          </button>
          <button className="md-btn" title="Выделить маркером" onClick={() => surround('==')}>
            <mark>М</mark>
          </button>
        </div>
        <LiveEditor
          key={note?.id ?? 'new'}
          value={body}
          onChange={setBody}
          noteId={note?.id}
          noteTitle={title}
          placeholder="Текст заметки… [[ — ссылка, # — тег"
          autoFocus={!!note}
          cursorAt={cursorAt}
          handle={editor}
          className="md-editor-live"
          keys={[
            {
              key: 'Mod-s',
              run: () => {
                handleSave();
                return true;
              },
            },
          ]}
          onCommit={(v) => {
            setBody(v);
            onSave(patchOf({ body: v }));
          }}
        />

        <div className="field">
          <span className="field-label">Теги</span>
          <div className="tag-edit">
            {tags.map((t) => (
              <span key={t} className="kb-tag">
                #{t}
                <button className="tag-x" onClick={() => setTags(tags.filter((x) => x !== t))} aria-label={`Убрать тег ${t}`}>
                  ×
                </button>
              </span>
            ))}
            <input
              className="input tag-input"
              list="kb-tag-names"
              placeholder="тема/фикх/намаз — Enter"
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
            <datalist id="kb-tag-names">
              {kb && [...kb.index.tagNames.values()].map((t) => <option key={t} value={t} />)}
            </datalist>
          </div>
        </div>

        <Suspense fallback={<div className="muted small">Загружаю свойства…</div>}>
          {type === 'schema' && <SchemaEditor props={noteProps} setProps={setNoteProps} />}
          {type === 'view' && <ViewEditor props={noteProps} setProps={setNoteProps} />}
          <PropsEditor
            key={`${type}-${editFields.length}`}
            props={noteProps}
            setProps={setNoteProps}
            fields={editFields}
            hidden={OWN_KEYS[type] ?? []}
            titles={allNotes.map((n) => n.title).filter(Boolean)}
          />
        </Suspense>

        {!fixedDate && !isDocument && (
          <label className="field">
            <span className="field-label">Дата</span>
            <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        )}

        <div className="field">
          <span className="field-label">Файлы</span>
          <AttachmentList items={attachments} onRemove={onDetach} />
          <AttachmentAdder onAdd={onAttach} />
        </div>

          {note && relations && setRelations && (
            <RelationsSection
              note={note}
              allNotes={allNotes}
              relations={relations}
              setRelations={setRelations}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function RelationsSection({
  note,
  allNotes,
  relations,
  setRelations,
}: {
  note: Note;
  allNotes: Note[];
  relations: Relation[];
  setRelations: React.Dispatch<React.SetStateAction<Relation[]>>;
}) {
  const { add, remove } = useListActions(setRelations);
  const [error, setError] = useState('');

  const byId = useMemo(() => new Map(allNotes.map((n) => [n.id, n])), [allNotes]);
  const exists = (id: string) => byId.has(id);
  const titleOf = (id: string) => byId.get(id)?.title || '(без названия)';

  const parents = getParents(note.id, relations).filter(exists);
  const children = getChildren(note.id, relations).filter(exists);
  const tags = getTags(note.id, relations).filter(exists);
  const links = getLinks(note.id, relations).filter(exists);
  const backlinks = getBacklinks(note.id, relations).filter((b) => exists(b.from));

  const findRel = (from: string, to: string, type: Relation['type']) =>
    relations.find((r) => !r.deleted && r.from === from && r.to === to && r.type === type);

  function addRel(to: string, type: Relation['type']) {
    setError('');
    if (!to || to === note.id) return;
    if (findRel(note.id, to, type)) return;
    if (type === 'child' && wouldCreateCycle(note.id, to, relations)) {
      setError('Нельзя: получится цикл в иерархии.');
      return;
    }
    const now = Date.now();
    add({
      id: uid(),
      from: note.id,
      to,
      type,
      position: type === 'child' ? children.length : 0,
      createdAt: now,
      updatedAt: now,
    });
  }
  function removeRel(from: string, to: string, type: Relation['type']) {
    const r = findRel(from, to, type);
    if (r) remove(r.id);
  }

  // Назначить родителя: создаётся связь parent --child--> эта заметка.
  function addParent(parentId: string) {
    setError('');
    if (!parentId || parentId === note.id) return;
    if (findRel(parentId, note.id, 'child')) return;
    if (wouldCreateCycle(parentId, note.id, relations)) {
      setError('Нельзя: получится цикл в иерархии.');
      return;
    }
    const now = Date.now();
    add({ id: uid(), from: parentId, to: note.id, type: 'child', position: 0, createdAt: now, updatedAt: now });
  }

  const candidates = allNotes.filter((n) => n.id !== note.id);

  return (
    <div className="rel-section">
      <div className="field-label rel-title">Связи</div>
      {error && <p className="rel-error small">{error}</p>}

      <RelGroup
        label="Родители"
        ids={parents}
        titleOf={titleOf}
        candidates={candidates}
        onAdd={addParent}
        onRemove={(pid) => removeRel(pid, note.id, 'child')}
      />
      <RelGroup
        label="Подзаметки"
        ids={children}
        titleOf={titleOf}
        candidates={candidates}
        onAdd={(to) => addRel(to, 'child')}
        onRemove={(to) => removeRel(note.id, to, 'child')}
      />
      <RelGroup
        label="Теги"
        ids={tags}
        titleOf={titleOf}
        candidates={candidates}
        onAdd={(to) => addRel(to, 'tag')}
        onRemove={(to) => removeRel(note.id, to, 'tag')}
      />
      <RelGroup
        label="Ссылки"
        ids={links}
        titleOf={titleOf}
        candidates={candidates}
        onAdd={(to) => addRel(to, 'link')}
        onRemove={(to) => removeRel(note.id, to, 'link')}
      />

      <div className="rel-group">
        <div className="rel-group-head">Беклинки</div>
        {backlinks.length === 0 ? (
          <span className="muted small">—</span>
        ) : (
          <ul className="rel-list">
            {backlinks.map((b) => (
              <li key={`${b.from}-${b.type}`} className="rel-item">
                <span className="rel-name">{titleOf(b.from)}</span>
                <span className="muted small">({b.type})</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function RelGroup({
  label,
  ids,
  titleOf,
  candidates,
  onAdd,
  onRemove,
}: {
  label: string;
  ids: string[];
  titleOf: (id: string) => string;
  candidates: Note[];
  onAdd: (to: string) => void;
  onRemove: (to: string) => void;
}) {
  return (
    <div className="rel-group">
      <div className="rel-group-head">{label}</div>
      {ids.length > 0 && (
        <ul className="rel-list">
          {ids.map((id) => (
            <li key={id} className="rel-item">
              <span className="rel-name">{titleOf(id)}</span>
              <button className="icon-btn rel-del" onClick={() => onRemove(id)} aria-label="Убрать">
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      <select
        className="input rel-add"
        value=""
        onChange={(e) => {
          if (e.target.value) onAdd(e.target.value);
          e.target.value = '';
        }}
      >
        <option value="">+ добавить…</option>
        {candidates.map((n) => (
          <option key={n.id} value={n.id}>
            {n.title || 'Без названия'}
          </option>
        ))}
      </select>
    </div>
  );
}

function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs} ч назад`;
  return new Date(ts).toLocaleDateString('ru-RU');
}
