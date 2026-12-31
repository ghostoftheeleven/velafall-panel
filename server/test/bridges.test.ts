import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { execFile, type ExecFileException } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Тесты, которые запускают shell-скрипты каскада с Unix-окружением (PATH вида /usr/bin:/bin, /bin/bash), выполняются
 * только на Linux/macOS — как в CI. На Windows `sh`/`bash` либо не находятся с таким PATH, либо ведут в WSL без /bin/bash,
 * и проверяемый код не доходит до своих веток (#91). Там эти тесты явно пропускаются.
 */
const POSIX = process.platform !== 'win32';
const POSIX_ONLY = ' [только Linux/macOS: нужен POSIX shell]';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { generate } from 'selfsigned';
import { db, initDatabase, setSetting } from '../src/db/index.js';
import { BRIDGE_HOLD_MS, BridgeService, buildBridgeRules, expectedRuleCount, parseHealth } from '../src/services/bridge.service.js';
import {
  applyCascadeContainer, cascadeContainer, cascadeFirewallRemoval, cascadeFirewallScript, cascadePortCandidates, cascadePortScript, cascadeRunning,
  removeCascadeContainer,
} from '../src/services/bridge-cascade.service.js';
import { decryptSecret, encryptSecret } from '../src/services/secrets.service.js';
import { DEFAULT_REALITY_TARGETS } from '../src/utils/vless-params.js';
import * as realityCheck from '../src/utils/reality-check.js';
import { createAdminApi } from './helpers/api.js';
import { getServer, insertClient, insertServer, insertSubscriber } from './helpers/db.js';
import { stubSsh, type SshCall } from './helpers/ssh-stub.js';
import { startTestServer, type TestEnv } from './test-app.js';

// Не блокируем общий цикл событий тестового HTTP-сервера и его клиента во время работы оболочки.
const execute = promisify(execFile);
const SHELL_TEST_MS = 30_000;

// Установленные на хосте средства управления не участвуют в сценариях. Нужные подмены задаёт сам тест.
function fixturePath(bin: string) {
  for (const name of ['docker', 'iptables', 'ufw', 'firewall-cmd', 'systemctl', 'sysctl']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  return `${bin}:/usr/bin:/bin`;
}

/** Только числовой код завершения — результат сценария. Сбой запуска или сигнал прерывает тест. */
async function shellResult(shell: 'sh' | 'bash', script: string, env: NodeJS.ProcessEnv) {
  try {
    const result = await execute(shell, ['-c', script], { env, encoding: 'utf8' });
    return { code: 0, ...result };
  } catch (error) {
    const { code, stdout = '', stderr = '' } = error as ExecFileException;
    if (typeof code !== 'number') throw error;
    return { code, stdout, stderr };
  }
}

/**
 * Мосты в странах пользователей: установка по SSH, правила пересылки из БД, решение «нужен мост» и подмена адреса в подписке.
 * SSH подменён (stubSsh), сеть не используется.
 */

let env: TestEnv;
let api: ReturnType<typeof createAdminApi>['api'];

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  ({ api } = createAdminApi(env, 'bridgeadmin', 'BridgeAdminPass-1'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await env.close();
});

const decode = (b64: string) => Buffer.from(b64, 'base64').toString();
const decodeLinks = (body: string) => decode(body).split('\n').filter(Boolean);
const linkName = (link: string) => decodeURIComponent(link.split('#')[1] ?? '');
const linkConf = (link: string) => Buffer.from(link.slice('awg://'.length).split('#')[0], 'base64url').toString();

/** SSH-ответы моста: установка — успех, проверка — по состоянию `health` */
function bridgeSsh(health = { rules: -1, first: true }, fail?: (call: SshCall) => boolean, extra?: (call: SshCall) => { code?: number; stdout?: string } | undefined) {
  return stubSsh((call) => {
    const custom = extra?.(call);
    if (custom) return custom;
    if (fail?.(call)) return { code: 1, stderr: 'iptables: No chain/target/match by that name.' };
    if (call.command.includes('deploy-bridge')) return { stdout: '[1/4] ...\n---DEMENTIA_BRIDGE_OK---\n' };
    if (call.command.includes('RULES $(')) {
      return { stdout: `RULES ${health.rules}\nFIRST ${health.first ? '-A FORWARD -j DEMENTIA-BRIDGE-FWD' : '-A FORWARD -j ufw-before-forward'}\nPRE 1\n` };
    }
    return {};
  });
}

async function withLocalServer<T>(server: net.Server, test: (port: number) => Promise<T>): Promise<T> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return await test((server.address() as net.AddressInfo).port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('проверка сертификата Reality', () => {
  it('проверяет доверие к цепочке и имя SNI, даже когда подключение идёт по IP', async () => {
    const name = 'mask.example';
    const { private: key, cert } = await generate([{ name: 'commonName', value: name }], {
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: name }] }],
    });
    await withLocalServer(tls.createServer({ key, cert }), async (port) => {
      expect(await realityCheck.checkRealityCertificate('127.0.0.1', port, name, { ca: cert })).toBe(true);
      expect(await realityCheck.checkRealityCertificate('127.0.0.1', port, 'wrong.example', { ca: cert })).toBe(false);
      expect(await realityCheck.checkRealityCertificate('127.0.0.1', port, name)).toBe(false);
    });
  });

  it('закрывает молчащий или слишком большой ответ TLS', async () => {
    await withLocalServer(net.createServer((socket) => socket.resume()), async (port) => {
      expect(await realityCheck.checkRealityCertificate('127.0.0.1', port, 'mask.example', { timeoutMs: 50 })).toBe(false);
    });
    await withLocalServer(net.createServer((socket) => {
      socket.on('error', () => {});
      socket.resume();
      socket.write(Buffer.alloc(256 * 1024));
    }), async (port) => {
      expect(await realityCheck.checkRealityCertificate('127.0.0.1', port, 'mask.example')).toBe(false);
    });
  });

  it('проверяет VLESS из статистического цикла и исключает нерабочий мост из подписок', async () => {
    bridgeSsh();
    const probe = vi.spyOn(realityCheck, 'checkRealityCertificate').mockResolvedValue(false);
    const server = insertServer({ name: 'Reality exit', awgPort: 443 });
    db.prepare("UPDATE vpn_nodes SET protocol = 'vless', reality_sni = 'mask.example' WHERE id = ?").run(server);
    const result = await api('/api/bridges', 'POST', {
      name: 'Reality entrance', host: 'bridge.example', country: 'nz', ssh_password: 'secret',
      links: [{ server_id: server }],
    });
    const bridge = result.body.bridge.id as number;
    try {
      setSetting('probe_enabled', '0');
      await BridgeService.checkAll();
      expect(probe).toHaveBeenCalledWith('bridge.example', 443, 'mask.example');
      expect(BridgeService.get(bridge).links[0].check_ok).toBe(false);
      expect(BridgeService.routesFor('nz').has(server)).toBe(false);
      await BridgeService.checkAll();
      expect(probe).toHaveBeenCalledTimes(1);

      probe.mockResolvedValue(true);
      await BridgeService.checkLinks('vless');
      expect(BridgeService.get(bridge).links[0].check_ok).toBe(true);
      expect(BridgeService.routesFor('nz').get(server)?.bridge_id).toBe(bridge);
      probe.mockClear();
      const update = db.prepare('UPDATE bridge_links SET cascade_pending = ?, mode = ? WHERE bridge_id = ?');
      update.run(1, 'main', bridge);
      await BridgeService.checkLinks('vless');
      update.run(0, 'off', bridge);
      await BridgeService.checkLinks('vless');
      expect(probe).not.toHaveBeenCalled();
    } finally {
      db.prepare('DELETE FROM bridges WHERE id = ?').run(bridge);
      db.prepare('DELETE FROM servers WHERE id = ?').run(server);
      setSetting('probe_enabled', null);
    }
  });
});

