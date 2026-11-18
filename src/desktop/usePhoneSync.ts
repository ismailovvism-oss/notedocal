// Телефон в окне «База»: исполняет сверку хранилища-папки с облаком notedocal (решение —
// src/lib/kb/phone.ts). Копия заметки — облачная заметка: её видит и правит приложение на
// телефоне. Сверка идёт сама через секунду после любых изменений с обеих сторон, только когда
// облако уже сверено (иначе плодились бы двойники).
//
// «Зеркало» (отмечено всё хранилище): копии лежат на телефоне в папках с теми же названиями, что
// в хранилище; переложили или удалили на телефоне — то же происходит с файлом (удалённое — в
// корзину хранилища). Без зеркала копии отдельных заметок и папок собираются в «🗄 <хранилище>».
//
// Файлы: «только текст» — вложение-название с пометкой «на компьютере» (local), «текст и
// файлы» — файл загружается в облако (vaultFile — какой это `![[…]]`). Файл, прикреплённый на
// телефоне, скачивается в `_файлы/` хранилища и встаёт в текст `![[имя]]`.

import { useEffect, useRef, useState } from 'react';
import type { Attachment, Note, Relation } from '../types';
import { uid } from '../lib/storage';
import {
  dirKey,
  embeddedFiles,
  folderKey,
  isMirror,
  pathKey,
  phoneMode,
  planPhoneSync,
  skipDir,
  staleFolders,
  vaultDirFor,
  type PhoneFlags,
  type PhoneMode,
  type VaultSync,
} from '../lib/kb/phone';
import { baseName, dirName, mimeOf } from '../lib/kb/vault';
import { vaultApi } from './native';
import { sendBridge } from './bridge';
import type { Vault } from './useVault';

const FLAGS = '.zametki/телефон.json';
/** Файл пропал — копию убирать не сразу: редактор мог сохранить его «удалить и создать заново». */
const DROP_AFTER = 10_000;

/** Столько заметок разом удаляется без вопроса; больше — похоже на беду, а не на волю хозяина. */
const MASS = 5;

export interface PhoneSync {
  /** Отметки папок и отдельных файлов: путь → режим (`''` — всё хранилище). */
  folders: PhoneFlags;
  setFolder: (dir: string, mode: PhoneMode | 'off' | null) => void;
  /** Зеркало: отмечено всё хранилище — на телефоне те же папки и заметки. */
  mirror: boolean;
  /** Отметки прочитаны, хранилище и облако сверены: можно забирать новое с телефона. */
  ready: boolean;
  /** Что сейчас делается — для строки состояния. */
  busy: string;
}

