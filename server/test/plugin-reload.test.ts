import '../src/features/network.js';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import type { ServerRow } from '../src/db/types.js';
import * as bundles from '../src/plugins/bundles.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { isExclusiveBusy, runPluginExclusive } from '../src/services/provision-queue.js';
import { PanelLifetime } from '../src/shutdown.js';

const runtime = { server_url: 'https://example.test/server.mjs', server_sha256: '0'.repeat(64) };

beforeAll(() => initDatabase());
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await PluginRuntime.shutdown();
  db.exec('DELETE FROM installed_plugins');
});

it('запуск и обновление делят очередь одного плагина, установленная за это время версия остаётся активной', async () => {
  const add = db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES(?,'official','1.0.0',?)");
  for (const id of ['first', 'second', 'disabled']) add.run(id, JSON.stringify({ runtime }));
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(bundles, 'restoreBundles').mockReturnValue(true);
  const read = vi.spyOn(bundles, 'readServerModule').mockImplementation(async id => ({
    async register(ctx) {
      if (id === 'first') {
        started.resolve();
        await resume.promise;
      }
      ctx.registerMenu([{ id: 'main', label: ctx.version }]);
    },
  }));
  const ready = PluginRuntime.loadAllInstalled();
  await started.promise;
  const busy = isExclusiveBusy('plugin:first');
  try {
    await runPluginExclusive('second', async () => {
      db.prepare("UPDATE installed_plugins SET version='1.0.1' WHERE id='second'").run();
      await PluginRuntime.loadPlugin('second', '1.0.1', runtime);
    });
    db.prepare("UPDATE installed_plugins SET enabled=0 WHERE id='disabled'").run();
  } finally {
    resume.resolve();
    await ready;
  }
  expect.soft(busy).toBe(true);
  expect.soft(read.mock.calls.map(([id, version]) => [id, version])).toEqual([['first', '1.0.0'], ['second', '1.0.1']]);
  expect(PluginRuntime.getPluginMenu('second')).toMatchObject([{ label: '1.0.1' }]);
});

it.each(['backup', 'teardown'])('замена Сирены сохраняет базу для всей цепочки %s', async kind => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const written: string[] = [];
  let read!: () => unknown;
  vi.spyOn(bundles, 'readServerModule').mockResolvedValue({
    register(ctx) {
      read = () => ctx.db.prepare('SELECT 1').get();
      const first = async () => { started.resolve(); await resume.promise; read(); written.push('first'); };
      const second = async () => { read(); written.push('second'); };
      const add = kind === 'backup' ? ctx.registerBackupHook : ctx.registerNodeTeardown;
      add(first);
      add(second);
    },
  });
  await PluginRuntime.loadPlugin('sirena', '1.0.0', runtime);
  vi.useFakeTimers();
  const hooks = kind === 'backup' ? PluginRuntime.runBackupHooks() : PluginRuntime.runNodeTeardowns({ id: 1 } as ServerRow);
  await started.promise;
  const unload = PluginRuntime.unloadPlugin('sirena');
  await vi.advanceTimersByTimeAsync(2000);
  await unload;
  resume.resolve();
  await hooks;
  expect(written).toEqual(['first', 'second']);
  expect(read).toThrow(/closed|not open/i);
});

it('после замены даёт старому опросу записать данные и параллельно выгружает новую версию', async () => {
  const resume = Promise.withResolvers<void>();
  const log: string[] = [];
  let read!: () => unknown;
  vi.spyOn(bundles, 'readServerModule').mockResolvedValue({
    register(ctx) {
      if (ctx.version === '1.0.0') {
        read = () => ctx.db.prepare('SELECT 1').get();
        ctx.scheduleInterval(async () => {
          log.push('started');
          await resume.promise;
          ctx.db.exec('CREATE TABLE plg_sirena_retired(value TEXT)');
          log.push('written');
        }, 5);
      }
      return () => { log.push(ctx.version); };
    },
  });
  vi.useFakeTimers();
  await PluginRuntime.loadPlugin('sirena', '1.0.0', runtime);
  await vi.advanceTimersByTimeAsync(5);
  const replace = PluginRuntime.loadPlugin('sirena', '1.0.1', runtime);
  await vi.advanceTimersByTimeAsync(2000);
  await replace;
  const stop = new PanelLifetime().shutdown({
    ready: Promise.resolve(), stop() {}, unload: () => PluginRuntime.shutdown(),
    finish: () => log.push('finish'),
  });
  await vi.advanceTimersByTimeAsync(100);
  expect.soft(log).toEqual(['started', '1.0.0', '1.0.1']);
  resume.resolve();
  await vi.advanceTimersByTimeAsync(100);
  await stop;
  expect(log).toEqual(['started', '1.0.0', '1.0.1', 'written', 'finish']);
  expect(read).toThrow(/closed|not open/i);
});
