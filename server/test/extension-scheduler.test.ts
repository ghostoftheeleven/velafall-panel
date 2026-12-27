import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { initDatabase } from '../src/db/index.js';
import { scheduleExtensionTasks } from '../src/extensions/vpn/scheduler.js';
import { MigrationService } from '../src/services/migration.service.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { LiveService } from '../src/services/live.service.js';
import { SubscriptionService } from '../src/services/subscription.service.js';
import { PartnerService } from '../src/services/partner.service.js';
import { ProbeService } from '../src/services/probe.service.js';
import { BridgeService } from '../src/services/bridge.service.js';
import { ExtraPortsService } from '../src/services/extra-ports.service.js';
import { insertServer } from './helpers/db.js';

const servers: number[] = [];
const afterRun = ProbeService.afterRun;
beforeAll(() => {
  initDatabase();
  for (let i = 0; i < 12; i++) servers.push(insertServer());
  insertServer({ status: 'installing' });
});
afterEach(() => {
  ProbeService.afterRun = afterRun;
  vi.restoreAllMocks();
});

function start() {
  const scheduled: { run: () => Promise<void>; delay: number }[] = [];
  let stopped = false;
  const paused = vi.spyOn(MigrationService, 'isBackgroundPaused').mockReturnValue(false);
  const bridge = vi.spyOn(BridgeService, 'checkAll').mockResolvedValue();
  const ports = vi.spyOn(ExtraPortsService, 'checkAll').mockResolvedValue();
  vi.spyOn(LiveService, 'notify').mockImplementation(() => {});
  scheduleExtensionTasks((run, delay) => {
    if (!stopped) scheduled.push({ run, delay });
  }, () => stopped);
  return { scheduled, bridge, ports, paused, stop: () => { stopped = true; } };
}

it('опрашивает до пяти нод одновременно, продолжает после ошибки, отдельно пересчитывает лимиты', async () => {
  const { scheduled, bridge, ports } = start();
  const subscribers = vi.spyOn(SubscriptionService, 'refreshSuspension').mockReturnValue(true);
  const partners = vi.spyOn(PartnerService, 'refreshSuspension').mockReturnValue(false);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const poll = vi.spyOn(ProvisionService, 'fetchServerStats').mockImplementation(async id => {
    await gate;
    if (id === servers[0]) throw new Error('offline');
  });

  expect(scheduled.map(task => task.delay)).toEqual([5000, 5000, 10000, 20000, 45000]);
  const stats = scheduled[0].run();
  expect(poll).toHaveBeenCalledTimes(5);
  await scheduled[1].run();
  expect(subscribers).toHaveBeenCalledOnce();
  expect(partners).toHaveBeenCalledOnce();
  expect(scheduled.slice(5)).toEqual([{ ...scheduled[1], delay: 30_000 }]);
  resume();
  await stats;
  expect(poll.mock.calls.map(([id]) => id).sort((a, b) => a - b)).toEqual(servers);
  expect(bridge).toHaveBeenCalledOnce();
  expect(ports).toHaveBeenCalledOnce();
  expect(scheduled.at(-1)).toEqual({ ...scheduled[0], delay: 30_000 });
});

it('останавливает очередь при переносе, сохраняет расписание и учитывает остановку процесса', async () => {
  const { scheduled, bridge, ports, paused, stop } = start();
  const poll = vi.spyOn(ProvisionService, 'fetchServerStats').mockResolvedValue();
  const stats = scheduled[0].run();
  paused.mockReturnValue(true);
  await stats;
  expect(poll).toHaveBeenCalledTimes(5);
  expect(bridge).not.toHaveBeenCalled();
  expect(ports).not.toHaveBeenCalled();
  await scheduled[5].run();
  expect(poll).toHaveBeenCalledTimes(5);
  expect(scheduled).toHaveLength(7);
  paused.mockReturnValue(false);
  stop();
  await scheduled[6].run();
  expect(poll).toHaveBeenCalledTimes(5);
  expect(scheduled).toHaveLength(7);
});
