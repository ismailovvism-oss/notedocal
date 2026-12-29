// «Телефон»: код для Android-приложения «Вычитка» (docs/ВЫЧИТКА-FIREBASE.md, «Код входа»).
//
// Приложение входит тем же кодом, что помощник на ноутбуке (helperTask.ts, loginCode). Код длинный:
// набрать его на телефоне нельзя, а переслать себе через мессенджер — значит отдать ключ чужим серверам.
// Поэтому его берут, открыв страницу вычитки на самом телефоне и войдя через Google: на узком экране
// вместо настольного вида — карточка «Телефон» с кнопкой «Скопировать код для приложения»
// (main.tsx, Login.tsx → PhoneCard). На компьютере — «Подключить телефон»: как это сделать, без кода.
//
// Какой экран — телефон (решается при входе, а не при каждом повороте экрана):
//   • главный указатель — палец (`pointer: coarse`) и короткая сторона экрана не больше 700 px —
//     телефон в любом положении, но не планшет (у него короткая сторона от 768 px);
//   • или окно уже 600 px — на таком настольный вид негоден, даже если указатель — мышь.
// На телефоне можно выбрать полную страницу («Открыть полную страницу»): выбор помнится в этом
// браузере, вернуть карточку — пунктом «Код для приложения» в меню места слева вверху.

/** Короткая сторона экрана телефона (CSS px) при пальце вместо мыши. */
export const PHONE_SIDE = 700;
/** Уже этого настольный вид негоден при любом указателе. */
export const NARROW = 600;

export interface ScreenSize {
  width: number;
  height: number;
  /** Главный указатель — палец (`pointer: coarse`). */
  coarse: boolean;
}

/** Экран — телефон (правило — в шапке файла). */
export const isPhoneSize = (s: ScreenSize) => (s.coarse && Math.min(s.width, s.height) <= PHONE_SIDE) || s.width <= NARROW;

/** Размер окна этого браузера; без окна (Node) — заведомо компьютер. */
export function screenNow(): ScreenSize {
  if (typeof window === 'undefined') return { width: 1280, height: 800, coarse: false };
  return { width: window.innerWidth, height: window.innerHeight, coarse: !!window.matchMedia?.('(pointer: coarse)').matches };
}

/** Что выбрано на телефоне в этом браузере. */
const VIEW = 'vychitka.телефон';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
const local = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

/** На телефоне выбрали полную страницу вместо карточки. */
export function fullOnPhone(store: Storage | null = local()): boolean {
  try {
    return store?.getItem(VIEW) === 'полный';
  } catch {
    return false;
  }
}
/** Запомнить выбор: true — полная страница, false — снова карточка. */
export function setFullOnPhone(full: boolean, store: Storage | null = local()) {
  try {
    if (full) store?.setItem(VIEW, 'полный');
    else store?.removeItem(VIEW);
  } catch {
    /* не запомнилось — при следующем входе снова карточка, это не беда */
  }
}

/** Показывать карточку «Телефон» после входа через Google. */
export const phoneCard = (s: ScreenSize = screenNow(), store: Storage | null = local()) => isPhoneSize(s) && !fullOnPhone(store);

/** Шаги на карточке. */
export const PHONE_STEPS = [
  'Установите приложение «Вычитка» — файл даст автор.',
  'Нажмите «Скопировать код для приложения».',
  'В приложении: значок статей слева вверху → «Войти кодом с вычитки» → вставьте.',
];
/** Предупреждение на карточке. */
export const PHONE_WARNING = 'Код — ключ к вашей вычитке: вставьте его только в приложение на своём телефоне, никому не пересылайте.';
