// Доменные типы приложения notedocal (заметки + задачи + календарь)

/** Вложение (файл), загруженное в Firebase Storage. В записи храним только
 *  метаданные и ссылку; сами байты лежат в облачном хранилище. */
export interface Attachment {
  id: string;
  /** Имя файла для показа. */
  name: string;
  /** Размер в байтах. */
  size: number;
  /** MIME-тип (image/png, application/pdf …). */
  type: string;
  /** Публичная ссылка на скачивание (getDownloadURL). */
  url: string;
  /** Путь в Storage — нужен для удаления. У файла «на компьютере» — путь на диске. */
  path: string;
  createdAt: number;
  /** Файл не в облаке, а на компьютере (окно «База», большие файлы): `path` — где он лежит,
   *  `url` — `local:<id>`; открыть можно только в окне на том компьютере. */
  local?: boolean;
  /** У облачной копии заметки хранилища: какой встроенный файл (`![[имя]]`) это вложение. */
  vaultFile?: string;
}

/** Задача из списка дел. */
export interface Task {
  id: string;
  title: string;
  done: boolean;
  /** Дата выполнения в формате YYYY-MM-DD (григорианская) либо null. */
  due: string | null;
  priority: 'low' | 'normal' | 'high';
  createdAt: number;
  /** Время последнего изменения — для слияния при синхронизации. */
  updatedAt: number;
  /** Мягкое удаление (надгробие) — чтобы удаление доезжало до других устройств. */
  deleted?: boolean;
}

/** Способ связи в карточке персоны. */
export type ContactType = 'phone' | 'whatsapp' | 'telegram' | 'email' | 'other';

/** Один контакт: тип + значение (номер/ник/почта) + необязательная подпись. */
export interface ContactMethod {
  type: ContactType;
  value: string;
  label?: string;
}

/** Роль заметки в системе организации. Любая заметка — это Note; роль задаётся
 *  типом, а не отдельной сущностью. Person/location — карточки контактов и мест. */
export type NoteType =
  | 'note'
  | 'folder'
  | 'tag'
  | 'moc'
  | 'concept'
  | 'source'
  | 'person'
  | 'location'
  | 'document'
  | 'credential'
  /** Комментарий к фрагменту или набору: цели — в props.к (docs/ЗАМЕТКИ.md, 3.1). */
  | 'comment'
  /** Набор кусков из разных заметок: текст — встраивания `![[…#^метка]]`. */
  | 'set'
  | 'schema'
  | 'view';

