import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import * as tasks from '../src/services/agent-tasks.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { SshService } from '../src/services/ssh.service.js';
import { insertServer, insertClient, getServer } from './helpers/db.js';

beforeAll(() => { initDatabase(); });
afterEach(() => {
  vi.restoreAllMocks();
  PluginRuntime.registerTestProtocolProvider('awg', null);
  PluginRuntime.registerTestProtocolProvider('vless', null);
});

for (const [protocol, plugin] of [['awg','amneziawg'], ['vless','vless-reality']] as const) {
  it(plugin + ' — установка, применение и синхронизация через агент без SSH', async () => {
    PluginRuntime.registerTestProtocolProvider(protocol, {
      getDeployScript: () => 'legacy-shell-source',
      getDefaultRealityTargets: () => ['example.com'],
    });
    const id = insertServer({ status:'uninstalled', deployedPort:null, sshPassword:null });
    db.prepare('UPDATE vpn_nodes SET protocol=?,agent_plugin_id=? WHERE id=?').run(protocol,plugin,id);
    const ssh = vi.spyOn(SshService, 'executeCommand').mockRejectedValue(new Error('SSH disconnected'));
    const task = vi.spyOn(tasks, 'pluginTask').mockImplementation(async (_server, _id, operation) => ({
      code: 0, stdout: operation === 'install' ? '---DEMENTIA_OK---' : '', stderr: '',
    }));
    expect(await ProvisionService.installServer(id)).toEqual({success:true});
    const client = insertClient(id);
    const uuid = '3ea828b1-3756-4d4a-9c33-e81625663bfd';
    db.prepare('UPDATE clients SET client_uuid=? WHERE id=?').run(uuid,client.id);
    expect(await ProvisionService.requestSync(id)).toEqual({success:true});
    expect(await ProvisionService.requestApply(id)).toEqual({success:true});
    expect(task.mock.calls.map(([,name,operation]) => [name,operation])).toEqual(
      ['inspect','install','sync','apply'].map(operation => [plugin,operation]));
    expect(task.mock.calls[2][3].conf).toContain(protocol === 'awg' ? client.publicKey : uuid);
    expect(JSON.stringify(task.mock.calls.map(call => call[3]))).not.toContain('legacy-shell-source');
    await ProvisionService.fetchServerStats(id);
    expect(task.mock.calls.at(-1)?.[2]).toBe('poll');
    task.mockRejectedValueOnce(new Error('lost response'));
    expect(await ProvisionService.requestSync(id)).toEqual({success:false,error:'lost response'});
    expect(getServer(id).needs_sync).toBe(1);
    expect(ssh).not.toHaveBeenCalled();
  });
}
