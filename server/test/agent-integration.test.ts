import { workers } from '../src/extensions/workers.js';
import { serviceAgent } from '../src/services/service-workers.js';
import { configureWorker } from '../src/services/agent-tasks.js';
import { startConversion, conversionStatus } from '../src/services/agent-conversion.js';
import { SshService } from '../src/services/ssh.service.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { getServer, insertServer } from './helpers/db.js';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { resolveAgentTarget } from '../src/services/agent-management.js';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { AGENT_REPO, agentFilePath, ensureAgentAssets, isSupportedAgentRelease } from '../src/services/agent-assets.js';
import { changeInterval, createInvitation, issueInvitation, conversionInstaller, sshUpgradeInstaller } from '../src/services/agents.service.js';
import { createWebSockets } from '../src/websockets.js';
import { createTestApp } from './test-app.js';

const agentBinaryName = 'linux-' + (process.arch === 'x64' ? 'amd64' : process.arch) as 'linux-amd64' | 'linux-arm64';
const localBuild = process.env.VELAFALL_TEST_AGENT_BINARY;
const agent = localBuild ? path.resolve(localBuild) : agentFilePath(agentBinaryName);
it.skipIf(process.platform !== 'linux' || (!localBuild && !existsSync(agent)))('реальный Go-агент регистрируется по TLS и применяет новый интервал по сигналу WSS', async () => {
  expect(existsSync(agent)).toBe(true);
  initDatabase();
  const dir = mkdtempSync(path.join(tmpdir(), 'velafall-agent-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], { stdio: 'ignore' });
  const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, createTestApp());
  AgentJobs.init(resolveAgentTarget);
  const sockets = createWebSockets();
  server.on('upgrade', sockets.handleUpgrade);
  const env = { ...process.env, SSL_CERT_FILE: cert };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const panelUrl = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
    // Для локальной сборки проверяем протокол без загрузки установщиков из релиза.
    const { token } = localBuild ? issueInvitation('Linux') : await createInvitation({name: 'Linux', panelUrl});
    const enroll = spawn(agent, ['enroll','--panel',panelUrl,'--state-dir',dir], {env});
    enroll.stdin.end(token + '\n');
    expect((await once(enroll, 'exit'))[0]).toBe(0);
    db.exec('UPDATE hosts SET interval_seconds=60,desired_revision=2');
    const hostId = Number(db.prepare("SELECT id FROM hosts WHERE name='Linux'").get()?.id);
    const run = spawn(agent, ['run', '--state-dir', dir], {env});
    try {
      await vi.waitFor(() => {
        const row = db.prepare('SELECT applied_revision,metrics_json FROM hosts WHERE id=?').get(hostId);
        expect(row?.applied_revision).toBe(2);
        expect(JSON.parse(String(row?.metrics_json)).memoryTotalBytes).toBeGreaterThan(0);
        expect(AgentJobs.connected(hostId)).toBe(true);
      }, { timeout: 16_000, interval: 200 });
      // До планового опроса ещё минута. Ответ должен прийти по сигналу через боевой маршрут WSS.
      changeInterval(hostId, 10);
      await vi.waitFor(() => {
        expect(db.prepare('SELECT applied_revision FROM hosts WHERE id=?').get(hostId)?.applied_revision).toBe(3);
      }, { timeout: 10_000, interval: 200 });
      expect(db.prepare('SELECT id FROM servers').all()).toEqual([]);
    } finally {
      if (run.exitCode === null) {
        const done = once(run, 'exit');
        run.kill();
        await done;
      }
    }
  } finally {
    AgentJobs.close();
    sockets.close();
    server.close();
    server.closeAllConnections();
    rmSync(dir, {recursive:true, force:true});
  }
}, 40_000);

// The file is the public release metadata fetched in a separate, read-only CI step.
// Leave all asset downloads, redirects and SHA-256 verification to the production loader.
async function integrationAssets() {
  const snapshot = process.env.VELAFALL_TEST_AGENT_METADATA;
  if (!snapshot) return ensureAgentAssets('linux');
  const release = JSON.parse(readFileSync(snapshot, 'utf8'));
  expect(isSupportedAgentRelease(release.tag_name)).toBe(true);
  const api = 'https://api.github.com/repos/' + AGENT_REPO + '/releases/';
  const request = globalThis.fetch;
  const metadata = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) === api + 'latest' || String(url) === api + 'tags/' + release.tag_name) {
      return Response.json(release);
    }
    return request(url, init);
  });
  try {
    const result = await ensureAgentAssets('linux');
    expect(result.release).toBe(release.tag_name);
    return result;
  } finally { metadata.mockRestore(); }
}

