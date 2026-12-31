import { profile as active } from '#profile/index';
import { workerProfile } from '#profile/workers';
import { getToken } from './client';
import { pluginsApi } from './plugins';
import { serversApi } from './servers';

// Same authenticated protocol as InstallLogsModal. Losing this socket does not
// cancel provisioning, so never retry start_install on a new connection.
function installProfile(serverId: number, name: string): Promise<string> {
  const token = getToken();
  if (!token) throw new Error('Войдите в панель заново');
  if (window.location.protocol !== 'https:') throw new Error('Откройте панель по HTTPS');
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://${window.location.host}/ws`);
    let started = false;
    const finish = (error?: string) => {
      clearTimeout(timer);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      if (error) reject(new Error(error));
      else resolve(name + ' установлен');
    };
    const disconnected = () => finish(started
      ? 'Результат установки неизвестен. Проверьте состояние сервера перед повтором.'
      : 'Не удалось подключиться к панели для установки');
    const timer = setTimeout(disconnected, 25 * 60_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token }));
    socket.onerror = socket.onclose = disconnected;
    socket.onmessage = event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message?.type === 'auth_ok' && !started) {
        started = true;
        socket.send(JSON.stringify({ type: 'start_install', serverId }));
      } else if (message?.type === 'error') {
        finish(message.message || 'Ошибка установки');
      } else if (message?.type === 'install_finished' && started) {
        finish(message.result?.success === true ? undefined : message.result?.error || 'Ошибка установки');
      }
    };
  });
}

export async function installStandard(pluginId: string, serverId: number, values: Record<string, string>): Promise<string> {
  const profile = workerProfile(pluginId);
  if (profile?.installer === 'docker') {
    const existing = (await pluginsApi.getServerPlugins(serverId)).find(item => item.plugin_id === pluginId);
    if (!existing) throw new Error('Проверьте доступность плагина в каталоге');
    if (existing.status === 'running' || existing.status === 'stopped') {
      throw new Error('Плагин уже установлен. Откройте его для управления.');
    }
    const port = values.port?.trim();
    const result = await pluginsApi.installServerPlugin(serverId, pluginId, port ? { HOST_PORT: port } : undefined);
    if (result.status !== 'running') throw new Error(result.last_error || 'Запуск контейнера не подтверждён');
    return result.name + ' установлен' + (result.published_port ? ' · порт ' + result.published_port : '');
  }

  if (profile?.installer !== 'protocol') throw new Error('Неизвестный плагин');
  const server = await serversApi.getServer(serverId);
  if (!server.agent_managed || server.protocol !== profile.protocol) {
    throw new Error('Проверьте привязку плагина к агенту');
  }
  if (server.deployed_port || (server.status !== 'uninstalled' && server.status !== 'error')) {
    throw new Error('Установка уже выполняется или завершена. Откройте плагин для управления.');
  }
  return installProfile(serverId, active.extensionFor?.(pluginId)?.name ?? pluginId);
}