export function usePhoneSync(
  vault: Vault,
  cloud: Note[],
  setCloud: React.Dispatch<React.SetStateAction<Note[]>>,
  relations: Relation[],
  addRelation: (r: Relation) => void,
  removeRelation: (id: string) => void,
  ready: boolean,
): PhoneSync {
  const [folders, setFolders] = useState<PhoneFlags>({});
  const [busy, setBusy] = useState('');
  const inflight = useRef(new Set<string>());

  // отметки папок — файл в хранилище (читаются ниже, рядом со сверкой)
  const setFolder = (dir: string, mode: PhoneMode | 'off' | null) => {
    const next = { ...folders };
    if (mode) next[dir] = mode;
    else delete next[dir];
    setFolders(next);
    void vaultApi.write(FLAGS, JSON.stringify(next, null, 1));
  };

  /** Записать копию с явным временем: `cloudAt` = updatedAt — наша запись не «правка с телефона». */
  const putCopy = (c: Note, sync: Omit<VaultSync, 'cloudAt'>) => {
    const t = Date.now();
    const next = { ...c, updatedAt: t, deleted: false, vaultSync: { ...sync, cloudAt: t } };
    setCloud((list) => (list.some((n) => n.id === c.id) ? list.map((n) => (n.id === c.id ? next : n)) : [next, ...list]));
  };

  // папка «🗄 <хранилище>» в облаке — туда кладутся копии, телефон видит их там
  // у каждого хранилища своя: запомненная — пока облако не принесло созданную
  const folderIds = useRef(new Map<string, string>());
  const ensureFolder = (name: string, list: Note[]) => {
    const title = `🗄 ${name}`;
    const f = list.find((n) => !n.deleted && n.type === 'folder' && n.title === title);
    if (f) {
      folderIds.current.set(title, f.id);
      return f.id;
    }
    const known = folderIds.current.get(title);
    if (known) return known;
    const id = uid();
    const now = Date.now();
    setCloud((l) => [{ id, title, body: '', type: 'folder', date: null, createdAt: now, updatedAt: now }, ...l]);
    folderIds.current.set(title, id);
    return id;
  };
  // зеркало: облачная папка для папки хранилища, заведённая в этом круге (облако её ещё не принесло)
  const dirIds = useRef(new Map<string, string>());
  // много копий разом осталось без файла: что ответил хозяин (null — ещё не спрашивали)
  const massDrop = useRef<boolean | null>(null);
  /** Поправить отметку сверки копии. Правку с телефона ещё не забрали — не трогать: запись
   *  затёрла бы её; раскладка запомнится на следующем круге. */
  const patchSync = (id: string, patch: Partial<VaultSync>) =>
    setCloud((list) =>
      list.map((n) => {
        const s = n.vaultSync as VaultSync | undefined;
        if (n.id !== id || !s || n.deleted || n.updatedAt > s.cloudAt) return n;
        const t = Date.now();
        return { ...n, updatedAt: t, vaultSync: { ...s, ...patch, cloudAt: t } };
      }),
    );
  const bury = (id: string) => setCloud((list) => list.map((n) => (n.id === id ? { ...n, deleted: true, updatedAt: Date.now() } : n)));
  // с какого времени копии больше нечего отражать
  const gone = useRef(new Map<string, number>());
  const running = useRef(false);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // сверка — только когда хранилище прочитано целиком и отметки папок загружены: пустой или
  // прошлый список (запуск, смена хранилища) выглядел бы как «все файлы удалены»
  const [flagsFor, setFlagsFor] = useState('');
  useEffect(() => {
    if (!vault.info) return;
    const path = vault.info.path;
    vaultApi
      .read([FLAGS])
      .then((r) => setFolders(r[FLAGS] ? JSON.parse(r[FLAGS]) : {}))
      .catch(() => setFolders({}))
      .finally(() => setFlagsFor(path));
  }, [vault.info]);
  const canRun = !!vault.info && vault.loaded && !vault.loading && flagsFor === vault.info.path && ready;
  useEffect(() => {
    if (!canRun) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void run(), 1000);
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.notes, cloud, relations, folders, canRun]);

  async function run() {
    if (running.current) return;
    running.current = true;
    try {
      await step();
    } finally {
      running.current = false;
    }
  }

  async function step() {
    const { name, path: vaultId } = vault.info!;
    const mirror = isMirror(folders);
    const plan = planPhoneSync(vaultId, vault.notes, cloud, folders, uid, relations);
    const skipped = plan.skip.map((x) => `«${x.note.title}» ${x.reason}`).join('; ');
    const syncOf = (c: Note) => c.vaultSync as VaultSync;

    // --- облачные папки зеркала: что есть сейчас ---
    const alive = new Map(cloud.filter((n) => !n.deleted).map((n) => [n.id, n]));
    const upOf = new Map<string, string>();
    for (const r of relations) if (!r.deleted && r.type === 'child' && alive.has(r.from) && !upOf.has(r.to)) upOf.set(r.to, r.from);
    const mdByPath = new Map(vault.notes.filter((n) => n.id.startsWith('v:')).map((n) => [n.vault!.path, n]));
    /** Под чем на телефоне лежит содержимое папки хранилища: под копией заметки `dir.md` (у неё
     *  дочерние) или в облачной папке с тем же названием. make — завести папку, если такой нет.
     *  null — верхний уровень; undefined — папки нет (и заводить не просили). */
    const parentFor = (dir: string, make: boolean): string | null | undefined => {
      if (!dir) return null;
      const pair = mdByPath.get(dir + '.md');
      if (pair?.cloud && phoneMode(pair, folders)) return pair.cloud;
      const key = folderKey(baseName(dir));
      if (!key) return null;
      const up = parentFor(dirName(dir), make);
      if (up === undefined) return undefined;
      const memo = `${vaultId}\n${dir}`;
      const fits = [...alive.values()].filter((n) => n.type === 'folder' && folderKey(n.title) === key && (upOf.get(n.id) ?? null) === up);
      const hit = fits.find((n) => n.vaultDir?.vault === vaultId && n.vaultDir.path === dir) ?? fits.find((n) => !n.vaultDir) ?? fits[0];
      if (hit) {
        // прежняя папка телефона с тем же названием — она и есть отражение: отметить
        // (сравнение по ключу: две папки, что отличаются лишь регистром, не перетягивают отметку каждый круг)
        if (make && (hit.vaultDir?.vault !== vaultId || dirKey(hit.vaultDir.path) !== dirKey(dir))) {
          setCloud((l) => l.map((n) => (n.id === hit.id ? { ...n, vaultDir: { vault: vaultId, path: dir }, updatedAt: Date.now() } : n)));
        }
        dirIds.current.set(memo, hit.id);
        return hit.id;
      }
      const known = dirIds.current.get(memo);
      // заведена в этом круге — облако её ещё не принесло; если принесло удалённой — заводить заново
      if (known && !cloud.some((n) => n.id === known)) return known;
      if (!make) return undefined;
      const id = uid();
      const now = Date.now();
      setCloud((l) => [{ id, title: baseName(dir), body: '', type: 'folder', date: null, createdAt: now, updatedAt: now, vaultDir: { vault: vaultId, path: dir } }, ...l]);
      if (up) addRelation({ id: uid(), from: up, to: id, type: 'child', position: 0, createdAt: now, updatedAt: now });
      dirIds.current.set(memo, id);
      return id;
    };
    /** Копии — один родитель: тот, что нужен; остальные связи «в папке» снять. */
    const relink = (cid: string, parent: string | null) => {
      let has = false;
      for (const r of relations) {
        if (r.deleted || r.type !== 'child' || r.to !== cid) continue;
        if (parent && r.from === parent && !has) has = true;
        else removeRelation(r.id);
      }
      const now = Date.now();
      if (parent && !has) addRelation({ id: uid(), from: parent, to: cid, type: 'child', position: 0, createdAt: now, updatedAt: now });
    };
    /** Пустые папки хранилища — тоже на телефон; отражения без своей папки — убрать. */
    const tidyFolders = () => {
      const live = new Set<string>();
      for (const n of vault.notes) {
        if (!n.id.startsWith('d:')) continue;
        const dir = n.vault!.path;
        if (skipDir(dir) || mdByPath.has(dir + '.md')) continue;
        if (!phoneMode({ ...n, vault: { path: `${dir}/x.md` } }, folders)) continue;
        live.add(dir);
      }
      for (const dir of [...live].sort()) parentFor(dir, true);
      for (const f of staleFolders(vaultId, cloud, relations, live)) bury(f.id);
      // прежняя общая папка «🗄 хранилище» зеркалу не нужна
      const old = cloud.find((n) => !n.deleted && n.type === 'folder' && n.title === `🗄 ${name}`);
      if (old && !relations.some((r) => !r.deleted && r.type === 'child' && r.from === old.id && alive.has(r.to))) bury(old.id);
    };

    // копии без файла: убрать, только если файла нет дольше DROP_AFTER
    const now = Date.now();
    const dropIds = new Set(plan.drop.map((c) => c.id));
    for (const id of [...gone.current.keys()]) if (!dropIds.has(id)) gone.current.delete(id);
    for (const id of dropIds) if (!gone.current.has(id)) gone.current.set(id, now);
    let drop = plan.drop.filter((c) => now - gone.current.get(c.id)! >= DROP_AFTER);
    if (drop.length < plan.drop.length) {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void run(), DROP_AFTER + 500);
    }
    // много копий разом осталось без файла — похоже на беду с папкой (не подключён диск, папку
    // подменили), а не на удаление: с телефона без слова хозяина не убирать
    let held = '';
    const have = new Set(vault.notes.map((n) => n.vault?.path));
    const lost = drop.filter((c) => !have.has(syncOf(c).path));
    const copies = cloud.filter((c) => !c.deleted && (c.vaultSync as VaultSync | undefined)?.vault === vaultId).length;
    if (lost.length > MASS && lost.length > copies / 2) {
      if (massDrop.current === null) {
        massDrop.current = confirm(`В папке на компьютере не стало сразу ${lost.length} заметок. Убрать их и с телефона?\n\nОтмена — на телефоне оставить как есть.`);
      }
      if (!massDrop.current) {
        drop = drop.filter((c) => have.has(syncOf(c).path));
        held = `в папке не видно ${lost.length} заметок — на телефоне они оставлены`;
      }
    } else if (!lost.length) massDrop.current = null;

    const rest = held || (skipped ? `не на телефон: ${skipped}` : '');
    const calm = !plan.assign.length && !plan.push.length && !plan.pull.length && !plan.baseline.length && !drop.length;
    if (calm && !plan.place.length && !plan.settle.length && !plan.move.length && !plan.trash.length) {
      if (mirror) tidyFolders();
      // файлы с телефона к копиям — скачать (каждую сверку: вдруг прикрепили)
      await fetchPhoneFiles();
      return setBusy(rest);
    }
    setBusy('сверяю с телефоном…');
    const errors: string[] = [];
    // постоянный id — в заголовок файла; отправка — на следующем круге (время файла сменится)
    for (const a of plan.assign) await vault.update(a.id, { cloud: a.cloud }).catch((e) => errors.push((e as Error).message));
    for (const b of plan.baseline) putCopy(b.copy, { ...syncOf(b.copy), at: b.at });
    for (const { note, copy } of plan.pull) {
      const { title, body, tags, props, aliases } = copy;
      // не записалось в файл — копию не отмечать сверенной: попробуется на следующем круге
      const ok = await vault.update(note.id, { title, body, tags, props, aliases }).then(
        () => true,
        (e) => (errors.push(`«${note.title}»: ${(e as Error).message}`), false),
      );
      if (ok) putCopy(copy, { ...syncOf(copy), at: -1 });
    }
    // зеркало: в какой папке копия окажется после этого круга
    const dirAfter = new Map<string, string>([...plan.place.map((p) => [p.cloud, dirKey(p.dir)] as const), ...plan.settle.map((p) => [p.cloud, p.dir] as const)]);
    const fid = plan.push.length && !mirror ? ensureFolder(name, cloud) : null;
    for (const { note, cloud: cid, mode } of plan.push) {
      const prev = cloud.find((c) => c.id === cid);
      const names = embeddedFiles(note.body ?? '');
      // файлы: «текст» — названия; «с файлами» — что уже загружено, остальное догрузится ниже
      const keep = (prev?.attachments ?? []).filter((a) => a.vaultFile && names.includes(a.vaultFile) && !a.local && mode === 'files');
      const attachments: Attachment[] =
        mode === 'files'
          ? keep
          : names.map((n) => ({ id: `vf:${n}`, name: n, size: 0, type: mimeOf(n), url: `local:${n}`, path: fileRel(n) ?? n, createdAt: 0, local: true, vaultFile: n }));
      // загруженные, которые больше не нужны (сняли «с файлами», убрали из текста) — стереть
      for (const a of prev?.attachments ?? []) if (a.vaultFile && !a.local && !keep.includes(a) && a.path) sendBridge({ op: 'rmfile', path: a.path });
      const { title, body, tags, props, aliases, type } = note;
      const copy: Note = {
        ...(prev ?? {}),
        id: cid,
        title,
        body,
        tags,
        props,
        aliases,
        type: type ?? 'note',
        date: null,
        createdAt: prev?.createdAt ?? Date.now(),
        updatedAt: 0,
        attachments: [...attachments, ...(prev?.attachments ?? []).filter((a) => !a.vaultFile)],
      };
      const dir = dirAfter.get(cid) ?? (prev && !prev.deleted ? (prev.vaultSync as VaultSync | undefined)?.dir : undefined);
      putCopy(copy, { vault: vaultId, path: note.vault!.path, at: note.updatedAt, mode, ...(dir !== undefined ? { dir } : {}) });
      // без зеркала — в папку «🗄 хранилище», если копия ещё ни в какой папке
      if (fid && !relations.some((r) => !r.deleted && r.type === 'child' && r.to === cid)) {
        addRelation({ id: uid(), from: fid, to: cid, type: 'child', position: 0, createdAt: Date.now(), updatedAt: Date.now() });
      }
      if (mode === 'files') for (const n of names) if (!keep.some((a) => a.vaultFile === n)) void uploadFile(cid, n);
    }
    for (const c of drop) {
      gone.current.delete(c.id);
      // на телефоне к ней прикрепили файл, а скачать его не успели — не стирать: заметка
      // остаётся в облаке обычной (не копией), с файлом
      if ((c.attachments ?? []).some((a) => !a.local && !a.vaultFile && a.path)) {
        setCloud((list) => list.map((n) => (n.id === c.id ? { ...n, vaultSync: undefined, updatedAt: Date.now() } : n)));
        continue;
      }
      for (const a of c.attachments ?? []) if (!a.local && a.path) sendBridge({ op: 'rmfile', path: a.path });
      // надгробие — без отметки копии: вернули файл из корзины — копия оживёт, а не «удалено на телефоне»
      setCloud((list) => list.map((n) => (n.id === c.id ? { ...n, deleted: true, vaultSync: undefined, updatedAt: Date.now() } : n)));
    }

    // --- зеркало: удалённое на телефоне — в корзину хранилища ---
    let trash = plan.trash;
    if (
      trash.length > MASS &&
      !confirm(`На телефоне удалено сразу ${trash.length} заметок. Убрать их и на компьютере (в корзину хранилища)?\n\nОтмена — вернуть их на телефон.`)
    ) {
      for (const { note, copy } of trash) putCopy(copy, { ...syncOf(copy), at: note.updatedAt });
      trash = [];
    }
    for (const { note, copy } of trash) {
      const ok = await vault.remove(note.id).then(
        () => true,
        (e) => (errors.push(`«${note.title}»: ${(e as Error).message}`), false),
      );
      // приказ исполнен: вернут файл из корзины — копия оживёт
      if (ok) setCloud((list) => list.map((n) => (n.id === copy.id ? { ...n, vaultSync: undefined, updatedAt: Date.now() } : n)));
    }

    // --- зеркало: раскладка по папкам ---
    const sent = new Set(plan.push.map((p) => p.cloud));
    for (const p of plan.place) {
      relink(p.cloud, parentFor(p.dir, true) ?? null);
      if (!sent.has(p.cloud)) patchSync(p.cloud, { dir: dirKey(p.dir) });
    }
    for (const p of plan.settle) if (!sent.has(p.cloud)) patchSync(p.cloud, { dir: p.dir });
    // переложили на телефоне — файл следом
    const dirs = vault.notes.filter((n) => n.id.startsWith('d:')).map((n) => n.vault!.path);
    const left = new Map<string, string[]>();
    for (const { note, copy, titles, parent } of plan.move) {
      const from = dirName(note.vault!.path);
      const to = vaultDirFor(titles, dirs, [...mdByPath.keys()]);
      const ok =
        to === from ||
        (await vault.move(note.id, to).then(
          () => true,
          (e) => (errors.push(`«${note.title}»: ${(e as Error).message}`), false),
        ));
      if (!ok) continue;
      relink(copy.id, parent);
      patchSync(copy.id, { dir: pathKey(titles), path: (to ? to + '/' : '') + baseName(note.vault!.path) });
      if (to !== from) left.set(from, [...(left.get(from) ?? []), note.vault!.path]);
    }
    // папка хранилища опустела оттого, что на телефоне её переименовали или убрали (там её
    // больше нет) — не оставлять пустую: она вернулась бы на телефон двойником
    for (const [dir, moved] of left) {
      if (!dir || vault.notes.some((n) => n.vault && n.vault.path.startsWith(dir + '/') && !moved.includes(n.vault.path))) continue;
      if (parentFor(dir, false) !== undefined) continue;
      await vault.remove('d:' + dir).catch(() => {});
    }
    if (errors.length) setBusy(`не сверено с телефоном: ${errors.join('; ')}`);
    else setBusy(rest);
  }

  /** Путь файла в хранилище по имени из `![[имя]]` (сначала в `_файлы/`). */
  function fileRel(name: string): string | undefined {
    const files = vault.notes.filter((n) => n.vault?.mime && baseName(n.vault.path) === name);
    return (files.find((n) => n.vault!.path.startsWith('_файлы/')) ?? files[0])?.vault?.path;
  }

  async function uploadFile(cid: string, name: string) {
    const key = `${cid}:${name}`;
    const rel = fileRel(name);
    if (!rel || inflight.current.has(key)) return;
    inflight.current.add(key);
    setBusy(`загружаю на телефон: ${name}`);
    const r = await vaultApi.upload(rel);
    inflight.current.delete(key);
    setBusy('');
    const a = r.attachments[0];
    if (!a) return;
    setCloud((list) =>
      list.map((c) => {
        if (c.id !== cid) return c;
        const t = Date.now();
        const s = c.vaultSync as VaultSync;
        return { ...c, attachments: [...(c.attachments ?? []).filter((x) => x.vaultFile !== name), { ...a, vaultFile: name }], updatedAt: t, vaultSync: { ...s, cloudAt: t } };
      }),
    );
  }

  /** Прикрепили файл к копии на телефоне — скачать в хранилище и встроить в текст заметки. */
  async function fetchPhoneFiles() {
    for (const c of cloud) {
      const s = c.vaultSync as VaultSync | undefined;
      if (!s || c.deleted || s.vault !== vault.info?.path) continue;
      for (const a of c.attachments ?? []) {
        if (a.vaultFile || a.local || !a.path) continue;
        const key = `dl:${c.id}:${a.id}`;
        if (inflight.current.has(key)) continue;
        inflight.current.add(key);
        setBusy(`скачиваю с телефона: ${a.name}`);
        const r = await vaultApi.download(a.path, a.name);
        setBusy('');
        const rel = r.paths?.[0];
        if (!rel) {
          inflight.current.delete(key);
          continue;
        }
        // дописать к тексту, какой он на диске сейчас: пока качалось, его могли поправить
        const note = vault.notes.find((n) => n.cloud === c.id);
        if (note) await vault.append(note.id, `![[${baseName(rel)}]]`).catch(() => {});
        setCloud((list) =>
          list.map((x) => {
            if (x.id !== c.id) return x;
            const t = Date.now();
            const vs = x.vaultSync as VaultSync;
            return {
              ...x,
              attachments: (x.attachments ?? []).map((y) => (y.id === a.id ? { ...y, vaultFile: baseName(rel) } : y)),
              updatedAt: t,
              vaultSync: { ...vs, cloudAt: t },
            };
          }),
        );
      }
    }
  }

  return { folders, setFolder, mirror: isMirror(folders), ready: canRun, busy };
}