/** Текстовая заметка (универсальная единица знаний). */
export interface Note {
  id: string;
  title: string;
  body: string;
  /** Роль заметки. Для старых заметок без поля — считается 'note'. */
  type?: NoteType;
  /** Необязательная привязка к дню (YYYY-MM-DD). */
  date: string | null;
  /** Время HH:mm (для записей дневника здоровья и др.). */
  time?: string;
  /** Если задано — заметка является записью дневника здоровья (её вид). */
  health?: HealthKind;
  /** Код показателя или препарата из lib/metrics.json (ldl, weight, mounjaro). */
  code?: string;
  /** Значение замера или анализа. */
  value?: number;
  /** Второе число замера — диастолическое давление. */
  value2?: number;
  /** Сила симптома, 0–10. */
  severity?: number;
  /** Курс препарата (health 'course'): доза одной инъекции, «7.5 мг». */
  dose?: string;
  /** Курс: периодичность в днях (7 — раз в неделю). */
  everyDays?: number;
  /** Курс: сколько доз в упаковке (ручке). */
  dosesPerPen?: number;
  /** Курс: дата первой дозы из текущей упаковки (YYYY-MM-DD). */
  penStart?: string;
  /** Телефон (устаревшее одиночное поле; заменено на contacts). */
  phone?: string;
  /** Список способов связи (телефоны, мессенджеры, почта) для персоны. */
  contacts?: ContactMethod[];
  /** Адрес свободным текстом (для персоны или локации). */
  address?: string;
  /** Город локации — по нему места группируются в справочнике. */
  city?: string;
  /** Привязка адреса персоны к локации (id заметки типа location). */
  locationId?: string | null;
  /** Категория (локация) или вид документа (Паспорт/ВНЖ/ИНН…). */
  category?: string;
  /** Номер документа. */
  docNumber?: string;
  /** Срок действия документа (YYYY-MM-DD). У номера телефона — когда линия
   *  закроется без пополнения. */
  expires?: string;
  /** Где задействован (у документа «Номер телефона»): WhatsApp, Telegram, банки… */
  usedIn?: string[];
  /** Логин (для типа credential — пароля). */
  login?: string;
  /** Секрет: для credential — ЗАШИФРОВАННЫЙ пароль (мастер-паролем, E2E). */
  secret?: string;
  /** Прикреплённые файлы (Firebase Storage). */
  attachments?: Attachment[];
  /** Теги-пути Obsidian: 'тип/довод', 'тема/таухид/сыфаты' — свойство tags frontmatter.
   *  Теги из текста (`#тема/фикх`) сюда не пишутся: их достаёт разборщик (src/lib/kb). */
  tags?: string[];
  /** Другие имена заметки, в том числе постоянный id кирпича 'к-0412'. Ссылка по ним находит заметку. */
  aliases?: string[];
  /** Прочие свойства frontmatter: чьё, надёжность, места, связи (доказывает: ["[[…]]"]), к… */
  props?: Record<string, unknown>;
  /** Быстрые заметки (вкладка «Быстрые» и окно zametki): версии текста по имени
   *  («оригинал», «очищено», «связно», «склеено», «перевод-ru»…). body — текущая версия. */
  versions?: Record<string, string>;
  currentVersion?: string;
  /** Язык быстрой заметки: ru, ar, ar-dia, en. */
  lang?: string;
  /** Заказ окну на компьютере: очистить, собрать, перевести, распознать звук.
   *  Окно выполняет, кладёт новую версию и ставит null. */
  request?: QuickRequest | null;
  /** Почему последний заказ не удался — показывается в приложении. */
  requestError?: string;
  /** Диктовка из приложения в эту заметку: запись в хранилище, в тексте — метка `%%🎤:id%%`.
   *  Окно распознаёт и ставит текст на место метки (секретарь, notesBridge, команда dictated). */
  dictations?: { id: string; path: string; type: string; lang: string; at: number }[];
  /** Что распознано по диктовкам (id → текст): поле правки, открытое со старым текстом, подставит сам. */
  voiceResults?: Record<string, string>;
  /** Заметка из хранилища-папки на компьютере (окно «База», src/lib/kb/vault.ts), не из облака:
   *  путь файла; у не-md файла (PDF и т.п.) — его вид; `front`/`key` — заголовок файла как был,
   *  чтобы не переписывать его без нужды. В облако не уходит. */
  vault?: { path: string; mime?: string; front?: string; key?: string };
  /** «📱 На телефон» у заметки хранилища: только текст, текст и файлы, или «не надо» (хоть папка
   *  и отмечена). Нет — как у папки (src/lib/kb/phone.ts). */
  toPhone?: 'text' | 'files' | 'off';
  /** Постоянный id облачной копии заметки хранилища (не меняется при переименовании файла). */
  cloud?: string;
  /** У облачной копии: откуда она и с какими версиями сверялась (src/lib/kb/phone.ts, VaultSync). */
  vaultSync?: { vault: string; path: string; at: number; cloudAt: number; mode: 'text' | 'files'; dir?: string };
  /** У облачной папки: какой папке хранилища она отвечает («зеркало», src/lib/kb/phone.ts). */
  vaultDir?: { vault: string; path: string };
  /** Показывать ли в базе знаний (окно «База»): true/false — решение хозяина, сильнее правил
   *  по роли и папке; нет поля — по правилам (src/lib/kb/scope.ts). */
  inBase?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Мягкое удаление (надгробие) — чтобы удаление доезжало до других устройств. */
  deleted?: boolean;
}

/** Что заказано окну «Быстрые заметки» на компьютере (там Claude и движки распознавания). */
export interface QuickRequest {
  kind: 'clean' | 'connect' | 'translate' | 'transcribe';
  /** Для translate — на какой язык: ru, ar, en. */
  to?: string;
  /** Когда заказано, мс. */
  at: number;
}

