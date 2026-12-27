import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db/index.js';
import { OFFICIAL_REPO_ID, type DockerServiceSpec } from './official-catalog.js';
import { isLoopbackHost } from '../services/plugin-manifest.js';
import { HttpError, readBodyLimited } from '../utils/http.js';
import { outboundFetch } from '../utils/outbound-fetch.js';
import { shellQuote } from '../utils/net.js';
import type { CatalogPluginItem } from './catalog.js';

const FETCH_TIMEOUT_MS = 10_000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Встроенные скрипты официальных docker-service плагинов, разворачиваемые на ноду по SSH через stdin */
export const BUNDLED_PLUGIN_SCRIPTS: Record<string, { scriptFile: string; hostDir: string; containerPath: string; readOnly?: boolean }> = {
  'midnight-protocol': {
    scriptFile: 'midnight-protocol.py',
    hostDir: '/opt/dementia-plugins/midnight-protocol',
    containerPath: '/app/app.py',
    readOnly: true,
  },
};

export function containerNameFor(pluginId: string): string {
  if (/^[a-z0-9-]+$/.test(pluginId)) return `dementia-plg-${pluginId}`;
  const sanitized = pluginId.replace(/[^a-z0-9-]/g, '-');
  const hash8 = crypto.createHash('sha256').update(pluginId).digest('hex').slice(0, 8);
  return `dementia-plg-${sanitized}-${hash8}`;
}

function resolveDockerVolumeArg(vol: string, pluginId: string, isOfficial: boolean): string {
  if (isOfficial) return vol;
  const idx = vol.indexOf(':');
  if (idx <= 0) return vol;
  const name = vol.slice(0, idx);
  const rest = vol.slice(idx);
  const prefix = `${containerNameFor(pluginId)}-`;
  if (name.startsWith(prefix)) return vol;
  return `${prefix}${name}${rest}`;
}

const MAX_SCRIPT_BYTES = 512 * 1024;

export function pluginHostDir(pluginId: string): string {
  return `/opt/dementia-plugins/${pluginId.replace(/[^a-z0-9._-]/g, '-')}`;
}


export function dockerCommand(plugin: CatalogPluginItem, spec: DockerServiceSpec, env: Record<string, string>) {
  const container = containerNameFor(plugin.id);
  const isOfficialPlugin = plugin.repo_id === OFFICIAL_REPO_ID;
  const bundled = BUNDLED_PLUGIN_SCRIPTS[plugin.id];
  const hasScript = Boolean(spec.script_url || bundled);
  const hostDir = bundled?.hostDir ?? pluginHostDir(plugin.id);
  const containerPath = bundled?.containerPath ?? '/app/app.py';
  const useReadOnly = Boolean(spec.read_only || bundled?.readOnly);

  const runArgs: string[] = [
    'docker run -d --restart unless-stopped',
    `--name ${shellQuote(container)}`,
    `--label ${shellQuote('dementia.managed=1')}`,
    `--label ${shellQuote(`dementia.plugin=${plugin.id}`)}`,
  ];
  if (useReadOnly) {
    runArgs.push('--read-only', '--tmpfs /tmp:rw,noexec,nosuid,size=128m');
  }
  if (spec.memory_limit) runArgs.push(`--memory ${shellQuote(spec.memory_limit)}`);
  if (spec.cpus) runArgs.push(`--cpus ${shellQuote(spec.cpus)}`);
  for (const cap of spec.cap_drop ?? []) runArgs.push(`--cap-drop ${shellQuote(cap)}`);
  if (spec.network_mode === 'host') {
    runArgs.push('--network host');
  } else {
    for (const p of spec.ports ?? []) {
      const proto = p.protocol ?? 'tcp';
      runArgs.push(`-p ${shellQuote(`${p.host}:${p.container}/${proto}`)}`);
    }
  }
  for (const [k, v] of Object.entries(env)) {
    runArgs.push(`-e ${shellQuote(`${k}=${v}`)}`);
  }
  if (hasScript) {
    runArgs.push(`-v ${shellQuote(`${hostDir}/app.py:${containerPath}:ro`)}`);
  }
  for (const vol of spec.volumes ?? []) {
    runArgs.push(`-v ${shellQuote(resolveDockerVolumeArg(vol, plugin.id, isOfficialPlugin))}`);
  }
  runArgs.push(shellQuote(spec.image));
  for (const arg of spec.command ?? []) {
    runArgs.push(shellQuote(arg));
  }

  return { runArgs, hostDir };
}

export async function dockerScript(plugin: CatalogPluginItem, spec: DockerServiceSpec): Promise<string | null> {
  const bundled = BUNDLED_PLUGIN_SCRIPTS[plugin.id];
  const isOfficialPlugin = plugin.repo_id === OFFICIAL_REPO_ID;
  // Источник скрипта: скачанный по script_url допускается только с закреплённым SHA-256;
  // подмена содержимого — жёсткая ошибка без отката на встроенную копию, сбой сети — откат, если копия есть
  const readBundledScript = () => {
    const content = fs.readFileSync(path.resolve(__dirname, '../scripts', bundled!.scriptFile));
    if (spec.script_sha256) {
      const actualSha = crypto.createHash('sha256').update(content).digest('hex');
      if (actualSha !== spec.script_sha256.toLowerCase()) {
        throw new HttpError(502, `Контрольная сумма SHA-256 встроенного скрипта «${plugin.name}» не совпала — установка запрещена`);
      }
    }
    return content.toString('utf8');
  };
  let scriptContent: string | null = null;
  if (spec.script_url && spec.script_sha256) {
    const repoRow = db.prepare('SELECT url FROM plugin_repos WHERE id = ?').get(plugin.repo_id) as { url: string | null } | undefined;
    let repoIsLoopback = false;
    if (repoRow?.url) {
      try {
        repoIsLoopback = isLoopbackHost(new URL(repoRow.url).hostname);
      } catch {
        repoIsLoopback = false;
      }
    }
    const allowScriptLoopback = repoIsLoopback || (process.env.VITEST === 'true' && isOfficialPlugin);
    let buf: Buffer | null = null;
    let networkError: string | null = null;
    try {
      const resp = await outboundFetch(spec.script_url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, {
        allowHttp: allowScriptLoopback,
        allowLoopback: allowScriptLoopback,
        allowPrivate: false,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      buf = await readBodyLimited(resp, MAX_SCRIPT_BYTES, 'Скрипт плагина');
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) throw err;
      networkError = err instanceof Error ? err.message : 'ошибка сети';
    }
    if (buf) {
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (actualSha !== spec.script_sha256.toLowerCase()) {
        throw new HttpError(502, `Контрольная сумма SHA-256 скрипта «${plugin.name}» не совпала — установка запрещена`);
      }
      scriptContent = buf.toString('utf8');
    } else if (bundled) {
      scriptContent = readBundledScript();
    } else {
      throw new HttpError(502, `Не удалось загрузить скрипт плагина: ${networkError ?? 'ошибка сети'}`);
    }
  } else if (spec.script_url) {
    if (!bundled) {
      throw new HttpError(400, 'Скрипт плагина не закреплён SHA-256 (script_sha256) — установка запрещена');
    }
    scriptContent = readBundledScript();
  } else if (bundled) {
    scriptContent = readBundledScript();
  }

  return scriptContent;
}
