import { API_BASE, json, request } from './client';

import { workerProfile } from '#profile/workers';

type RuntimeNode = { id?: number; server_id?: number; installed: boolean; status?: string };
type RuntimeList = { servers?: RuntimeNode[]; nodes?: RuntimeNode[] };
type RuntimeResult = { status?: string; ok?: boolean; node?: RuntimeNode };

// Use the installed runtime's own routes, port checks, defaults and credential store.
// An install POST may recreate containers, so a bound existing instance is never reinstalled.
export async function installRuntime(pluginId: string, serverId: number, values: Record<string, string>): Promise<string> {
  const profile = workerProfile(pluginId);
  if ((profile?.installer !== 'runtime' && profile?.installer !== 'collector') || !Number.isSafeInteger(serverId) || serverId < 1) {
    throw new Error('Проверьте выбранный плагин и сервер');
  }
  const sirena = profile.installer === 'collector';
  const base = API_BASE + '/p/' + pluginId + (sirena ? '/nodes' : '/servers');
  const list = await request<RuntimeList>(base, {}, 'Не удалось проверить состояние плагина');
  const instance = sirena
    ? list.nodes?.find(node => node.server_id === serverId)
    : list.servers?.find(server => server.id === serverId);
  if (typeof instance?.installed !== 'boolean') throw new Error('Плагин не подтвердил состояние сервера');
  if (instance.installed) return 'Уже установлен. Настройки доступны в разделе плагина.';

  const body: Record<string, string> = {};
  if (profile.input === 'domain') {
    const domain = values.mail_domain?.trim();
    if (!domain) throw new Error('Укажите почтовый домен');
    body.mail_domain = domain;
  }
  const result = await request<RuntimeResult>(base + '/' + serverId + (sirena ? '/install' : ''),
    { method: 'POST', ...json(body) }, 'Не удалось установить плагин');
  const running = sirena
    ? result.ok && result.node?.server_id === serverId && result.node.installed && result.node.status === 'running'
    : result.status === 'running';
  if (!running) throw new Error('Запуск службы не подтверждён. Проверьте состояние в разделе плагина.');
  return 'Установка завершена. Настройки доступны в разделе плагина.';
}
