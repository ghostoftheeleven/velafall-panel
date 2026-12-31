import { OFFICIAL_CATALOG_URL, type PluginCatalogDocument } from '../../src/plugins/official-catalog.js';
import { PluginRuntime, type ProtocolProvider } from '../../src/services/plugin-runtime.service.js';

/**
 * Минимальный синтаксически корректный bash-скрипт для unit/integration-тестов ядра.
 * Он нарочно не разворачивает ноду: реальные Docker-e2e используют официальный runtime-плагин,
 * а здесь проверяется только, что ядро берёт скрипт у Protocol Provider и передаёт его по SSH stdin.
 */
export const TEST_AWG_DEPLOY_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
: "\${AWG_PORT:?AWG_PORT не задан}"
: "\${AWG_NETWORK:?AWG_NETWORK не задан}"
: "\${AWG_CONF_B64:?AWG_CONF_B64 не задан}"
: "\${AWG_IMAGE:?AWG_IMAGE не задан}"
echo 'Тестовый awg protocol provider не выполняет установку' >&2
exit 42
`;

export function testAwgProvider(): ProtocolProvider {
  return { getDeployScript: () => TEST_AWG_DEPLOY_SCRIPT };
}

export function registerTestAwgRuntime(): void {
  PluginRuntime.registerTestProtocolProvider('awg', testAwgProvider());
}

export function unregisterTestAwgRuntime(): void {
  PluginRuntime.registerTestProtocolProvider('awg', null);
}

/**
 * Загружает настоящий серверный бандл amneziawg из официального репозитория для Docker-e2e.
 * Как и у VLESS, здесь намеренно проверяется production-путь: внешний проверенный плагин
 * регистрирует protocol provider, которым пользуется ядро.
 */
export async function installOfficialAwgRuntime(): Promise<void> {
  // These suites start without createTestApp. Activate the actual distribution
  // only here, after the suite selected its isolated data directory.
  await import('../../src/features/network.js');
  unregisterTestAwgRuntime();
  const url = process.env.VELAFALL_OFFICIAL_PLUGINS_URL?.trim() || OFFICIAL_CATALOG_URL;
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Не удалось загрузить официальный каталог плагинов: HTTP ${response.status}`);
  const catalog = await response.json() as PluginCatalogDocument;
  const plugin = catalog.plugins.find((item) => item.id === 'amneziawg');
  if (!plugin?.runtime?.server_url || !plugin.runtime.server_sha256) {
    throw new Error('В официальном каталоге нет runtime-бандла amneziawg');
  }
  await PluginRuntime.installBundles(plugin.id, plugin.version, plugin.runtime, undefined, {
    sdk_version: plugin.sdk_version, permissions: plugin.permissions,
  });
  if (!PluginRuntime.hasProtocolProvider('awg')) {
    throw new Error('Плагин amneziawg не зарегистрировал protocol provider awg');
  }
}

export async function removeOfficialAwgRuntime(): Promise<void> {
  await PluginRuntime.removeBundles('amneziawg').catch(() => {});
}