// Только одноразовая Ubuntu VM в CI. Служба и пользователь исчезают вместе с VM.
it.skipIf(process.env.VELAFALL_TEST_RUNNER !== 'github-hosted' || process.env.TEST_AGENT_SYSTEMD !== '1')(
  'установщик запускает непривилегированную службу systemd с действующим TLS',
  async () => {
    initDatabase();
    const { release: agentRelease } = await integrationAssets();
    const dir = mkdtempSync(path.join(tmpdir(), 'velafall-service-'));
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    const ca = '/run/velafall-test-ca.pem';
    execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
      '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], { stdio: 'ignore' });
    const server = createServer({cert: readFileSync(cert), key: readFileSync(key)}, createTestApp());
    AgentJobs.init(resolveAgentTarget);
    server.on('upgrade', AgentJobs.upgrade);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const panelUrl = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
      const { token, command } = await createInvitation({name: 'systemd', panelUrl, plugins: true});
      execFileSync('sudo', ['install','-m','0644',cert,ca]);
      const dropin = '/run/systemd/system/velafall-agent.service.d';
      execFileSync('sudo', ['mkdir','-p',dropin]);
      execFileSync('sudo', ['tee',dropin + '/test.conf'], { input: '[Service]\nEnvironment=SSL_CERT_FILE=' + ca + '\n' });
      const installer = await conversionInstaller(panelUrl);
      const child = spawn('sudo', ['env','SSL_CERT_FILE=' + ca,'CURL_CA_BUNDLE=' + ca,'bash',
        '-c',command.replace('--plugins', '--plugins --token-stdin')], {stdio: ['pipe','inherit','inherit']});
      child.stdin.end(token + '\n');
      expect((await once(child,'exit'))[0]).toBe(0);
      await vi.waitFor(() => {
        expect(db.prepare("SELECT metrics_json FROM hosts WHERE name='systemd'").get()?.metrics_json).toBeTruthy();
      }, { timeout: 12_000 });
      const pid = execFileSync('systemctl',['show','velafall-agent','-p','MainPID','--value'],{encoding:'utf8'}).trim();
      expect(execFileSync('ps',['-o','user:32=','-p',pid],{encoding:'utf8'}).trim()).toBe('velafall-agent');
      const hostId = Number(db.prepare("SELECT id FROM hosts WHERE name='systemd'").get()?.id);
      await vi.waitFor(() => expect(AgentJobs.connected(hostId)).toBe(true), {timeout: 5000});
      await vi.waitFor(() => expect(AgentJobs.automatic(hostId)).toBe(true), {timeout: 12000});
      await vi.waitFor(() => expect(db.prepare("SELECT agent_release FROM hosts WHERE id=?").get(hostId)?.agent_release).toBe(agentRelease),{timeout:30000});
      expect(execFileSync("systemctl",["is-active","velafall-agent-update.timer"],{encoding:"utf8"}).trim()).toBe("active");
      // Execute the same non-interactive installer used with a saved SSH login.
      const bootstrap = spawn('sudo', ['env','SSL_CERT_FILE=' + ca,'CURL_CA_BUNDLE=' + ca,'bash',
        '-c',await sshUpgradeInstaller(panelUrl,false)],{stdio:'inherit'});
      expect((await once(bootstrap,'exit'))[0]).toBe(0);
      await vi.waitFor(() => expect(AgentJobs.automatic(hostId)).toBe(true), {timeout: 12000});
      // Upgrade in place, keeping registration and the agent's own service account.
      const upgrade = spawn('sudo', ['env','SSL_CERT_FILE=' + ca,'CURL_CA_BUNDLE=' + ca,'bash',
        '-c', installer.manage],
        {stdio: 'inherit'});
      expect((await once(upgrade, 'exit'))[0]).toBe(0);
      await vi.waitFor(() => expect(AgentJobs.managed(hostId)).toBe(true), {timeout: 12000});
      db.prepare(`INSERT INTO installed_plugins(id,repo_id,version,manifest_json)
        VALUES ('fixture','official','1.0.0',?)`).run(JSON.stringify({id:'fixture',version:'1.0.0',kind:'runtime'}));
      const unit = 'velafall-fixture.service';
      execFileSync('sudo', ['tee', '/etc/systemd/system/' + unit], {
        input: '[Service]\nExecStart=/usr/bin/sleep 600\nDynamicUser=yes\n',
      });
      execFileSync('sudo', ['systemctl','daemon-reload']);
      // Build a disposable scratch container without a registry or external image.
      const container = 'velafall-test-container';
      writeFileSync(path.join(dir, 'fixture.go'), 'package main\nimport "time"\nfunc main(){time.Sleep(time.Hour)}\n');
      execFileSync('go', ['build','-o','fixture','fixture.go'], {cwd: dir, env: {...process.env, CGO_ENABLED: '0'}});
      const archive = execFileSync('tar', ['cf','-','fixture'], {cwd: dir, maxBuffer: 8 << 20});
      execFileSync('docker', ['import','-',container], {input: archive});
      execFileSync('docker', ['create','--name',container,'--stop-signal','SIGKILL',container,'/fixture']);
      const permission = (action: string, target: string) =>
        execFileSync('sudo', ['/usr/local/bin/velafall-agent-helper',action,'fixture',target]);
      for (const target of [container, unit]) permission('allow', target);
      for (const target of [unit, container]) {
        await vi.waitFor(() => expect(resolveAgentTarget(hostId, 0, 'fixture', target)).toBe(target), {timeout: 45000});
        for (const [action, expected] of [['start','running'],['restart','running'],['status','running'],['stop','stopped']]) {
          const job = AgentJobs.enqueue(hostId, 0, 'fixture', action, target);
          await vi.waitFor(() => expect(AgentJobs.list(hostId)[0]).toMatchObject({
            id: job.id, state: 'succeeded', serverId: 0, result: expected,
          }), {timeout: 12000});
        }
      }
      expect(db.prepare('SELECT * FROM server_records').all()).toEqual([]);
      for (const target of [container, unit]) permission('revoke', target);
      execFileSync('docker', ['rm',container]);
      // Reuse the registered host through the conversion service. Only replace
      // SSH with a local shell on this disposable VM. TLS, systemd and WSS are real.
      const id = 'amneziawg';
      const helper = '/usr/local/bin/velafall-agent-helper';
      const serverId = insertServer({host:'127.0.0.1'});
      const before = getServer(serverId);
      db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','2.6.0',?)")
        .run(id, JSON.stringify({id,version:'2.6.0',kind:'runtime'}));
      const provider = vi.spyOn(PluginRuntime,'agentProtocol').mockReturnValue('awg');
      const ssh = vi.spyOn(SshService,'withConnection').mockImplementation((_credentials, fn) => fn(async (command, options) => {
        const process = spawn('sudo', ['env','SSL_CERT_FILE='+ca,'CURL_CA_BUNDLE='+ca,'bash','-c',command]);
        let stdout = '';
        process.stdout.on('data', chunk => { stdout += chunk; });
        process.stderr.resume();
        process.stdin.end(typeof options === 'object' ? options.input : undefined);
        const [code] = await once(process,'close');
        return {code,stdout,stderr:''};
      }));
      expect(AgentJobs.supports(hostId, id)).toBe(true);
      expect(existsSync('/etc/velafall-agent-workers/amneziawg.sh')).toBe(false);
      try {
        expect(startConversion(serverId, panelUrl, false).state).toBe('running');
        await vi.waitFor(() => expect(conversionStatus(serverId)).toMatchObject({state:'succeeded'}), {timeout: 100000, interval: 500});
        expect(getServer(serverId)).toEqual({...before,host_id:hostId,agent_plugin_id:id});
        expect(AgentJobs.supports(hostId, id)).toBe(true);
        const result = await AgentJobs.task(hostId, 0, id, 'inspect', {}, () => true, workers[id].sha256);
        expect(result).toMatchObject({code: 0, stdout: '', stderr: ''});
        expect(AgentJobs.list(hostId)[0]).toMatchObject({
          action: 'inspect', pluginId: id, serverId: 0, state: 'succeeded',
        });
      } finally {
        provider.mockRestore();
        ssh.mockRestore();
        if (existsSync('/etc/velafall-agent-workers')) execFileSync('sudo', [helper, 'disable-plugin', id]);
      }
      await vi.waitFor(() => {
        expect(AgentJobs.connected(hostId)).toBe(true);
        expect(AgentJobs.supports(hostId, id)).toBe(false);
      }, {timeout: 45000});
      await expect(AgentJobs.task(hostId, 0, id, 'inspect', {}, () => true)).rejects.toThrow();
      // Use the published worker and real Docker without pulling an external image.
      expect(existsSync('/etc/velafall-agent-workers/privatebin.sh')).toBe(false);
      const manifest = {id:'privatebin',version:'1.0.5',kind:'docker-service'};
      db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official',?,?)")
        .run(manifest.id, manifest.version, JSON.stringify(manifest));
      db.prepare('UPDATE servers SET ssh_key=NULL,ssh_password=NULL WHERE id=?').run(serverId);

      try {
        await vi.waitFor(() => expect(AgentJobs.supports(hostId,manifest.id)).toBe(true), {timeout: 45000});
        await configureWorker(hostId,serverId,manifest.id,true);
        const result = await serviceAgent(manifest.id).run(getServer(serverId),'inspect',{});
        expect(result?.code).toBe(0);
        expect(result?.stdout.trim()).toBe('missing');
        expect(existsSync('/etc/velafall-agent-workers/privatebin.sh')).toBe(true);
        expect(await AgentJobs.task(hostId,serverId,manifest.id,'inspect',{},() => true,'0'.repeat(64)))
          .toMatchObject({code:125});
      } finally {
        execFileSync('sudo',[helper,'disable-plugin',manifest.id]);
      }
    } finally {
      AgentJobs.close();
      server.close();
      server.closeAllConnections();
      rmSync(dir, {recursive:true, force:true});
      if (existsSync('/etc/systemd/system/velafall-agent.service')) execFileSync('sudo', ['systemctl','stop','velafall-agent']);
    }
  }, 360_000,
);
