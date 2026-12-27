import { expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import * as bundles from '../src/plugins/bundles.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { PanelLifetime } from '../src/shutdown.js';

it('ждёт register при остановке, не запускает следующий плагин и параллельно освобождает загруженные', async () => {
  initDatabase();
  const runtime = { server_url: 'https://example.test/server.mjs', server_sha256: '0'.repeat(64) };
  const add = db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES(?,'official','1.0.0',?)");
  for (const id of ['second', 'third']) add.run(id, JSON.stringify({ runtime }));
  const started = Promise.withResolvers<void>();
  const registration = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const disposed: string[] = [];
  const periodic = vi.fn();
  const finish = vi.fn();
  vi.spyOn(bundles, 'restoreBundles').mockReturnValue(true);
  const read = vi.spyOn(bundles, 'readServerModule').mockImplementation(async id => ({
    async register(ctx) {
      if (id === 'second') {
        ctx.scheduleInterval(periodic, 10);
        started.resolve();
        await registration.promise;
      }
      return async () => {
        disposed.push(id);
        if (id === 'first') await release.promise;
      };
    },
  }));
  try {
    await PluginRuntime.loadPlugin('first', '1.0.0', runtime);
    vi.useFakeTimers();
    const ready = PluginRuntime.loadAllInstalled();
    await started.promise;
    const stopping = new PanelLifetime().shutdown({
      ready,
      stop: () => PluginRuntime.stopScheduling(),
      unload: () => PluginRuntime.shutdown(),
      finish,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(periodic).not.toHaveBeenCalled();
    expect(disposed).toEqual([]);
    registration.resolve();
    await ready;
    await vi.advanceTimersByTimeAsync(1);
    expect(read.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
    expect(disposed).toEqual(['first', 'second']);
    expect(finish).not.toHaveBeenCalled();
    release.resolve();
    await stopping;
    expect(finish).toHaveBeenCalledTimes(1);
    expect(PluginRuntime.hasLoadedServer('second')).toBe(false);
  } finally {
    registration.resolve();
    release.resolve();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
