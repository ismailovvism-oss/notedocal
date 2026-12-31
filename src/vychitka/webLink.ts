// Веб-замена объекта `link` (QtLink, src/desktop/native.ts) для страницы «Базы» в обычном браузере.
//
// В настольной «Базе» слоты отвечают baza.py и papka.py: список файлов, чтение, запись, перенос,
// корзина, папки, снимки вычитки. Здесь на их месте — то же самое поверх сменного хранилища
// (./store.ts). Слоты называются и отвечают так же (JSON-строка; ошибка — {"error": …}), поэтому
// страница (DesktopApp, useVault, NotePane) не знает, что окна Qt нет.
//
// Режим страницы — у хранилища (store.mode), решён при входе; attachWeb передаёт его странице
// (native.reviewOnly()), а с ним — папку слоёв (native.layers(): дерево кладёт её отдельно под статьями,
// у слоя нет «Сдать автору») и папку статей других читателей (native.others(): только читать). В режиме вычитки перенос, удаление и папки отвечают «недоступно».
// Чего в браузере нет вообще: голос, кнопки Claude, орфография, вложения, «открыть файл с диска».
// Они отвечают «недоступно» — кнопки к ним скрыты (native.available() в браузере ложно), а если
// что-то всё же вызовется, это сообщение в плашке страницы, а не исключение в консоли.

import { attachNative, type QtLink, type WebStores } from '../desktop/native.ts';
import { REVIEW_ONLY, StoreConflict, type Store } from './store.ts';

const NOT_HERE = 'В браузере это недоступно';

/** Подключить страницу к хранилищу: веб-замена окна, режим (вычитка или личная база) и слои — одним местом. */
export function attachWeb(store: Store, stores?: WebStores) {
  attachNative(createWebLink(store), { web: true, reviewOnly: store.mode === 'review', layers: store.layers, others: store.others, stores });
}

type Cb = (s: string) => void;
const none = { connect: () => {} };

/** Путь статьи для снимков: страница присылает его с именем хранилища впереди (`${info.path}/…`). */
const relOf = (title: string, path: string) => (path.startsWith(title + '/') ? path.slice(title.length + 1) : path);