/** Тип связи между заметками:
 *  'child' — подзаметка/иерархия (заменяет папки);
 *  'tag'   — заметка помечена другой заметкой-тегом (даёт обычные и иерарх. теги);
 *  'link'  — обычная смысловая ссылка. */
export type RelationType = 'child' | 'tag' | 'link';

/** Связь между двумя заметками (отдельная сущность). */
export interface Relation {
  id: string;
  /** id заметки-источника. */
  from: string;
  /** id заметки-цели. */
  to: string;
  type: RelationType;
  /** Порядок среди однотипных связей (для сортировки подзаметок). */
  position?: number;
  createdAt: number;
  updatedAt: number;
  /** Мягкое удаление (надгробие) — для синхронизации. */
  deleted?: boolean;
}

/** Запись с идентификатором и временем изменения — основа для слияния. */
export interface Syncable {
  id: string;
  updatedAt: number;
  deleted?: boolean;
}

/** Способ фиксации начала месяца:
 *  'sighting' — виден молодой месяц (хиляль) вечером накануне;
 *  'count'    — молодой месяц не виден, предыдущий месяц досчитан до 30 (хадис). */
export type SightingMethod = 'sighting' | 'count';

/**
 * Фиксация начала хиджра-месяца.
 *
 * `startDate` — григорианская дата 1-го числа месяца:
 *  - для 'sighting' это вечер наблюдения + 1 день;
 *  - для 'count' это день после 30-го (последнего) дня предыдущего месяца.
 * В обоих случаях в форме выбирается «этот день», а 1-е число = выбранный + 1.
 */
export interface MoonSighting {
  id: string;
  /** Григорианская дата 1-го числа месяца (YYYY-MM-DD). */
  startDate: string;
  /** Номер хиджра-месяца, который начинается (1..12). */
  hijriMonth: number;
  /** Год хиджры. */
  hijriYear: number;
  /** Способ фиксации (по умолчанию 'sighting' для старых записей). */
  method?: SightingMethod;
  /** Необязательная заметка о фиксации (как именно зафиксировано). */
  note?: string;
  createdAt: number;
  updatedAt: number;
  /** Мягкое удаление (надгробие) — для синхронизации удалений. */
  deleted?: boolean;
}

/** Состояние задачи помимо галочки «сделано».
 *  `active` — в работе; `someday` — замысел из бэклога, до которого дойдут
 *  когда-нибудь (в списке дня не мешается); `waiting` — мяч на чужой стороне,
 *  сделать нечего, но забывать нельзя. */
export type TaskStatus = 'active' | 'someday' | 'waiting';

/** Важность задачи. Отдельно от срока: срочное ≠ важное. */
export type TaskPriority = 'low' | 'normal' | 'high';

/** Задача/пункт списка. Рекурсивна: подзадача — такая же задача.
 *  У любой задачи на любом уровне есть заголовок, описание, дата,
 *  напоминание, заметка и свои подзадачи.
 *
 *  Список задаёт ОДНО измерение (сферу), поэтому остальные живут прямо на
 *  пункте: теги (тип действия), статус, важность и размер. Все поля
 *  необязательные — задачи, заведённые до их появления, остаются валидными и
 *  читаются как «active / normal / без тегов». */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  /** Описание/детали (многострочное), помимо заголовка. */
  desc?: string;
  /** Дата (YYYY-MM-DD). */
  date?: string | null;
  /** Напоминание (метка времени, мс). */
  remindAt?: number | null;
  /** Прицеплённая заметка (id из коллекции заметок). */
  noteId?: string | null;
  /** Прикреплённые файлы (Firebase Storage). */
  attachments?: Attachment[];
  /** Подзадачи (рекурсивно — той же сути, что и задача). */
  subitems?: ChecklistItem[];
  /** Теги — второе измерение поверх списка: тип действия, контекст, что угодно.
   *  Хранятся без решётки, в нижнем регистре. */
  tags?: string[];
  /** Состояние (по умолчанию 'active'). */
  status?: TaskStatus;
  /** Кого или чего ждём — заполняется при статусе 'waiting'. */
  waitingFor?: string;
  /** Важность (по умолчанию 'normal'). */
  priority?: TaskPriority;
  /** Во сколько минут задача обойдётся: 5 / 15 / 60 … Нужен для вопроса
   *  «что закрыть прямо сейчас за 15 минут». */
  sizeMin?: number;
  /** Повтор: при отметке «сделано» задача не закрывается, а уезжает на
   *  следующий срок (как повтор события, но с галочкой). */
  repeat?: Repeat;
  /** Дата, после которой повтор прекращается (YYYY-MM-DD). */
  repeatUntil?: string | null;
  /** День (YYYY-MM-DD), на который дело взято в фокус («три дела на сегодня»
   *  на «Карте дел»). Днём, а не галочкой: вчерашний выбор сам сходит на нет. */
  focus?: string | null;
}

