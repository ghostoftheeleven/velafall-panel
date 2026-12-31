import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, getSetting, initDatabase, setSetting } from '../src/db/index.js';
import { hasActivity } from '../src/services/activity.js';
import { MigrationService } from '../src/services/migration.service.js';
import { ProbeService } from '../src/services/probe.service.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { installProviderStub, resetProvider } from './helpers/check-host.js';
import { insertServer } from './helpers/db.js';

beforeAll(() => initDatabase());

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  ProbeService.afterRun = null;
  ProbeService.pollDelayMs = null;
  MigrationService.cancel();
});

function enableProbes() {
  setSetting('probe_enabled', '1');
  setSetting('probe_countries', '["ru"]');
  setSetting('probe_last_run', null);
}

function pauseMigration() {
  setSetting('migration_state', 'exporting');
  setSetting('migration_expires_at', new Date(Date.now() + 60_000).toISOString());
}

it('ручной запуск проверки регистрируется как активность, которую ждёт перенос панели', async () => {
  enableProbes();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  vi.spyOn(ProbeService, 'runAll').mockImplementation(async () => {
    await gate;
    return { checked: 0, errors: [] };
  });

  ProbeService.startManualRun();
  expect(hasActivity()).toBe(true);
  finish();
  await vi.waitFor(() => expect(hasActivity()).toBe(false));
});

it('ручной запуск отклоняется во время переноса панели', () => {
  pauseMigration();
  expect(() => ProbeService.startManualRun()).toThrow(/Идёт перенос панели/);
});

it('пауза переноса в середине обхода останавливает запись результатов, отметку и afterRun', async () => {
  enableProbes();
  resetProvider();
  installProviderStub();
  ProbeService.resetCountriesCache();
  ProbeService.pollDelayMs = 0;
  ProbeService.pollTotalMs = 150;
  const serverId = insertServer({ host: '203.0.113.9' });
  db.prepare('UPDATE vpn_nodes SET stub_port = 34567 WHERE id = ?').run(serverId);
  const afterRun = vi.fn(async () => {});
  ProbeService.afterRun = afterRun;

  let releaseHits!: (hits: never[]) => void;
  const hitsGate = new Promise<never[]>((resolve) => { releaseHits = resolve; });
  const readHits = vi.spyOn(ProvisionService, 'readProbeHits').mockImplementation(() => hitsGate);
  const run = ProbeService.runAll();
  await vi.waitFor(() => expect(readHits).toHaveBeenCalled());

  pauseMigration();
  releaseHits([]);
  const result = await run;

  expect(result.checked).toBe(0);
  expect(db.prepare('SELECT COUNT(*) AS count FROM probe_results').get()).toEqual({ count: 0 });
  expect(getSetting('probe_last_run')).toBeNull();
  expect(afterRun).not.toHaveBeenCalled();
});
