import { afterEach, expect, it, vi } from 'vitest';
import { PluginInstance, PLUGIN_CALL_TIMEOUT_MS } from '../src/plugins/instance.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(['onEnable', 'onDisable', 'dispose', 'onUnload'] as const)('хранилище остаётся доступным до конца %s после тайм-аута', async name => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const plugin = new PluginInstance('sirena', '1.0.0');
  const close = vi.fn();
  plugin.closeStore = close;
  const gate = Promise.withResolvers<void>();
  const access = vi.fn();
  plugin.lifecycleHooks[name] = async () => {
    await gate.promise;
    access();
  };
  const done = (async () => {
    await plugin.lifecycle('onEnable');
    await plugin.unload();
  })();
  await vi.advanceTimersByTimeAsync(PLUGIN_CALL_TIMEOUT_MS + 2000);
  await done;
  expect(access).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(access).toHaveBeenCalledBefore(close);
  expect(close).toHaveBeenCalledOnce();
});

it.each([false, true])('ошибка при закрытии БД не прерывает выгрузку и обработку ответа, ожидание запроса %s', async pending => {
  vi.useFakeTimers();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const plugin = new PluginInstance('sirena', '1.0.0');
  const close = vi.fn(() => { throw new Error('database is not open'); });
  plugin.closeStore = close;
  const unload = vi.fn();
  plugin.lifecycleHooks.onUnload = unload;
  const finish = pending ? plugin.begin() : () => {};
  const done = plugin.unload();
  await vi.advanceTimersByTimeAsync(2000);
  await done;
  expect(unload).toHaveBeenCalledOnce();
  if (pending) expect(close).not.toHaveBeenCalled();
  finish();
  finish();
  expect(close).toHaveBeenCalledOnce();
  expect(error).toHaveBeenCalledWith(expect.stringContaining('sirena'), expect.any(Error));
});