/** Список задач (чек-лист), привязанный к дню. */
export interface Checklist {
  id: string;
  title: string;
  /** День (YYYY-MM-DD), к которому относится список. */
  date: string | null;
  items: ChecklistItem[];
  createdAt: number;
  updatedAt: number;
  /** Мягкое удаление (надгробие) — для синхронизации. */
  deleted?: boolean;
}

/** Как часто повторяется событие. 'none' — одноразовое. */
export type Repeat = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

/** Событие календаря (со временем), в отличие от задачи — без «выполнено». */
export interface CalEvent {
  id: string;
  title: string;
  /** День первого (или единственного) повтора (YYYY-MM-DD) — «якорь». */
  date: string;
  /** Время начала HH:mm (необязательно). */
  start?: string;
  /** Время конца HH:mm (необязательно). */
  end?: string;
  desc?: string;
  /** Привязка к локации (id заметки типа location). */
  locationId?: string | null;
  /** Прикреплённые файлы (Firebase Storage). */
  attachments?: Attachment[];
  /** Повтор события (по умолчанию 'none'). */
  repeat?: Repeat;
  /** Повторять до этой даты включительно (YYYY-MM-DD) либо без ограничения. */
  repeatUntil?: string | null;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

/** Вид записи дневника здоровья (когда заметка — запись здоровья). */
export type HealthKind =
  | 'meal'
  | 'med'
  | 'metric'
  | 'lab'
  | 'symptom'
  | 'other'
  /** Курс препарата: расписание и ручка, а не запись дня (см. lib/meds.ts). */
  | 'course';

/** Фаза помидоро-таймера: работа, короткий или длинный перерыв. */
export type PomodoroPhase = 'work' | 'short' | 'long';

/** Фон на время помидора до 13.11.26 — один звук; читается только при переходе на смесь. */
export type Ambient = 'off' | 'tick' | 'rain' | 'sea' | 'wind';

/** Смесь фона: звук (id из SOUNDS в lib/ambient.ts) → громкость 5–100; нет звука — молчит. */
export type AmbientMix = Record<string, number>;

/** Смесь, сохранённая хозяином под своим названием. */
export interface SavedMix {
  id: string;
  name: string;
  levels: AmbientMix;
}

/** Настройки помидоро-таймера (длительности в минутах). */
export interface PomodoroSettings {
  workMin: number;
  shortMin: number;
  longMin: number;
  /** Сколько рабочих циклов до длинного перерыва. */
  cyclesToLong: number;
  /** Сигнал в конце помидора и перерыва; не задано — включён. */
  sound?: boolean;
  /** Прежний один звук фона; не задана смесь — берётся из него (lib/ambient.ts → currentMix). */
  background?: Ambient;
  /** Что играет во время работы: смесь звуков; пустая — тишина. */
  mix?: AmbientMix;
  /** Свои сохранённые смеси. */
  mixes?: SavedMix[];
  /** Общая громкость фона, 5–100. */
  backgroundVolume?: number;
}

/** Завершённая рабочая помидорка — запись журнала (синхронизируется). */
export interface PomodoroSession {
  id: string;
  /** День (YYYY-MM-DD). */
  date: string;
  /** Время начала HH:mm. */
  start: string;
  /** Продолжительность работы в минутах. */
  durationMin: number;
  /** Пункт чек-листа, над которым работал (id), либо null. */
  itemId?: string | null;
  /** Название задачи на момент сессии — чтобы история читалась и после её удаления. */
  itemText?: string;
  /** Проект, в счёт которого идёт помидор (план дня в «Карте дел»). */
  projectId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Мягкое удаление (надгробие) — для синхронизации. */
  deleted?: boolean;
}

/** Проект в плане дня: сколько помидоров ему отведено. */
export interface DayPlanSlot {
  projectId: string;
  goal: number;
}

/** План дня: id — сам день (YYYY-MM-DD), порядок мест — порядок работы. */
export interface DayPlan {
  id: string;
  slots: DayPlanSlot[];
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

/** Вид финансовой записи:
 *  расход/доход — обычные траты и поступления;
 *  lent — я дал в долг (мне должны), borrowed — я взял в долг (я должен);
 *  return_in — мне вернули долг, return_out — я вернул долг. */
export type FinanceKind = 'expense' | 'income' | 'lent' | 'borrowed' | 'return_in' | 'return_out';

/** Запись домашней бухгалтерии. */
export interface FinanceEntry {
  id: string;
  kind: FinanceKind;
  /** Сумма (положительная); знак задаётся видом записи. */
  amount: number;
  /** Дата (YYYY-MM-DD). */
  date: string;
  /** Контрагент (для долгов). */
  person?: string;
  /** Категория (для расходов/доходов), напр. «Коммуналка». */
  category?: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

/** Элемент общего буфера обмена (синхронизируется между устройствами). */
export interface ClipItem {
  id: string;
  kind: 'text' | 'file';
  /** Текст (для kind='text'). */
  text?: string;
  /** Файл (для kind='file') в Firebase Storage. */
  attachment?: Attachment;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

/** Пульт проектов (подколлекция users/{uid}/projects). Пишут сюда и
 *  приложение, и секретарь (`secretary project …`), и сессии Claude после
 *  заметного шага; поля совпадают со scripts/projects.mjs. */
export type ProjectSphere = 'uchet' | 'masail' | 'apps' | 'tools' | 'family';
export type ProjectStage = 'active' | 'polish' | 'idea' | 'live' | 'paused' | 'closed';
export type StepWho = 'me' | 'claude' | 'other';

export interface ProjectStep {
  t: string;
  /** Кто делает: me — хозяин, claude, other — другие люди. */
  who: StepWho;
  done: boolean;
  /** День, когда отмечен (YYYY-MM-DD); «Пульт» потом переносит в done. */
  doneAt?: string;
  /** День, когда шаг добавлен в приложении. */
  addedAt?: string;
  /** Указание хозяина к шагу — «Пульт» передаёт его сессии проекта. */
  comment?: string;
  commentAt?: string;
  /** new — ждёт пульта, sent — передано сессии, done — сессия сделала. */
  commentState?: CommentState;
  /** Какой сессии передано. */
  commentTo?: string;
  /** Что сессия ответила, когда сделала. */
  commentReply?: string;
}

export type CommentState = 'new' | 'sent' | 'done';

export interface Project {
  id: string;
  title: string;
  sphere: ProjectSphere;
  stage: ProjectStage;
  /** В фокусе сейчас (короткий срок). */
  focus: boolean;
  /** 1 главное · 2 важное · 3 фоновое · 0 не задан. */
  priority: 0 | 1 | 2 | 3;
  what: string;
  /** Чего хотим добиться. */
  goal: string;
  /** Где остановились. */
  now: string;
  next: ProjectStep[];
  /** Сделанное, новое сверху: {t, d: YYYY-MM-DD}. */
  done: { t: string; d: string }[];
  waiting: string;
  path: string;
  sessions: { id: string; t: string }[];
  links: { t: string; u: string }[];
  /** День последней работы (YYYY-MM-DD). */
  lastActivity: string;
  /** Заметка хозяина для Claude; Claude очищает, когда исполнил. */
  note: string;
  noteAt: number | null;
  /** Судьба заметки — как у комментария к шагу. */
  noteState?: CommentState;
  noteTo?: string;
  noteReply?: string;
  updatedBy: string;
  createdAt: number;
  updatedAt: number;
  deleted?: boolean;
}

export type Tab =
  | 'projects'
  | 'today'
  | 'planner'
  | 'dashboard'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'quick'
  | 'finance'
  | 'directory'
  | 'documents'
  | 'clipboard'
  | 'months';
