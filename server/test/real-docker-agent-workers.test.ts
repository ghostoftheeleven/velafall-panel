import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { workers } from '../src/extensions/workers.js';
import * as tasks from '../src/services/agent-tasks.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { SshService } from '../src/services/ssh.service.js';
import { insertServer, insertClient } from './helpers/db.js';

// SSH is a test harness here. The fake transport forwards only a typed request
// to the actual worker from the pinned archive. Never target a local SSH daemon.
const enabled = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'e2e';
describe.skipIf(!enabled)('Исполнители VPN внутри изолированной тестовой ноды Docker', () => {
  const credentials = { host: '127.0.0.1', port: 2222, username: 'root', password: 'rootpass123' };
  const exec = SshService.executeCommand.bind(SshService);
  const remote = (command: string, input?: string) => exec(credentials, command, {input, timeoutMs: 180_000});
  const run = async (command: string, input?: string) => {
    const result = await remote(command, input);
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };

  beforeAll(async () => {
    initDatabase();
    const [node] = JSON.parse(execFileSync('docker', ['inspect', 'dementia-node-1'], { encoding: 'utf8' }));
    expect(node.Config.Image).toBe('dementia-test-node');
    expect(node.NetworkSettings.Ports['22/tcp'][0].HostPort).toBe(String(credentials.port));
    expect(await run('hostname')).toBe(node.Config.Hostname);
    await run('test -x /usr/bin/python3 && test -x /bin/bash && docker info >/dev/null');
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    PluginRuntime.registerTestProtocolProvider('awg', null);
    PluginRuntime.registerTestProtocolProvider('vless', null);
  });

  for (const [protocol, plugin, container, directory] of [
    ['awg', 'amneziawg', 'amnezia-awg', '/opt/amnezia/awg'],
    ['vless', 'vless-reality', 'dementia-xray', '/opt/dementia-xray'],
  ] as const) {
    it(plugin + ' — установка, синхронизация, применение и опрос', async () => {
      const worker = readFileSync(join(process.env.VELAFALL_TEST_PLUGINS!, 'plugins', plugin, 'worker.sh'), 'utf8');
      expect(createHash('sha256').update(worker).digest('hex')).toBe(workers[plugin].sha256);
      const file = '/tmp/worker-' + randomUUID() + '.sh';
      await run(`! docker container inspect ${container} >/dev/null 2>&1`);
      await run(`umask 077; cat > ${file}`, worker);
      try {
        PluginRuntime.registerTestProtocolProvider(protocol, {
          getDeployScript: () => 'exit 1',
          getDefaultRealityTargets: () => ['example.com'],
        });
        const id = insertServer({ status: 'uninstalled', deployedPort: null, sshPassword: null, awgPort: 55237 });
        db.prepare('UPDATE vpn_nodes SET protocol=?,agent_plugin_id=? WHERE id=?').run(protocol,plugin,id);
        const ssh = vi.spyOn(SshService,'executeCommand').mockRejectedValue(new Error('Unexpected SSH fallback'));
        const task = vi.spyOn(tasks, 'pluginTask').mockImplementation(async (server, name, operation, payload) => {
          expect(server.id).toBe(id);
          expect(name).toBe(plugin);
          expect(['inspect','install','sync','apply','poll']).toContain(operation);
          return remote(`/bin/bash ${file} ${operation}`, JSON.stringify(payload));
        });
        expect(await ProvisionService.installServer(id)).toEqual({success:true});
        const client = insertClient(id);
        const uuid = randomUUID();
        db.prepare('UPDATE clients SET client_uuid=? WHERE id=?').run(uuid, client.id);
        const started = () => run(`docker inspect -f '{{.State.StartedAt}}' ${container}`);
        const initial = await started();
        const present = async () => protocol === 'awg'
          ? (await run('docker exec amnezia-awg awg show awg0 peers')).includes(client.publicKey)
          : (await run('cat /opt/dementia-xray/config.json')).includes(uuid);
        expect(await ProvisionService.requestSync(id)).toEqual({success:true});
        expect(await present()).toBe(true);
        const synced = await started();
        expect(initial === synced).toBe(protocol === 'awg');
        db.prepare('UPDATE clients SET enabled=0 WHERE id=?').run(client.id);
        expect(await ProvisionService.requestApply(id)).toEqual({success:true});
        expect(await started()).not.toBe(synced);
        await vi.waitFor(async () => {
          expect(await present()).toBe(false);
          await ProvisionService.fetchServerStats(id);
          expect(task.mock.calls.at(-1)?.[2]).toBe('poll');
          const result = await task.mock.results.at(-1)?.value;
          expect(result?.code, result?.stderr).toBe(0);
        }, {timeout: 20_000, interval: 1000});
        expect(ssh).not.toHaveBeenCalled();
      } finally {
        await run(`docker rm -f ${container} >/dev/null 2>&1 || true; rm -f ${file}; rm -rf ${directory}`);
      }
    }, 300_000);
  }
});