export function createWebLink(store: Store): QtLink {
  // версия каждого файла, какой мы видели последней: от неё и правит страница
  const versions = new Map<string, string>();

  /** Ответ слота: результат — JSON; любая ошибка — {error}, а не исключение. */
  const reply = (cb: Cb, job: () => Promise<unknown>) => {
    job().then(
      (r) => cb(JSON.stringify(r ?? { ok: true })),
      (e: unknown) => cb(JSON.stringify({ error: e instanceof Error ? e.message : String(e) })),
    );
  };
  const refuse = (cb: Cb, why = NOT_HERE) => cb(JSON.stringify({ error: why }));
  /** Слот личной базы: в режиме вычитки — отказ, как раньше. */
  const base = (cb: Cb, job: () => Promise<unknown>) => (store.mode === 'base' ? reply(cb, job) : refuse(cb, REVIEW_ONLY));
  /** Версии под путём (файл или папка со всем, что в ней). */
  const under = (p: string, dir: string) => p === dir || p.startsWith(dir + '/');

  // изменения со стороны: хранилище сообщает — страница получает то же событие, что от окна Qt
  const onVault = new Set<Cb>();
  store.subscribe?.((c) => {
    for (const p of c.removed) versions.delete(p);
    const s = JSON.stringify({
      changed: c.changed.map((e) => ({ path: e.path, kind: e.kind, ...(e.mtime !== undefined ? { mtime: e.mtime } : {}), ...(e.size !== undefined ? { size: e.size } : {}) })),
      removed: c.removed,
    });
    for (const cb of onVault) cb(s);
  });

  return {
    message: none,
    voiceEvent: none,
    processed: none,
    command: none,
    attached: none,
    vaultEvent: { connect: (cb) => void onVault.add(cb) },
    openFiles: none,
    send: () => {},
    attach: () => {},
    attachLocal: () => {},
    attachData: () => {},
    localUrl: (_s, cb) => cb(''),
    reveal: () => {},
    vaultReveal: () => {},
    vaultUpload: () => {},
    vaultDownload: () => {},
    voice: () => {},
    process: () => {},
    mics: (cb) => cb(JSON.stringify({ default: '', list: [] })),
    ready: (cb) => cb(true),

    // --- файлы хранилища ---
    vaultInfo: (cb) => cb(JSON.stringify({ path: store.title, name: store.title, recent: [] })),
    vaultChoose: (cb) => refuse(cb),
    vaultOpen: (_p, cb) => refuse(cb),
    vaultScan: (cb) =>
      reply(cb, async () => {
        const list = await store.list();
        for (const e of list) if (e.kind === 'md' && e.version !== undefined) versions.set(e.path, e.version);
        return list.map((e) => ({ path: e.path, kind: e.kind, ...(e.mtime !== undefined ? { mtime: e.mtime } : {}), ...(e.size !== undefined ? { size: e.size } : {}) }));
      }),
    vaultRead: (paths, cb) =>
      reply(cb, async () => {
        const got = await store.read(JSON.parse(paths) as string[]);
        const out: Record<string, string> = {};
        for (const [p, f] of Object.entries(got)) {
          versions.set(p, f.version);
          out[p] = f.text;
        }
        return out;
      }),
    vaultWrite: (s, cb) =>
      reply(cb, async () => {
        const { path, text } = JSON.parse(s) as { path: string; text: string };
        try {
          const r = await store.write(path, text, versions.get(path) ?? null);
          versions.set(path, r.version);
          return { mtime: r.mtime };
        } catch (e) {
          if (e instanceof StoreConflict) throw new Error('Файл успели изменить в другом месте — обновите страницу (F5), чтобы не потерять чужие правки');
          throw e;
        }
      }),
    // как papka.py: перенос — {from, to}, на месте `to` уже что-то есть — ошибка «уже есть: …»;
    // удаление — в корзину `.trash/`; папка — завести (уже есть — ничего). Ответ — {ok: true}.
    vaultMove: (s, cb) =>
      base(cb, async () => {
        const { from, to } = JSON.parse(s) as { from: string; to: string };
        await store.move(from, to);
        // перенос содержимое не меняет — версии едут следом, и правка на новом месте идёт без отказа
        for (const [p, v] of [...versions]) {
          if (!under(p, from)) continue;
          versions.delete(p);
          versions.set(to + p.slice(from.length), v);
        }
        return { ok: true };
      }),
    vaultDelete: (path, cb) =>
      base(cb, async () => {
        await store.remove(path);
        for (const p of [...versions.keys()]) if (under(p, path)) versions.delete(p);
        return { ok: true };
      }),
    vaultMkdir: (path, cb) => base(cb, () => store.mkdir(path).then(() => ({ ok: true }))),
    vaultImport: (cb) => cb('[]'),
    vaultImportData: (_s, cb) => refuse(cb),

    // --- .md вне хранилища: в вебе их нет ---
    extPending: (cb) => cb('[]'),
    extRead: (_p, cb) => refuse(cb),
    extWrite: (_s, cb) => refuse(cb),
    extRename: (_s, cb) => refuse(cb),
    extMove: (_s, cb) => refuse(cb),
    extReveal: () => {},

    // --- вычитка: снимки (baza.py reviewState / reviewAccept / reviewKeep) ---
    reviewState: (path, cb) =>
      reply(cb, async () => (await store.getReview(relOf(store.title, path))) ?? { lock: false, before: null, after: null }),
    reviewAccept: (path, cb) => reply(cb, () => store.dropReviewBefore(relOf(store.title, path)).then(() => ({ ok: true }))),
    reviewKeep: (s, cb) =>
      reply(cb, async () => {
        const k = JSON.parse(s) as { path: string; was: string; before: string };
        try {
          await store.putReviewBefore(relOf(store.title, k.path), k.was, k.before);
        } catch (e) {
          if (e instanceof StoreConflict) return { error: 'снимок «до» уже другой — обновите заметку' };
          throw e;
        }
        return { ok: true };
      }),
  };
}
