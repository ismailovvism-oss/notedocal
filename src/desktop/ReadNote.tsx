// Статья другого читателя на странице вычитки (папка native.others(), store.ts «вычитка: статьи других»):
// только читать. Поэтому не NotePane с выключенными кнопками, а отдельный простой вид: шапка «чья» и
// просмотр без кружков ✎ и перестановки абзацев. Замечаний в тексте нет — мост их не показывает.

import type { Note } from '../types';
import { useKb } from '../lib/kb/ui';
import { native } from './native';
import { Preview } from './Preview';

const nothing = () => {};

/** Чья статья: первая папка внутри «Статей других». */
export const ownerOf = (vaultPath: string) => vaultPath.slice((native.others() ?? '').length + 1).split('/')[0];

export function ReadNote({ note }: { note: Note }) {
  const kb = useKb()!;
  const body = note.body ?? '';
  return (
    <div className="dk-note" dir="auto">
      <div className="dk-note-head">
        <span className="dk-spacer" />
        <span className="dk-layer-chip small" title="Статью ведёт другой читатель: править её и писать к ней замечания нельзя">
          {ownerOf(note.vault?.path ?? '')} · только читать
        </span>
      </div>
      <input className="dk-title" readOnly value={note.title} dir="auto" />
      <div className="dk-work read">
        <Preview
          readOnly
          body={body}
          noteId={note.id}
          index={kb.index}
          remarks={[]}
          onApply={nothing}
          fixes={null}
          moving={null}
          onMoveStart={nothing}
          onMoveEnd={nothing}
          onOpenLink={({ target, anchor, heading }) => kb.open(target ? { name: target, anchor, heading } : { id: note.id, anchor, heading })}
          jump={null}
        />
      </div>
      <div className="dk-stat muted small">
        {body.length.toLocaleString('ru')} знаков · {(body.match(/[\p{L}\p{N}]+/gu)?.length ?? 0).toLocaleString('ru')} слов
      </div>
    </div>
  );
}
