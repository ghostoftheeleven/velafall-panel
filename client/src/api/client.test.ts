import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminApi } from './admin';
import { clearToken, getToken, request, READ_TIMEOUT_MS, ReadTimeoutError, setToken, watchStoredSession } from './client';

const okResponse = () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => okResponse()));
});

afterEach(() => {
  clearToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('не возвращает успех первой форме входа, если в другой вкладке уже выбрали пользователя', async () => {
  const key = 'dementia_token';
  const change = vi.fn();
  const stop = watchStoredSession(change);
  try {
    let finish!: () => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(Response.json({ token: 'first', user: { id: 1, username: 'first' } }));
    }));
    const pending = adminApi.login('first', 'test');
    localStorage.setItem(key, 'next');
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'next', storageArea: localStorage }));
    expect(change).toHaveBeenCalledWith(true);
    finish();
    await expect(pending).rejects.toThrow('Вход уже изменился');
    expect(getToken()).toBe('next');
    expect(localStorage.getItem(key)).toBe('next');
  } finally { stop(); }
});

it('сохраняет результат текущего входа только после второго шага', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ totp_required: true }));
  await expect(adminApi.login('first', 'test')).resolves.toEqual({ totp_required: true });
  expect(getToken()).toBeNull();
  const data = { token: 'session', user: { id: 1, username: 'first' } };
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(data));
  await expect(adminApi.login('first', 'test', '123456')).resolves.toEqual(data);
  expect(getToken()).toBe('session');
});

it.each(['changeUsername', 'changePassword', 'logout'] as const)(
  'запоздалый ответ %s не меняет локальные данные следующего входа',
  async action => {
    setToken('session');
    let finish!: () => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(Response.json({ token: 'late', user: { id: 1, username: 'old' } }));
    }));
    const pending = adminApi[action]('test', 'changed');
    clearToken();
    setToken('session');
    finish();
    await pending;
    expect(getToken()).toBe('session');
  },
);

it('применяет обновление профиля в текущем входе, а выход удаляет локальные данные', async () => {
  setToken('session');
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: 'new', user: { id: 1, username: 'updated' } }));
  expect(await adminApi.changeUsername('test', 'updated')).toMatchObject({ username: 'updated' });
  expect(getToken()).toBe('new');
  await adminApi.logout();
  expect(getToken()).toBeNull();
});

it('учитывает только актуальное изменение общего хранилища и забывает вход после его очистки', () => {
  const change = vi.fn();
  const stop = watchStoredSession(change);
  const key = 'dementia_token';
  try {
    setToken('first');
    localStorage.setItem(key, 'next');
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'first', storageArea: localStorage }));
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'next', storageArea: sessionStorage }));
    expect(change).not.toHaveBeenCalled();
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: 'next', storageArea: localStorage }));
    expect(getToken()).toBe('next');
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    expect(getToken()).toBeNull();
    expect(change.mock.calls).toEqual([[true], [false]]);
  } finally { stop(); }
  window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
  expect(change).toHaveBeenCalledTimes(2);
});

it('завершает выход, даже если в той же сессии успел обновиться профиль', async () => {
  setToken('session');
  let finish!: () => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(okResponse()); }));
  const pending = adminApi.logout();
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: 'new' }));
  await adminApi.changePassword('test', 'changed');
  expect(getToken()).toBe('new');
  finish();
  await pending;
  expect(getToken()).toBeNull();
});

it('401 от прежнего входа не завершает следующий вход того же пользователя', async () => {
  setToken('session');
  let finish!: () => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(new Response(null, { status: 401 }));
  }));
  const pending = adminApi.me();
  clearToken();
  setToken('session');
  finish();
  await expect(pending).rejects.toThrow();
  expect(getToken()).toBe('session');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(adminApi.me()).rejects.toThrow();
  expect(getToken()).toBeNull();
});

it('применяет 10-секундный таймаут к любому GET-запросу, а не только к старому белому списку', async () => {
  vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));

  const result = expect(request('/api/version', {}, 'Ошибка')).rejects.toBeInstanceOf(ReadTimeoutError);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  await result;
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
});

it('применяет таймаут и к HEAD-запросам', async () => {
  vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));

  const result = expect(request('/api/plugins', { method: 'HEAD' }, 'Ошибка')).rejects.toBeInstanceOf(ReadTimeoutError);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
  await result;
});

it('не обрывает записи и долгие чтения архивов/выгрузок', async () => {
  await request('/api/servers', { method: 'POST' }, 'Ошибка');
  await request('/api/migration/download', {}, 'Ошибка');
  await request('/api/backups/abc/download?x=1', {}, 'Ошибка');
  await request('/api/events/export', {}, 'Ошибка');
  await request('/api/migration/archive', {}, 'Ошибка');

  for (const call of vi.mocked(fetch).mock.calls) {
    expect(call[1]?.signal).toBeUndefined();
  }
});

it('не заменяет внешний AbortSignal и не добавляет ему таймаут панели', async () => {
  const external = new AbortController();
  await request('/api/servers', { signal: external.signal }, 'Ошибка');
  expect(vi.mocked(fetch).mock.calls[0][1]?.signal).toBe(external.signal);

  vi.mocked(fetch).mockClear();
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 1);
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  expect(external.signal.aborted).toBe(false);
});