describe('правила пересылки', () => {
  it('DNAT только для пакетов на адреса моста, UDP на порт AmneziaWG, TCP — на заглушку ноды', () => {
    const rules = buildBridgeRules([
      { listen_port: 51820, host: '203.0.113.9', awg_port: 51820, stub_port: 34567 },
      { listen_port: 40001, host: 'de.example.com', awg_port: 51820, stub_port: null },
    ]);
    expect(rules).toContain('iptables -t nat -I PREROUTING 1 -m addrtype --dst-type LOCAL -j DEMENTIA-BRIDGE');
    expect(rules).toContain('iptables -I FORWARD 1 -j DEMENTIA-BRIDGE-FWD');
    expect(rules).toContain('TARGET_IP_0=$(resolve \'203.0.113.9\')');
    expect(rules).toContain('TARGET_IP_1=$(resolve \'de.example.com\')');
    expect(rules).toContain('forward udp 51820 "$TARGET_IP_0" 51820');
    expect(rules).toContain('forward tcp 51820 "$TARGET_IP_0" 34567');
    expect(rules).toContain('forward udp 40001 "$TARGET_IP_1" 51820');
    expect(rules).not.toContain("forward tcp 40001");
    expect(rules).toContain('echo "---RULES 3"');
  });

  it('нода VLESS пересылается только по TCP на свой порт, без заглушки', () => {
    const links = [
      { listen_port: 443, host: '203.0.113.10', awg_port: 443, stub_port: 34567, protocol: 'vless' },
      { listen_port: 51820, host: '203.0.113.9', awg_port: 51820, stub_port: null, protocol: 'awg' },
    ];
    const rules = buildBridgeRules(links);
    expect(rules).toContain('forward tcp 443 "$TARGET_IP_0" 443');
    expect(rules).not.toContain("forward udp 443");
    expect(rules).not.toContain('34567');
    expect(rules).toContain('forward udp 51820 "$TARGET_IP_1" 51820');
    expect(rules).toContain('echo "---RULES 2"');
    expect(expectedRuleCount(links)).toBe(2);
  });

  it('адрес ноды проверяется до подстановки в скрипт; IPv6 не поддерживается', () => {
    expect(() => buildBridgeRules([{ listen_port: 1, host: "1.2.3.4'; reboot; '", awg_port: 2, stub_port: null }])).toThrow(/не поддерживается/);
    expect(() => buildBridgeRules([{ listen_port: 1, host: '2001:db8::1', awg_port: 2, stub_port: null }])).toThrow(/не поддерживается/);
  });

  it.skipIf(!POSIX)('временный сбой DNS завершает скрипт до очистки действующих цепочек iptables' + POSIX_ONLY, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-rules-'));
    try {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      const log = path.join(root, 'iptables.log');
      const PATH = fixturePath(bin);
      fs.writeFileSync(path.join(bin, 'getent'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'iptables'), '#!/bin/sh\necho "$*" >> "$IPTABLES_LOG"\n', { mode: 0o755 });
      const script = buildBridgeRules([{ listen_port: 51820, host: 'node.example.com', awg_port: 51820, stub_port: null }]);
      const { code, stderr } = await shellResult('sh', script, { PATH, IPTABLES_LOG: log });
      expect(code).not.toBe(0);
      expect(stderr).toContain('Не удалось определить IP-адрес ноды node.example.com');
      expect(fs.existsSync(log)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, SHELL_TEST_MS);

  it('разбор проверки: число правил, переход первым в FORWARD, переход из PREROUTING', () => {
    expect(parseHealth('RULES 3\nFIRST -A FORWARD -j DEMENTIA-BRIDGE-FWD\nPRE 1\n')).toEqual({ rules: 3, forwardFirst: true, prerouting: true });
    expect(parseHealth('RULES 0\nFIRST -A FORWARD -j DOCKER-USER\nPRE 0\n')).toEqual({ rules: 0, forwardFirst: false, prerouting: false });
  });
});

let candidates_n = 0;

describe('каскад XHTTP', () => {
  const fixtures: { bridge: number; server: number }[] = [];
  afterEach(() => {
    for (const { bridge, server } of fixtures.splice(0)) {
      db.prepare('DELETE FROM bridges WHERE id = ?').run(bridge);
      db.prepare('DELETE FROM servers WHERE id = ?').run(server);
    }
  });

  const setup = async () => {
    const server = insertServer({ name: 'Cascade exit', awgPort: 52301 });
    const result = await api('/api/bridges', 'POST', {
      name: 'Cascade entrance', host: `bridge-${server}.example.com`, country: 'ca', ssh_password: 'secret',
      links: [{ server_id: server }],
    });
    expect(result.body.success).toBe(true);
    const bridge = result.body.bridge.id as number;
    fixtures.push({ bridge, server });
    const endpoint = `/api/bridges/${bridge}/links/${server}/cascade`;
    return { server, bridge, endpoint };
  };

  it('заменяет DNAT без смены порта, ограничивает назначение и скрывает ключи от API', async () => {
    const ssh = bridgeSsh();
    const { server, bridge, endpoint } = await setup();
    db.prepare('UPDATE vpn_nodes SET stub_port = 30881 WHERE id = ?').run(server);
    expect((await api(endpoint, 'PUT', { port: '8443' })).status).toBe(400);
    expect((await api(endpoint, 'PUT', { port: 22 })).status).toBe(409);
    const result = await api(endpoint, 'PUT', { port: 8443 });
    expect(result.status).toBe(200);
    expect(result.body.bridge.links[0]).toMatchObject({ cascade_port: 8443, listen_port: 52301 });
    const configs = ssh.calls.filter((call) => call.command.includes('config.new.json')).map((call) => JSON.parse(call.input!));
    expect(configs).toHaveLength(2);
    expect(configs[0].outbounds[0].protocol).toBe('blackhole');
    expect(configs[0].outbounds[1].settings.finalRules).toEqual([
      { action: 'allow', network: 'udp', ip: ['127.0.0.1'], port: 52301 },
      { action: 'allow', network: 'tcp', ip: ['127.0.0.1'], port: 30881 },
      { action: 'block' },
    ]);
    expect(configs[0].routing.rules).toEqual([
      { type: 'field', network: 'udp', ip: ['127.0.0.1'], port: 52301, outboundTag: 'loopback' },
      { type: 'field', network: 'tcp', ip: ['127.0.0.1'], port: 30881, outboundTag: 'loopback' },
    ]);
    expect(configs[1].inbounds.map((inbound: any) => inbound.port)).toEqual([52301, 52301]);
    const { id, privateKey } = {
      id: configs[0].inbounds[0].settings.clients[0].id,
      privateKey: configs[0].inbounds[0].streamSettings.realitySettings.privateKey,
    };
    const stored = db.prepare('SELECT cascade_secret FROM bridge_links WHERE bridge_id = ?').get(bridge) as { cascade_secret: string };
    expect(stored.cascade_secret).toMatch(/^enc:v1:/);
    expect(JSON.stringify(result.body)).not.toContain(id);
    expect(JSON.stringify(result.body)).not.toContain(privateKey);
    expect(ssh.calls.map((call) => call.command).join('\n')).not.toContain(id);
    const applied = ssh.calls.findLast((call) => call.command.includes('rules.sh.new'))?.input;
    expect(applied).toContain('clear_bridge_conntrack udp 52301 --dst-nat');
    expect(applied).not.toContain('forward udp 52301');
    expect(BridgeService.routesFor('ca').get(server)?.port).toBe(52301);

    expect((await api(`/api/bridges/${bridge}/links`, 'PUT', { links: [] })).status).toBe(409);
    expect((await api(`/api/servers/${server}`, 'DELETE')).status).toBe(409);
    expect((await api(endpoint, 'PUT', { port: null })).status).toBe(200);
    expect(ssh.calls.findLast((call) => call.command.includes('rules.sh.new'))?.input).toContain('forward udp 52301');
    expect(BridgeService.get(bridge).links[0].cascade_port).toBeNull();
  });

  /** Нода по SSH: свободный порт — первый из списка кандидатов, не входящий в `busy` (как это делает скрипт на ноде) */
  const nodeSsh = (busy: number[] = [], code = 0) => bridgeSsh(undefined, undefined, (call) => {
    if (!call.command.includes('---CASCADE_PORT')) return undefined;
    const list = /for p in ([\d ]+); do/.exec(call.command)?.[1].split(' ').map(Number) ?? [];
    const free = list.find((p) => !busy.includes(p));
    if (code) return { code };
    return free ? { stdout: `---CASCADE_PORT ${free}\n` } : { code: 4 };
  });

  it('подбирает свободный порт сам, обходит порты соседних нод и открывает его в фаерволе ноды', async () => {
    const ssh = nodeSsh([8443]); // 8443 слушает чужая служба
    const { server, bridge, endpoint } = await setup();
    const host = (db.prepare('SELECT host FROM servers WHERE id = ?').get(server) as { host: string }).host;
    const sibling = insertServer({ name: 'Neighbour', host, awgPort: 52399 });
    db.prepare('UPDATE vpn_nodes SET stub_port = 2053, extra_ports = ? WHERE id = ?').run(JSON.stringify([2083]), sibling);
    fixtures.push({ bridge: 0, server: sibling });
    const result = await api(endpoint, 'PUT', { port: 'auto' });
    expect(result.status).toBe(200);
    const check = ssh.calls.find((call) => call.command.includes('---CASCADE_PORT'))!;
    const candidates = /for p in ([\d ]+); do/.exec(check.command)![1].split(' ').map(Number);
    expect(candidates).toContain(8443);
    expect(candidates).not.toContain(2053); // заглушка соседней ноды
    expect(candidates).not.toContain(2083); // её запасной порт
    expect(candidates).not.toContain(52399);
    expect(result.body.bridge.links[0].cascade_port).toBe(2087);
    const firewall = ssh.calls.find((call) => call.command.includes('ufw allow') && call.command.includes('port=2087'));
    expect(firewall).toBeTruthy();
    expect(db.prepare('SELECT cascade_port FROM bridge_links WHERE bridge_id = ?').get(bridge)).toEqual({ cascade_port: 2087 });
  });

  it('заданный вручную порт, который кто-то слушает на ноде, отклоняется до изменений', async () => {
    const ssh = nodeSsh([], 3);
    const { bridge, endpoint } = await setup();
    const result = await api(endpoint, 'PUT', { port: 8443 });
    expect(result.status).toBe(409);
    expect(result.body.error).toMatch(/занят/);
    expect(db.prepare('SELECT cascade_port FROM bridge_links WHERE bridge_id = ?').get(bridge)).toEqual({ cascade_port: null });
    expect(ssh.calls.some((call) => call.command.includes('config.new.json'))).toBe(false);
  });

  it('автоподбор без свободных портов и без списка слушающих завершается понятной ошибкой', async () => {
    nodeSsh([], 4);
    const { endpoint } = await setup();
    expect((await api(endpoint, 'PUT', { port: 'auto' })).status).toBe(409);
    vi.restoreAllMocks();
    nodeSsh([], 5);
    expect((await api(endpoint, 'PUT', { port: 'auto' })).status).toBe(502);
  });

  it.skipIf(!POSIX)('скрипт подбора на ноде пропускает слушающие порты (ss) и не доверяет пустому списку' + POSIX_ONLY, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-ss-'));
    try {
      const PATH = fixturePath(dir);
      const run = (listing: string, ports: number[]) => {
        // ss вызывается с -Hlnt: подмена повторяет настоящий формат «State Recv-Q Send-Q Local Peer» без заголовка
        fs.writeFileSync(path.join(dir, 'ss'), `#!/bin/sh\ncat <<'EOF'\n${listing}\nEOF\n`, { mode: 0o755 });
        return shellResult('sh', cascadePortScript(ports), { PATH });
      };
      expect(cascadePortScript([8443])).toContain('ss -Hlnt');
      expect(cascadePortScript([8443])).not.toContain('ss -Hlntu');
      expect(cascadePortScript([8443])).toContain('cat tcp tcp6');
      expect(cascadePortScript([8443])).not.toContain('udp udp6');
      const listing = 'LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:*\nLISTEN 0 128 *:22 *:*';
      await expect(run(listing, [8443, 2053, 2083])).resolves.toMatchObject({ code: 0, stdout: '---CASCADE_PORT 2053\n' });
      await expect(run(listing, [8443])).resolves.toMatchObject({ code: 3 });
      await expect(run('LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:*\nLISTEN 0 4096 0.0.0.0:2053 0.0.0.0:*', [8443, 2053])).resolves.toMatchObject({ code: 4 });
      await expect(run('', [8443])).resolves.toMatchObject({ code: 5 });
      // TCP-порт, опубликованный Docker без userland-proxy (сокета нет) или занятый чужим DNAT, тоже считается занятым
      fs.writeFileSync(path.join(dir, 'docker'), "#!/bin/sh\necho '0.0.0.0:2053->2053/tcp, :::2053->2053/tcp'\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'iptables'), "#!/bin/sh\necho '-A DOCKER ! -i docker0 -p tcp -m tcp --dport 2083 -j DNAT --to-destination 172.17.0.2:2083'\n", { mode: 0o755 });
      await expect(run('LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:*', [8443, 2053, 2083, 2087])).resolves.toMatchObject({ code: 0, stdout: '---CASCADE_PORT 2087\n' });
      // UDP-пересылки Docker и чужие UDP DNAT каскаду не мешают
      fs.writeFileSync(path.join(dir, 'docker'), "#!/bin/sh\necho '0.0.0.0:2053->2053/udp, :::2053->2053/udp'\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'iptables'), "#!/bin/sh\necho '-A DOCKER ! -i docker0 -p udp -m udp --dport 2083 -j DNAT --to-destination 172.17.0.2:2083'\n", { mode: 0o755 });
      await expect(run('LISTEN 0 4096 0.0.0.0:8443 0.0.0.0:*', [8443, 2053])).resolves.toMatchObject({ code: 0, stdout: '---CASCADE_PORT 2053\n' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, SHELL_TEST_MS);

  it.skipIf(!POSIX)('каскад снимает только собственные правила ufw и firewalld' + POSIX_ONLY, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-fw-'));
    const name = 'dementia-cascade-node-1-2-abcd';
    const state = path.join(root, name);
    const PATH = fixturePath(root);
    const run = (script: string) => execute('sh', ['-ec', script], { cwd: root, env: { PATH } });
    const open = cascadeFirewallScript(8443, name, root, root);
    const close = cascadeFirewallRemoval(state);
    try {
      fs.writeFileSync(path.join(root, 'ufw'), `#!/bin/sh
case "$1" in
  status) [ -f inactive ] && exit 1; echo 'Status: active'; cat rules ;;
  allow) echo "[ 2] $2 ALLOW Anywhere # $4" >> rules ;;
  --force) [ "$3" = 2 ] || exit 1; sed -i '/^\\[ 2\\]/d' rules ;;
esac`, { mode: 0o755 });
      const rules = path.join(root, 'rules');
      fs.writeFileSync(rules, '8443/tcp ALLOW Anywhere\n');
      await run(open);
      expect(fs.existsSync(path.join(state, 'ufw'))).toBe(false);
      fs.writeFileSync(rules, '443/tcp ALLOW Anywhere\n');
      await run(open);
      expect(fs.readFileSync(rules, 'utf8')).toContain(name);
      await run(close);
      expect(fs.readFileSync(rules, 'utf8')).toBe('443/tcp ALLOW Anywhere\n');
      fs.writeFileSync(path.join(root, 'inactive'), '');
      fs.writeFileSync(path.join(root, 'firewall-cmd'), `#!/bin/sh
scope=runtime
case "$1" in --state) exit 0 ;; --get-default-zone) echo public; exit 0 ;; --permanent) scope=permanent; shift ;; esac
[ "$1" = --zone=public ] || exit 2
case "$2" in
  --query-port=8443/tcp) test -f "$scope" ;;
  --add-port=8443/tcp) touch "$scope" ;;
  --remove-port=8443/tcp) rm "$scope" ;;
  *) exit 2 ;;
esac`, { mode: 0o755 });
      const runtime = path.join(root, 'runtime');
      const permanent = path.join(root, 'permanent');
      fs.writeFileSync(runtime, '');
      await run(open);
      await run(open);
      expect(fs.existsSync(permanent)).toBe(true);
      await run(close);
      expect(fs.existsSync(permanent)).toBe(false);
      expect(fs.existsSync(runtime)).toBe(true);
      fs.unlinkSync(runtime);
      await run(open);
      await run(close);
      expect(fs.existsSync(runtime)).toBe(false);
      expect(fs.existsSync(permanent)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, SHELL_TEST_MS);

  it.skipIf(!POSIX)('голый iptables: правило ACCEPT ставится только при ограничивающем INPUT, переживает перезагрузку и снимается с каскадом' + POSIX_ONLY, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-fw-'));
    try {
      const bin = path.join(root, 'bin');
      const state = path.join(root, 'rules');
      const dir = path.join(root, 'cascade');
      const units = path.join(root, 'units');
      fs.mkdirSync(bin);
      fs.mkdirSync(units);
      const PATH = fixturePath(bin);
      const fake = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      // Подмена iptables: -S INPUT печатает политику, -C/-I/-D работают с файлом-состоянием
      fake('iptables', `S=${state}; touch $S
case "$1" in
  -S) echo "$POLICY" ;;
  -C) shift 2; grep -qx -- "$*" $S ;;
  -I) shift 3; echo "$*" >> $S ;;
  -D) shift 2; grep -qxF -- "$*" $S || exit 1; grep -vxF -- "$*" $S > $S.new; mv $S.new $S ;;
esac`);
      fake('systemctl', `echo "$*" >> ${root}/systemctl.log`);
      const name = 'dementia-cascade-node-1-2-abcd';
      const run = (script: string, policy = '-P INPUT DROP') =>
        execute('sh', ['-c', script], { env: { PATH, POLICY: policy } });
      const rules = () => (fs.existsSync(state) ? fs.readFileSync(state, 'utf8').split('\n').filter(Boolean) : []);

      await run(cascadeFirewallScript(8443, name, dir, units), '-P INPUT ACCEPT');
      expect(rules()).toEqual([]); // INPUT ничего не режет — ничего не меняем
      expect(fs.existsSync(path.join(dir, name))).toBe(false);

      await run(cascadeFirewallScript(8443, name, dir, units));
      await run(cascadeFirewallScript(8443, name, dir, units)); // повтор не дублирует правило
      expect(rules()).toEqual(['-p tcp --dport 8443 -m comment --comment dementia-cascade -j ACCEPT']);
      expect(fs.readFileSync(path.join(dir, name, 'port'), 'utf8').trim()).toBe('8443');
      expect(fs.readFileSync(path.join(units, 'velafall-cascade-ports.service'), 'utf8')).toContain(`ExecStart=/bin/sh ${dir}/open-ports.sh`);
      expect(fs.readFileSync(path.join(root, 'systemctl.log'), 'utf8')).toContain('enable velafall-cascade-ports.service');

      fs.writeFileSync(state, ''); // «перезагрузка»: правила потеряны, служба применяет сохранённые порты
      await run(`sh ${dir}/open-ports.sh`);
      expect(rules()).toHaveLength(1);

      // Снятие каскада (фрагмент removeCascadeContainer) убирает правило и файл порта
      await run(cascadeFirewallRemoval(path.join(dir, name)));
      expect(rules()).toEqual([]);
      expect(fs.existsSync(path.join(dir, name, 'port'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, SHELL_TEST_MS);

  it('включение каскада вызывает открытие порта с именем контейнера ноды', async () => {
    const ssh = nodeSsh([]);
    const { endpoint } = await setup();
    expect((await api(endpoint, 'PUT', { port: 8443 })).status).toBe(200);
    const open = ssh.calls.find((call) => call.command.includes('port=8443') && call.command.includes('iptables -S INPUT'));
    expect(open?.command).toContain('dementia-cascade-node-');
  });

  it('кандидаты не содержат занятых панелью портов и не повторяются', () => {
    const candidates = cascadePortCandidates(new Set([8443, 30000]), () => 30000 + (candidates_n++ % 5));
    expect(candidates).not.toContain(8443);
    expect(candidates).not.toContain(30000);
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('снимает частично развёрнутый каскад и восстанавливает прежнюю пересылку после сбоя', async () => {
    const ssh = bridgeSsh(undefined, (call) => call.command.includes('/dev/tcp/'));
    const { server, bridge, endpoint } = await setup();
    const result = await api(endpoint, 'PUT', { port: 8443 });
    expect(result.status).toBe(502);
    expect(result.body.bridge).toMatchObject({ needs_apply: false, links: [{ server_id: server, cascade_port: null }] });
    expect(ssh.calls.filter((call) => call.command.includes('rmdir "/etc/dementia-cascade/'))).toHaveLength(2);
    expect(ssh.calls.findLast((call) => call.command.includes('rules.sh.new'))?.input).toContain('forward udp 52301');
    expect(BridgeService.routesFor('ca').get(server)?.bridge_id).toBe(bridge);
  });

  it('недоступная нода одной привязки не блокирует правила и другие привязки моста', async () => {
    bridgeSsh();
    const { server, bridge, endpoint } = await setup();
    expect((await api(endpoint, 'PUT', { port: 8443 })).status).toBe(200);
    const second = insertServer({ name: 'Second exit', host: `second-${server}.example.com`, awgPort: 52302 });
    fixtures.push({ bridge: 0, server: second });

    // нода первой привязки перестала отвечать по SSH
    const nodeHost = (db.prepare('SELECT host FROM servers WHERE id = ?').get(server) as { host: string }).host;
    const offline = stubSsh((call) => {
      if (call.host === nodeHost) throw new Error('connect ETIMEDOUT');
      if (call.command.includes('deploy-bridge')) return { stdout: '---DEMENTIA_BRIDGE_OK---' };
      return {};
    });
    const result = await api(`/api/bridges/${bridge}/links`, 'PUT', { links: [{ server_id: server }, { server_id: second }] });
    expect(result.status).toBe(200);
    const stored = BridgeService.get(bridge);
    expect(stored.links.map((l: any) => l.server_id).sort()).toEqual([server, second].sort());
    // каскад проблемной привязки помечен неприменённым и в подписку не выдаётся; новая привязка применена
    expect(stored.links.find((l: any) => l.server_id === server)).toMatchObject({ cascade_port: 8443, cascade_pending: true });
    expect(stored.last_error).toContain('Каскад XHTTP не применён');
    expect(stored.needs_apply).toBe(false);
    expect(BridgeService.routesFor('ca').get(server)).toBeUndefined();
    expect(BridgeService.routesFor('ca').get(second)?.bridge_id).toBe(bridge);
    expect(offline.calls.findLast((call) => call.command.includes('rules.sh.new'))?.input).toContain(`forward udp 52302`);

    // нода вернулась — следующая попытка применяет каскад и снимает пометку
    bridgeSsh();
    expect((await BridgeService.requestApply(bridge)).success).toBe(true);
    expect(BridgeService.get(bridge).links.find((l: any) => l.server_id === server)).toMatchObject({ cascade_pending: false });
    expect(BridgeService.get(bridge).last_error).toBeNull();
  });

  it('ждёт скачивания образа на обеих сторонах до замены контейнеров и DNAT', async () => {
    const pullStarted = Promise.withResolvers<void>();
    const pullFinished = Promise.withResolvers<void>();
    let pulls = 0;
    const ssh = stubSsh(async (call) => {
      if (call.command.includes('deploy-bridge')) return { stdout: '---DEMENTIA_BRIDGE_OK---' };
      if (call.command.includes('docker pull') && ++pulls === 2) {
        pullStarted.resolve();
        await pullFinished.promise;
      }
    });
    const { endpoint } = await setup();
    const applying = api(endpoint, 'PUT', { port: 8443 });
    try {
      await Promise.race([pullStarted.promise, applying.then(() => { throw new Error('Каскад завершился до загрузки образа'); })]);
      expect(ssh.calls.some((call) => call.command.includes('config.new.json') || call.command.includes('rules.sh.new'))).toBe(false);
      const downloads = ssh.spy.mock.calls.filter(([, command]) => command.includes('docker pull'));
      expect(downloads).toHaveLength(2);
      for (const [, command, options] of downloads) {
        expect(command).toContain('timeout -s TERM -k 30 1080 docker pull');
        expect(options).toMatchObject({ timeoutMs: 20 * 60 * 1000 });
      }
    } finally {
      pullFinished.resolve();
    }
    expect((await applying).body.success).toBe(true);
  });

  it.each([
    ['docker pull', 'Не удалось скачать образ Xray'],
    ['/proc/net/udp', 'включите userland-proxy'],
    ['--cascade-dependencies', 'Не удалось установить зависимости каскада'],
  ])('возвращает DNAT, если предварительная проверка %s не прошла', async (command, error) => {
    const ssh = bridgeSsh(undefined, (call) => call.command.includes(command));
    const { bridge, endpoint, server } = await setup();
    const result = await api(endpoint, 'PUT', { port: 8443 });
    expect(result.status).toBe(502);
    expect(result.body.error).toContain(error);
    expect(result.body.bridge).toMatchObject({ needs_apply: false, links: [{ cascade_port: null, listen_port: 52301 }] });
    expect(ssh.calls.some((call) => call.input?.startsWith('{"log":'))).toBe(false);
    expect(ssh.calls.findLast((call) => call.command.includes('rules.sh.new'))?.input).toContain('forward udp 52301');
    expect(BridgeService.routesFor('ca').get(server)?.bridge_id).toBe(bridge);
  });

  it('проверяет и устанавливает зависимости только для каскада до скачивания Xray', async () => {
    const ssh = bridgeSsh();
    const { endpoint } = await setup();
    expect(ssh.calls.some((call) => call.command.includes('--cascade-dependencies'))).toBe(false);
    expect((await api(endpoint, 'PUT', { port: 8443 })).status).toBe(200);
    const dependencyCheck = ssh.calls.findIndex((call) => call.command.includes('--cascade-dependencies'));
    const download = ssh.calls.findIndex((call) => call.command.includes('docker pull'));
    expect(dependencyCheck).toBeGreaterThanOrEqual(0);
    expect(download).toBeGreaterThan(dependencyCheck);
    expect(ssh.calls[dependencyCheck].input).toContain('install_cascade_dependencies');
  });

  it('ошибка зависимостей моста содержит причину из вывода скрипта', async () => {
    bridgeSsh(undefined, undefined, (call) => call.command.includes('--cascade-dependencies')
      ? { code: 1, stderr: 'noise\n[каскад] Docker установлен, но не запускается\n' } : undefined);
    const { endpoint } = await setup();
    const result = await api(endpoint, 'PUT', { port: 8443 });
    expect(result.status).toBe(502);
    expect(result.body.error).toContain('Не удалось установить зависимости каскада');
    expect(result.body.error).toContain('Подробности: [каскад] Docker установлен, но не запускается');
  });

  describe.skipIf(!POSIX)('скрипт зависимостей каскада на мосту' + POSIX_ONLY, () => {
    const script = fs.readFileSync(path.join(process.env.VELAFALL_TEST_PLUGINS!, 'shared/vpn/scripts/deploy-bridge.sh'), 'utf8');
    const start = script.indexOf('# Каждая команда с явным');
    const end = script.indexOf('if [[ "${1:-}" == --cascade-dependencies');
    const functions = script.slice(start, end);
    // Внешние команды подменены функциями: docker.com недоступен (curl падает), docker.io ставится из репозитория дистрибутива
    const run = (distroInstallWorks: boolean) => {
      const prelude = `
        set -euo pipefail
        log=$(mktemp)
        trap 'rm -f "$log"' EXIT
        command() { if [ "$1" = -v ]; then case "$2" in apt-get|ip|conntrack) return 0 ;; docker) [ -n "\${HAVE_DOCKER:-}" ] ;; *) type "$2" >/dev/null 2>&1 ;; esac; else builtin command "$@"; fi; }
        ip() { return 0; }
        conntrack() { return 0; }
        install() { return 0; }
        chmod() { return 0; }
        curl() { return 22; }
        gpg() { cat >/dev/null; }
        systemctl() { return 0; }
        apt-get() { echo "apt-get $*" >> "$log"; case "$*" in *docker.io*) ${distroInstallWorks ? 'HAVE_DOCKER=1; docker() { return 0; }' : 'return 100'} ;; esac; }
      `;
      return shellResult('bash', `${prelude}\n${functions}\ninstall_cascade_dependencies; echo OK; cat "$log"`, { PATH: '/usr/bin:/bin' });
    };

    it('если download.docker.com недоступен, ставит docker.io из репозитория дистрибутива', async () => {
      const result = await run(true);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('apt-get install -y docker.io');
    }, SHELL_TEST_MS);

    it('если не получилось ни то, ни другое, завершается с понятной причиной', async () => {
      const result = await run(false);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('[каскад] Не удалось установить Docker');
    }, SHELL_TEST_MS);
  });

  it('API каскада передаёт сайт маскировки из запроса; неверное имя — 400 без обращения к серверам', async () => {
    const ssh = bridgeSsh();
    const { bridge, server } = await setup();
    const before = ssh.calls.length;
    const bad = await api(`/api/bridges/${bridge}/links/${server}/cascade`, 'PUT', { port: 8443, sni: 'https://mask.example' });
    expect(bad.status).toBe(400);
    expect(ssh.calls).toHaveLength(before);
    const ok = await api(`/api/bridges/${bridge}/links/${server}/cascade`, 'PUT', { port: 8443, sni: 'api.mask.example' });
    expect(ok.status).toBe(200);
    const configs = ssh.calls.filter((call) => call.input?.startsWith('{"log":')).map((call) => JSON.parse(call.input!));
    expect(configs[0].inbounds[0].streamSettings.realitySettings.serverNames).toEqual(['api.mask.example']);
    // Имя сайта маскировки хранится только в зашифрованном секрете и в ответе API не раскрывается
    expect(JSON.stringify(ok.body)).not.toContain('api.mask.example');
  });

  it('сохраняет выбранный SNI зашифрованным и использует его на обеих сторонах', async () => {
    const ssh = bridgeSsh();
    const { bridge, server } = await setup();
    for (const bad of [42, 'localhost', '127.0.0.1', 'test.example:443', 'https://test.example', 'test.example\nother']) {
      expect(() => BridgeService.setCascade(bridge, server, 8443, bad)).toThrow(/Сайт маскировки/);
    }
    expect(await BridgeService.setCascade(bridge, server, 8443, ' Mask.Example ')).toEqual({ success: true });
    const configs = ssh.calls.filter((call) => call.input?.startsWith('{"log":')).map((call) => JSON.parse(call.input!));
    expect(configs[0].inbounds[0].streamSettings.realitySettings).toMatchObject({ dest: 'mask.example:443', serverNames: ['mask.example'] });
    expect(configs[1].outbounds[0].streamSettings.realitySettings.serverName).toBe('mask.example');
    const stored = db.prepare('SELECT cascade_secret FROM bridge_links WHERE bridge_id = ?').get(bridge) as { cascade_secret: string };
    expect(stored.cascade_secret).toMatch(/^enc:v1:/);
    expect(JSON.parse(decryptSecret(stored.cascade_secret)!).sni).toBe('mask.example');
    expect(JSON.stringify(BridgeService.get(bridge))).not.toContain('mask.example');
    await expect(BridgeService.setCascade(bridge, server, 8443, 'other.example')).rejects.toThrow(/сначала отключите/);
  });

  it('выбирает SNI из списка только для новой привязки и оставляет прежний SNI старой', async () => {
    const ssh = bridgeSsh();
    const { bridge, server, endpoint } = await setup();
    expect((await api(endpoint, 'PUT', { port: 8443 })).status).toBe(200);
    const row = db.prepare('SELECT cascade_secret FROM bridge_links WHERE bridge_id = ?').get(bridge) as { cascade_secret: string };
    const secret = JSON.parse(decryptSecret(row.cascade_secret)!);
    expect(DEFAULT_REALITY_TARGETS).toContain(secret.sni);
    delete secret.sni;
    const legacy = encryptSecret(JSON.stringify(secret));
    db.prepare('UPDATE bridge_links SET cascade_secret = ? WHERE bridge_id = ?').run(legacy, bridge);
    expect((await api(endpoint, 'PUT', { port: 8443 })).status).toBe(200);
    const nodeConfig = ssh.calls.findLast((call) => call.input?.startsWith('{"log":') && call.input.includes('"inbounds"') && call.input.includes('"privateKey"'))?.input;
    expect(JSON.parse(nodeConfig!).inbounds[0].streamSettings.realitySettings.dest).toBe('dl.google.com:443');
    expect(db.prepare('SELECT cascade_secret FROM bridge_links WHERE bridge_id = ? AND server_id = ?').get(bridge, server)).toEqual({ cascade_secret: legacy });
  });
});

describe('API мостов', () => {
  let nodeA: number;
  let nodeB: number;
  let bridgeId: number;

  beforeAll(() => {
    nodeA = insertServer({ name: 'Frankfurt', host: '203.0.113.10' });
    nodeB = insertServer({ name: 'Helsinki', host: '203.0.113.11' });
  });

  it('проверка полей: страна — код из двух букв, нужен SSH-пароль или ключ, адрес — IP или домен', async () => {
    expect((await api('/api/bridges', 'POST', { name: 'M', host: '198.51.100.50', ssh_password: 'x', country: 'russia' })).status).toBe(400);
    expect((await api('/api/bridges', 'POST', { name: 'M', host: '198.51.100.50', country: 'ru' })).status).toBe(400);
    expect((await api('/api/bridges', 'POST', { name: 'M', host: 'bad host; rm', ssh_password: 'x', country: 'ru' })).status).toBe(400);
    expect((await api('/api/bridges', 'POST', { name: '', host: '198.51.100.50', ssh_password: 'x', country: 'ru' })).status).toBe(400);
    expect((await env.request('/api/bridges')).status).toBe(401);
  });

  it('добавление сразу устанавливает мост: скрипт по stdin, статус online, SSH-пароль хранится зашифрованным и не отдаётся', async () => {
    const ssh = bridgeSsh();
    const res = await api('/api/bridges', 'POST', {
      name: 'Москва', host: '198.51.100.50', ssh_password: 'S3cret!', country: 'RU', links: [{ server_id: nodeA }],
    });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.log).toContain('DEMENTIA_BRIDGE_OK');
    bridgeId = res.body.bridge.id;
    expect(res.body.bridge).toMatchObject({ name: 'Москва', country: 'ru', status: 'online', has_ssh_password: true });
    expect(res.body.bridge).not.toHaveProperty('ssh_password');
    expect(res.body.bridge).not.toHaveProperty('ssh_key');
    expect(JSON.stringify((await api('/api/bridges')).body)).not.toContain('S3cret!');

    const row = db.prepare('SELECT ssh_password, rules_hash FROM bridges WHERE id = ?').get(bridgeId) as any;
    expect(row.ssh_password).not.toBe('S3cret!');
    expect(decryptSecret(row.ssh_password)).toBe('S3cret!');
    expect(row.rules_hash).toMatch(/^[0-9a-f]{64}$/);

    // Скрипт передаётся через stdin, правила — в base64 внутри него
    const install = ssh.calls.find((c) => c.command.includes('deploy-bridge'))!;
    const rulesB64 = /RULES_B64='([A-Za-z0-9+/=]+)'/.exec(install.input!)![1];
    const decodedRules = decode(rulesB64);
    expect(decodedRules).toContain("TARGET_IP_0=$(resolve '203.0.113.10')");
    expect(decodedRules).toContain('forward udp 51820 "$TARGET_IP_0" 51820');
    // Режим по умолчанию — «основной» (main): мост первым, прямой адрес запасным
    expect(res.body.bridge.links).toEqual([expect.objectContaining({ server_id: nodeA, listen_port: 51820, mode: 'main', active: false, check_ok: null })]);

    expect((await api('/api/bridges', 'POST', { name: 'Дубль', host: '198.51.100.50', ssh_password: 'x', country: 'ru' })).status).toBe(409);
  });

  it('ошибка установки: статус error с причиной, журнал возвращается', async () => {
    stubSsh((call) => (call.command.includes('deploy-bridge') ? { code: 1, stderr: 'sudo: a password is required' } : {}));
    const res = await api('/api/bridges', 'POST', { name: 'Плохой', host: '198.51.100.60', ssh_user: 'ubuntu', ssh_password: 'x', country: 'ru' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('sudo без пароля');
    expect(res.body.bridge.status).toBe('error');
    await api(`/api/bridges/${res.body.bridge.id}`, 'DELETE');
  });

  it('привязка нод: порт моста — порт AmneziaWG ноды, если свободен, иначе случайный; у привязанных порт не меняется', async () => {
    const ssh = bridgeSsh();
    const res = await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [{ server_id: nodeA }, { server_id: nodeB, mode: 'always' }] });
    expect(res.status).toBe(200);
    const links = res.body.bridge.links;
    expect(links.find((l: any) => l.server_id === nodeA)).toMatchObject({ listen_port: 51820, mode: 'main' });
    const portB = links.find((l: any) => l.server_id === nodeB).listen_port;
    expect(portB).not.toBe(51820);
    expect(portB).toBeGreaterThanOrEqual(20000);
    // правила применены на мосту (stdin команды записи rules.sh)
    const apply = ssh.calls.find((c) => c.command.includes('rules.sh.new'))!;
    const varB = /(TARGET_IP_\d+)=\$\(resolve '203\.0\.113\.11'\)/.exec(apply.input!)?.[1];
    expect(varB).toBeTruthy();
    expect(apply.input).toContain(`forward udp ${portB} "$${varB}" 51820`);

    const again = await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [{ server_id: nodeA, mode: 'off' }, { server_id: nodeB, mode: 'always' }] });
    expect(again.body.bridge.links.find((l: any) => l.server_id === nodeB).listen_port).toBe(portB);
    expect(again.body.bridge.links.find((l: any) => l.server_id === nodeA).mode).toBe('off');

    expect((await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [{ server_id: nodeA, mode: 'sometimes' }] })).status).toBe(400);
    expect((await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [{ server_id: 99999 }] })).status).toBe(404);
  });

  it('мост не принял правила — привязки возвращаются к прежним', async () => {
    const before = (await api('/api/bridges')).body.find((b: any) => b.id === bridgeId).links;
    bridgeSsh(undefined, (call) => call.command.includes('rules.sh.new'));
    const res = await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [] });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('возвращены к прежним');
    expect(res.body.bridge.links).toEqual(before);
  });

  it('пустой список отвязывает все ноды', async () => {
    const id = Number(db.prepare("INSERT INTO bridges (name, host, ssh_password, country) VALUES ('Пустой', '198.51.100.99', 'x', 'ru')").run().lastInsertRowid);
    db.prepare("INSERT INTO bridge_links (bridge_id, server_id, listen_port) VALUES (?, ?, 51820), (?, ?, 40000)").run(id, nodeA, id, nodeB);
    expect((await BridgeService.setLinks(id, [])).success).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS c FROM bridge_links WHERE bridge_id = ?').get(id)).toEqual({ c: 0 });
    db.prepare('DELETE FROM bridges WHERE id = ?').run(id);
  });

  it('нода с IPv6-адресом не привязывается', async () => {
    const v6 = insertServer({ name: 'V6', host: '2001:db8::5' });
    bridgeSsh();
    const res = await api(`/api/bridges/${bridgeId}/links`, 'PUT', { links: [{ server_id: v6 }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('IPv4');
    db.prepare('DELETE FROM servers WHERE id = ?').run(v6);
  });

  it('фоновый опрос: изменился порт ноды — правила применяются заново; правила пропали с моста — тоже', async () => {
    let ssh = bridgeSsh();
    db.prepare('UPDATE vpn_nodes SET awg_port = 51999 WHERE id = ?').run(nodeB);
    await BridgeService.checkAll();
    const apply = ssh.calls.find((c) => c.command.includes('rules.sh.new'))!;
    const varB = /(TARGET_IP_\d+)=\$\(resolve '203\.0\.113\.11'\)/.exec(apply.input!)?.[1];
    expect(varB).toBeTruthy();
    expect(apply.input).toMatch(new RegExp(`forward udp \\d+ "\\$${varB}" 51999`));
    vi.restoreAllMocks();

    // Ничего не изменилось — повторного применения нет
    ssh = bridgeSsh({ rules: 0, first: false });
    await BridgeService.checkAll();
    expect(ssh.calls.some((c) => c.command.includes('rules.sh.new'))).toBe(false);
    vi.restoreAllMocks();

    // Проверка по SSH раз в две минуты: правил нет (перезагрузка без systemd) — пометка needs_apply
    vi.useFakeTimers({ now: Date.now() + 3 * 60 * 1000, toFake: ['Date'] });
    try {
      ssh = bridgeSsh({ rules: 0, first: false });
      await BridgeService.checkAll();
      expect(ssh.calls.some((c) => c.command.includes('RULES $('))).toBe(true);
      expect((db.prepare('SELECT needs_apply FROM bridges WHERE id = ?').get(bridgeId) as any).needs_apply).toBe(1);
      await BridgeService.checkAll();
      expect(ssh.calls.some((c) => c.command.includes('rules.sh.new'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('удаление моста с очисткой сервера убирает цепочки и автозапуск; при ошибке — 502 без force', async () => {
    const temp = (await (async () => {
      bridgeSsh();
      return api('/api/bridges', 'POST', { name: 'Temp', host: '198.51.100.70', ssh_password: 'x', country: 'kz' });
    })()).body.bridge.id;
    vi.restoreAllMocks();

    bridgeSsh(undefined, (call) => call.command.includes('DEMENTIA-BRIDGE-FWD 2>/dev/null; iptables -X'));
    expect((await api(`/api/bridges/${temp}?teardown=1`, 'DELETE')).status).toBe(502);
    vi.restoreAllMocks();

    const ssh = bridgeSsh();
    expect((await api(`/api/bridges/${temp}?teardown=1`, 'DELETE')).status).toBe(200);
    const cleanup = ssh.calls[0].command;
    expect(cleanup).toContain('iptables -t nat -X');
    expect(cleanup).toContain('rm -rf /etc/dementia-bridge');
    expect(db.prepare('SELECT 1 FROM bridges WHERE id = ?').get(temp)).toBeUndefined();
  });

  it('аварийное удаление (?force=1) удаляет мост из панели без SSH даже при активном каскаде XHTTP', async () => {
    const temp = BridgeService.create({ name: 'StuckBridge', host: '198.51.100.77', ssh_password: 'x', country: 'ru' });
    const nodeId = insertServer({ name: 'CascadeNode', host: '203.0.113.77', status: 'online', deployed_port: 51820 });
    db.prepare('INSERT INTO bridge_links (bridge_id, server_id, listen_port, mode, cascade_port) VALUES (?, ?, 52400, ?, 8443)').run(temp, nodeId, 'main');

    // Обычное удаление блокируется активным каскадом
    expect((await api(`/api/bridges/${temp}`, 'DELETE')).status).toBe(409);

    // Аварийное удаление с force=1 не ходит по SSH и удаляет мост и привязки из БД
    const ssh = bridgeSsh();
    expect((await api(`/api/bridges/${temp}?force=1`, 'DELETE')).status).toBe(200);
    expect(ssh.calls).toHaveLength(0);
    expect(db.prepare('SELECT 1 FROM bridges WHERE id = ?').get(temp)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM bridge_links WHERE bridge_id = ?').get(temp)).toBeUndefined();
    db.prepare('DELETE FROM servers WHERE id = ?').run(nodeId);
  });
});

describe('кому нужен мост', () => {
  let node: number;
  let bridge: number;

  const state = () => db.prepare('SELECT * FROM bridge_state WHERE server_id = ? AND country = ?').get(node, 'ru') as any;
  const setProbe = (ok: number, total: number, verified = 1) => {
    db.prepare(`
      INSERT INTO probe_results (server_id, country, method, ok_nodes, total_nodes, verified, checked_at) VALUES (?, 'ru', 'stub', ?, ?, ?, ?)
      ON CONFLICT(server_id, country) DO UPDATE SET ok_nodes = excluded.ok_nodes, total_nodes = excluded.total_nodes, verified = excluded.verified, checked_at = excluded.checked_at
    `).run(node, ok, total, verified, new Date().toISOString());
  };

  beforeAll(() => {
    setSetting('probe_enabled', '1');
    setSetting('probe_countries', '["ru","kz"]');
    node = insertServer({ name: 'Amsterdam', host: '203.0.113.20' });
    bridge = Number(
      db.prepare("INSERT INTO bridges (name, host, ssh_password, country, status) VALUES ('MSK', '198.51.100.80', 'x', 'ru', 'online')").run().lastInsertRowid
    );
    db.prepare("INSERT INTO bridge_links (bridge_id, server_id, listen_port, mode) VALUES (?, ?, 51820, 'auto')").run(bridge, node);
  });

  afterAll(() => {
    setSetting('probe_enabled', null);
    setSetting('probe_countries', null);
    db.prepare('DELETE FROM servers WHERE id = ?').run(node);
    db.prepare('DELETE FROM bridges WHERE id = ?').run(bridge);
  });

  it('проверка из страны: мост включается после двух проблемных проверок подряд, одна — не повод', () => {
    setProbe(0, 2);
    BridgeService.evaluate(true);
    expect(state()).toMatchObject({ active: 0, fail_streak: 1 });
    // Промежуточные пересчёты (без новой проверки) серию не увеличивают
    BridgeService.evaluate(false);
    expect(state()).toMatchObject({ active: 0, fail_streak: 1 });
    BridgeService.evaluate(true);
    expect(state()).toMatchObject({ active: 1, fail_streak: 2, reason: 'probe' });
    expect(BridgeService.routesFor('ru').get(node)).toMatchObject({ host: '198.51.100.80', port: 51820 });
    expect(BridgeService.routesFor('kz').size).toBe(0);
  });

  it('выключение — только после трёх проверок без проблем и не раньше срока удержания', () => {
    setProbe(2, 2);
    for (let i = 0; i < 3; i++) BridgeService.evaluate(true);
    expect(state()).toMatchObject({ active: 1, ok_streak: 3 });
    const later = Date.now() + BRIDGE_HOLD_MS + 60000;
    BridgeService.evaluate(true, later);
    expect(state()).toMatchObject({ active: 0 });
    expect(BridgeService.routesFor('ru').has(node)).toBe(false);
  });

  it('неподтверждённая журналом заглушка не меняет ни fail_streak, ни ok_streak', () => {
    db.prepare('DELETE FROM bridge_state WHERE server_id = ? AND country = ?').run(node, 'ru');
    setProbe(2, 2, 1);
    BridgeService.evaluate(true);
    expect(state()).toMatchObject({ fail_streak: 0, ok_streak: 1 });

    // SSH к ноде мог быть недоступен: такой результат ничего не доказывает и не должен ни гасить, ни восстанавливать мост
    setProbe(0, 2, 0);
    BridgeService.evaluate(true);
    expect(state()).toMatchObject({ active: 0, fail_streak: 0, ok_streak: 1 });

    setProbe(0, 2, 1);
    BridgeService.evaluate(true);
    expect(state()).toMatchObject({ fail_streak: 1, ok_streak: 0 });
    db.prepare('DELETE FROM bridge_state WHERE server_id = ? AND country = ?').run(node, 'ru');
  });

  it('половина узлов страны недоступна — ещё не проблема, большинство — проблема', () => {
    setProbe(1, 2);
    BridgeService.evaluate(true);
    expect(state().fail_streak).toBe(0);
    setProbe(1, 3);
    BridgeService.evaluate(true);
    expect(state().fail_streak).toBe(1);
  });

  it('нода недоступна панели — мост не включается (он не поможет)', () => {
    db.prepare("UPDATE vpn_nodes SET status = 'offline' WHERE id = ?").run(node);
    setProbe(0, 2);
    const before = state();
    BridgeService.evaluate(true);
    BridgeService.evaluate(true);
    expect(state()).toEqual(before);
    db.prepare("UPDATE vpn_nodes SET status = 'online' WHERE id = ?").run(node);
    db.prepare('DELETE FROM bridge_state').run();
    db.prepare('DELETE FROM probe_results WHERE server_id = ?').run(node);
  });

  describe('сигнал от клиентов', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
    let ruSub: number;
    let kzSub: number;
    const clients: number[] = [];

    beforeAll(() => {
      ruSub = insertSubscriber({ name: 'ru-users' });
      kzSub = insertSubscriber({ name: 'kz-users' });
      db.prepare("UPDATE subscribers SET country = 'ru' WHERE id = ?").run(ruSub);
      db.prepare("UPDATE subscribers SET country = 'kz' WHERE id = ?").run(kzSub);
      for (let i = 0; i < 4; i++) clients.push(insertClient(node, { subscriberId: ruSub, ip: `10.8.0.${100 + i}` }).id);
      clients.push(insertClient(node, { subscriberId: kzSub, ip: '10.8.0.120' }).id);
    });

    const handshakes = (ru: number[], kz: number) => {
      ru.forEach((m, i) => db.prepare('UPDATE clients SET last_handshake = ? WHERE id = ?').run(ago(m), clients[i]));
      db.prepare('UPDATE clients SET last_handshake = ? WHERE id = ?').run(ago(kz), clients[4]);
    };

    it('у клиентов страны рукопожатия оборвались одновременно, у других идут — мост включается сразу', () => {
      handshakes([20, 21, 22, 24], 1);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(true);
      BridgeService.evaluate(false);
      expect(state()).toMatchObject({ active: 1, reason: 'clients' });
    });

    it('клиенты выключали VPN по одному (вечером) — не сигнал', () => {
      handshakes([20, 80, 150, 230], 1);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(false);
    });

    it('ещё не прошло 15 минут тишины, клиентов мало или вся нода молчит — не сигнал', () => {
      handshakes([5, 6, 7, 8], 1);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(false);
      handshakes([20, 21, 22, 24], 30);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(false);
      db.prepare('UPDATE clients SET last_handshake = NULL WHERE id IN (?, ?)').run(clients[2], clients[3]);
      db.prepare('UPDATE clients SET last_handshake = ? WHERE id = ?').run(ago(1), clients[4]);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(false);
    });

    it('клиенты без подписчика (импортированные, партнёрские) доказывают живость ноды', () => {
      // Клиент без подписчика (external/партнёр): страны нет — «своим» не считается, но «чужим живым» — да.
      // До LEFT JOIN такие клиенты отбрасывались: на партнёрской ноде сигнал не работал никогда
      const external = insertClient(node, { ip: '10.8.0.130' }).id;
      db.prepare('UPDATE clients SET subscriber_id = NULL, last_handshake = ? WHERE id = ?').run(ago(1), external);
      handshakes([20, 21, 22, 24], 30); // kz-клиент молчит — живость только от «бесхозного» клиента
      db.prepare('UPDATE clients SET last_handshake = NULL WHERE id = ?').run(clients[4]);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(true);
      // А сам по себе (без своих молчащих клиентов) «бесхозный» клиент мост не включает
      db.prepare('UPDATE clients SET last_handshake = NULL WHERE id IN (?, ?)').run(clients[0], clients[1]);
      db.prepare('UPDATE clients SET last_handshake = NULL WHERE id IN (?, ?)').run(clients[2], clients[3]);
      expect(BridgeService.passiveSuspect(node, 'ru')).toBe(false);
      db.prepare('DELETE FROM clients WHERE id = ?').run(external);
    });
  });
});

describe('мост в подписке', () => {
  let node: number;
  let other: number;
  let bridge: number;
  let ruToken: string;
  let kzToken: string;
  let noneToken: string;

  const fetchSub = async (token: string, format = '') => {
    const res = await env.request(`/sub/${token}${format}`);
    return res.text();
  };

  beforeAll(() => {
    db.prepare('DELETE FROM bridges').run();
    db.prepare('DELETE FROM bridge_state').run();
    node = insertServer({ name: 'Paris', host: '203.0.113.30' });
    other = insertServer({ name: 'Riga', host: '203.0.113.31' });
    bridge = Number(
      db.prepare("INSERT INTO bridges (name, host, ssh_password, country, status) VALUES ('SPB', '198.51.100.90', 'x', 'ru', 'online')").run().lastInsertRowid
    );
    db.prepare("INSERT INTO bridge_links (bridge_id, server_id, listen_port, mode) VALUES (?, ?, 40404, 'auto')").run(bridge, node);
    db.prepare("INSERT INTO bridge_state (server_id, country, active, changed_at) VALUES (?, 'ru', 1, ?)").run(node, new Date().toISOString());

    const make = (name: string, country: string | null) => {
      const id = insertSubscriber({ name });
      db.prepare('UPDATE subscribers SET country = ? WHERE id = ?').run(country, id);
      insertClient(node, { subscriberId: id });
      insertClient(other, { subscriberId: id });
      return (db.prepare('SELECT token FROM subscribers WHERE id = ?').get(id) as any).token;
    };
    ruToken = make('ivan', 'ru');
    kzToken = make('aigul', 'kz');
    noneToken = make('nobody', null);
  });

  afterAll(() => {
    db.prepare('DELETE FROM bridges').run();
  });

  it('пользователю из страны моста выдаётся адрес моста — только для ноды, где мост нужен; ключи не меняются', async () => {
    const links = decodeLinks(await fetchSub(ruToken));
    expect(links.map(linkName)).toEqual(['Paris · 🌉 🇷🇺', 'Riga']);
    const viaBridge = linkConf(links[0]);
    expect(viaBridge).toContain('Endpoint = 198.51.100.90:40404');
    expect(viaBridge).toContain(`PublicKey = ${getServer(node).server_public_key}`);
    expect(linkConf(links[1])).toContain('Endpoint = 203.0.113.31:51820');
  });

  it('пользователям другой страны и без страны — прямой адрес', async () => {
    for (const token of [kzToken, noneToken]) {
      const links = decodeLinks(await fetchSub(token));
      expect(links.map(linkName)).toEqual(['Paris', 'Riga']);
      expect(linkConf(links[0])).toContain('Endpoint = 203.0.113.30:51820');
    }
  });

  it('mihomo и JSON получают тот же адрес моста', async () => {
    const clash = JSON.parse(await fetchSub(ruToken, '?format=clash'));
    expect(clash.proxies[0]).toMatchObject({ name: 'Paris · 🌉 🇷🇺', server: '198.51.100.90', port: 40404 });
    const json = JSON.parse(await fetchSub(ruToken, '?format=json'));
    expect(Buffer.from(json.servers[0].config, 'base64url').toString()).toContain('Endpoint = 198.51.100.90:40404');
  });

  it('мост не выдаётся: режим off, пересылка не прошла проверку, мост офлайн, состояние выключено', async () => {
    const direct = async () => linkConf(decodeLinks(await fetchSub(ruToken))[0]).includes('Endpoint = 203.0.113.30:51820');

    db.prepare("UPDATE bridge_links SET mode = 'off' WHERE bridge_id = ?").run(bridge);
    expect(await direct()).toBe(true);
    db.prepare("UPDATE bridge_links SET mode = 'auto', check_ok = 0 WHERE bridge_id = ?").run(bridge);
    expect(await direct()).toBe(true);
    db.prepare('UPDATE bridge_links SET check_ok = 1 WHERE bridge_id = ?').run(bridge);
    db.prepare("UPDATE bridges SET status = 'offline' WHERE id = ?").run(bridge);
    expect(await direct()).toBe(true);
    db.prepare("UPDATE bridges SET status = 'online' WHERE id = ?").run(bridge);
    db.prepare("UPDATE bridge_state SET active = 0 WHERE server_id = ?").run(node);
    expect(await direct()).toBe(true);
  });

  it('режим always — мост всегда, независимо от проверок', async () => {
    db.prepare("UPDATE bridge_links SET mode = 'always' WHERE bridge_id = ?").run(bridge);
    expect(linkConf(decodeLinks(await fetchSub(ruToken))[0])).toContain('Endpoint = 198.51.100.90:40404');
    db.prepare("UPDATE bridge_links SET mode = 'auto' WHERE bridge_id = ?").run(bridge);
  });

  it('сквозная проверка пересылки: ответ заглушки ноды через мост с её меткой — исправен, иначе мост не выдаётся', async () => {
    db.prepare("UPDATE vpn_nodes SET stub_port = 34567, stub_token = 'tok123' WHERE id = ?").run(node);
    const requested: string[] = [];
    let body = '<html><!-- tok123 --></html>';
    vi.stubGlobal('fetch', async (input: any) => {
      requested.push(String(input));
      return new Response(body, { status: 200 });
    });
    await BridgeService.checkLinks();
    expect(requested[0]).toMatch(/^http:\/\/198\.51\.100\.90:40404\/[0-9a-f]{16}$/);
    expect((db.prepare('SELECT check_ok FROM bridge_links WHERE bridge_id = ?').get(bridge) as any).check_ok).toBe(1);

    body = '<html>чужой сайт</html>';
    await BridgeService.checkLinks();
    expect((db.prepare('SELECT check_ok FROM bridge_links WHERE bridge_id = ?').get(bridge) as any).check_ok).toBe(0);
    db.prepare("UPDATE bridge_state SET active = 1 WHERE server_id = ?").run(node);
    expect(BridgeService.routesFor('ru').size).toBe(0);
  });
});

describe('страна пользователя', () => {
  it('задаётся кодом из двух букв, приводится к нижнему регистру, очищается пустым значением', async () => {
    const created = await api('/api/subscribers', 'POST', { name: 'olga', country: 'RU' });
    expect(created.status).toBe(201);
    expect(created.body.country).toBe('ru');
    expect((await api(`/api/subscribers/${created.body.id}`, 'PUT', { country: 'Russia' })).status).toBe(400);
    expect((await api(`/api/subscribers/${created.body.id}`, 'PUT', { country: '' })).body.country).toBeNull();
    expect((await api(`/api/subscribers/${created.body.id}`, 'PUT', { name: 'olga2' })).body.country).toBeNull();
  });
});

describe('имя контейнера каскада в shell-командах', () => {
  afterEach(() => vi.restoreAllMocks());
  const bad = ['x"; rm -rf /; "', 'a b', '$(id)', '', '-rm', 'a/b', 'x'.repeat(200)];

  it('собирается только из безопасных символов', () => {
    const name = cascadeContainer({ bridgeId: 3, serverId: 7, secret: { shortId: '0123456789abcdef' } as never }, 'bridge');
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
    expect(() => cascadeRunning(name)).not.toThrow();
  });

  it('недопустимое имя отклоняется до обращения к ноде', async () => {
    const { calls } = stubSsh();
    for (const name of bad) {
      expect(() => cascadeRunning(name), name).toThrow();
      await expect(applyCascadeContainer({ host: '192.0.2.10' }, name, '{}'), name).rejects.toThrow();
      await expect(removeCascadeContainer({ host: '192.0.2.10' }, name), name).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });

  it('shortId из хранилища другого формата не превращается в имя', () => {
    expect(() => cascadeContainer({ bridgeId: 1, serverId: 2, secret: { shortId: 'ab"; id; "' } as never }, 'node')).toThrow();
  });
});
