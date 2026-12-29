// Тесты «Телефона» (src/vychitka/phone.ts): какой экран считать телефоном, выбор «полная страница»,
// и код для приложения — тот же, что у помощника (helperTask.ts, loginCode). npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NARROW, PHONE_SIDE, PHONE_STEPS, PHONE_WARNING, fullOnPhone, isPhoneSize, phoneCard, screenNow, setFullOnPhone } from '../src/vychitka/phone.ts';
import { helperTask, loginCode } from '../src/vychitka/helperTask.ts';
import { readCode } from '../src/vychitka/firestoreRest.ts';

/** Хранилище браузера в памяти. */
const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), m };
};

test('телефон: палец и короткая сторона ≤ 700 — в любом положении; планшет и компьютер — нет; окно ≤ 600 — всегда', () => {
  assert.equal(PHONE_SIDE, 700);
  assert.equal(NARROW, 600);
  assert.ok(isPhoneSize({ width: 390, height: 844, coarse: true }), 'телефон стоя');
  assert.ok(isPhoneSize({ width: 844, height: 390, coarse: true }), 'телефон лёжа');
  assert.ok(isPhoneSize({ width: 700, height: 1100, coarse: true }), 'ровно 700 — ещё телефон');
  assert.ok(!isPhoneSize({ width: 768, height: 1024, coarse: true }), 'планшет — настольный вид');
  assert.ok(!isPhoneSize({ width: 1280, height: 800, coarse: false }), 'компьютер');
  assert.ok(!isPhoneSize({ width: 900, height: 500, coarse: false }), 'низкое окно с мышью — не телефон');
  assert.ok(isPhoneSize({ width: 600, height: 900, coarse: false }), 'окно 600 px — настольный вид негоден и с мышью');
  assert.ok(!isPhoneSize({ width: 601, height: 900, coarse: false }));
  assert.deepEqual(screenNow(), { width: 1280, height: 800, coarse: false }, 'без окна (Node) — компьютер');
});

test('телефон: «Открыть полную страницу» помнится; «Код для приложения» возвращает карточку', () => {
  const st = mem();
  const phone = { width: 390, height: 844, coarse: true };
  assert.equal(phoneCard(phone, st), true);
  setFullOnPhone(true, st);
  assert.equal(fullOnPhone(st), true);
  assert.equal(phoneCard(phone, st), false, 'выбрали полную страницу');
  assert.equal(phoneCard({ width: 1280, height: 800, coarse: false }, st), false, 'на компьютере карточки нет никогда');
  setFullOnPhone(false, st);
  assert.equal(st.m.size, 0, 'выбор снят — ключа нет');
  assert.equal(phoneCard(phone, st), true);
  // хранилище браузера недоступно или бросает — карточка по размеру, без исключений
  const bad = { getItem: () => { throw new Error('нет'); }, setItem: () => { throw new Error('нет'); }, removeItem: () => { throw new Error('нет'); } };
  assert.equal(phoneCard(phone, bad), true);
  assert.doesNotThrow(() => setFullOnPhone(true, bad));
  assert.equal(phoneCard(phone, null), true);
});

test('код для приложения: v=1, project, apiKey, uid, rt вошедшего — тот же, что в поручении помощника', () => {
  const acc = { project: 'notedocal', apiKey: 'ключ-веб', uid: 'stand-amina', refreshToken: () => 'test-rt' };
  const code = loginCode(acc);
  assert.match(code, /^[A-Za-z0-9_-]+$/, 'base64url: вставляется одной строкой');
  assert.deepEqual(readCode(code), { v: 1, project: 'notedocal', apiKey: 'ключ-веб', uid: 'stand-amina', rt: 'test-rt' });
  assert.ok(helperTask(loginCode(acc)).includes(`войти ${code}`), 'помощник получает тот же код');
});

test('карточка: три шага, последний — куда вставить в приложении; предупреждение — не пересылать', () => {
  assert.equal(PHONE_STEPS.length, 3);
  assert.match(PHONE_STEPS[1], /Скопировать код для приложения/);
  assert.match(PHONE_STEPS[2], /Войти кодом с вычитки/);
  assert.match(PHONE_WARNING, /никому не пересылайте/);
});
