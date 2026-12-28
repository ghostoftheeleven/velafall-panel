import { API_BASE, json, request } from './client';

export type MonitoredHost = ({
  kind: 'local';
} | {
  kind: 'agent';
  sshUpgrade?: AgentConversion & { serverIds: number[] };
  sirenaAvailable?: boolean;
  sirenaEnabled?: boolean;
  sirenaResponse?: boolean;
  update?: {
    release: string;
    latest: string;
    available: boolean;
    requested?: string;
    state: 'idle' | 'queued' | 'running' | 'succeeded' | 'failed' | 'denied' | 'cancelled' | 'expired' | 'unknown';
  };
  serverIds: number[];
  intervalSeconds: number;
  desiredRevision: number;
  appliedRevision: number;
}) & {
  id: number;
  name: string;
  hostname: string;
  lastSeen: string;
  online: boolean;
  metrics: null | {
    version: string;
    arch: string;
    uptimeSeconds: number;
    memoryTotalBytes: number;
    memoryAvailableBytes: number;
    platform?: 'linux' | 'windows';
    load1: number | null;
    diskTotalBytes: number;
    diskFreeBytes: number;
  };
};

export interface AgentConversion {
  state: 'idle' | 'running' | 'succeeded' | 'failed';
  message: string;
}

export interface AgentInvitation {
  command: string;
  token: string;
  expiresAt: string;
}

export type AgentAction = 'status' | 'start' | 'stop' | 'restart';

export interface AgentService {
  approved?: boolean;
  serverId: number;
  pluginId: string;
  container: string;
  name: string;
}

export interface PluginWorker {
  pluginId: string;
  name: string;
  protocol?: string;
  commit: string;
  sha256: string;
  ready: boolean;
  servers: {id: number; name: string; enabled: boolean; hasSsh?: boolean}[];
}

export interface AgentJob {
  id: string;
  serverId: number;
  pluginId: string;
  target: string;
  action: AgentAction | 'inspect' | 'install' | 'sync' | 'apply' | 'poll' | 'update' | 'remove';
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled' | 'expired';
  result: 'ok' | 'running' | 'stopped' | 'failed' | 'denied' | 'unknown' | null;
  createdAt: number;
  expiresAt: number;
}

export interface AgentManagement {
  connected: boolean;
  helper: boolean;
  autoPlugins?: boolean;
  workers?: PluginWorker[];
  plugins?: Pick<AgentService, 'pluginId' | 'name'>[];
  services: AgentService[];
  jobs: AgentJob[];
}

const hosts = API_BASE + '/hosts';

export const hostsApi = {
  convert: (id: number, panelUrl: string, automatic: boolean) => request<AgentConversion>(hosts + '/convert/' + id,
    { method: 'POST', ...json({ panelUrl, automatic }) }, 'Не удалось перевести сервер на агент'),
  conversion: (id: number) => request<AgentConversion>(hosts + '/convert/' + id,
    { cache: 'no-store' }, 'Не удалось проверить состояние установки агента'),
  list: () => request<MonitoredHost[]>(hosts, {}, 'Не удалось получить данные мониторинга'),
  invite: (name: string, panelUrl: string, platform: 'linux' | 'windows' = 'linux', plugins = true) => request<AgentInvitation>(hosts + '/invitations',
    { method: 'POST', ...json({ name, panelUrl, platform, plugins, updates: true }) }, 'Не удалось создать приглашение'),
  setInterval: (id: number, intervalSeconds: number) => request<{ success: true }>(hosts + '/' + id,
    { method: 'PATCH', ...json({ intervalSeconds }) }, 'Не удалось изменить интервал отправки метрик'),
  link: (id: number, serverId: number, linked: boolean) => request<{ success: true }>(hosts + '/' + id + '/servers/' + serverId,
    { method: linked ? 'PUT' : 'DELETE' }, 'Не удалось изменить привязку сервера'),
  worker: (id: number, serverId: number, pluginId: string, enabled: boolean) =>
    request<{success: true}>(hosts + '/' + id + '/servers/' + serverId + '/worker',
      { method: 'PUT', ...json({ pluginId, enabled }) }, 'Не удалось изменить транспорт'),
  enableWindowsSirena: async (id: number) => {
    const url = API_BASE + '/p/sirena';
    const fleet = await request<{windows?: {id:number; threshold:number; expectedRdp:boolean}[]}>(
      url + '/nodes', {}, 'Не удалось прочитать настройки Сирены');
    const policy = fleet.windows?.find(item => item.id === id);
    if (!policy) throw new Error('Проверьте версию Сирены и доступность Windows-агента');
    return request(url + '/windows/' + id, { method:'PUT', ...json({
      enabled:true, threshold:policy.threshold, expectedRdp:policy.expectedRdp,
    }) }, 'Не удалось включить Сирену');
  },
  pluginNode: (id: number, pluginId: string, address?: string) =>
    request<{serverId: number}>(hosts + '/' + id + '/plugin-node', {
      method: 'POST', ...json({ pluginId, confirm: true, ...(address ? { address } : {}) }),
    }, 'Не удалось подготовить сервер для установки'),
  management: (id: number) => request<AgentManagement>(hosts + '/' + id + '/management', {}, 'Не удалось получить задания агента'),
  update: (id: number) => request<{id:string;state:string}>(hosts + '/' + id + '/update',
    { method: 'POST', ...json({confirm:true}) }, 'Не удалось запланировать обновление'),
  sshUpgrade: (id: number, serverId: number, panelUrl: string) => request<AgentConversion>(hosts + '/' + id + '/ssh-upgrade',
    { method: 'POST', ...json({ confirm: true, serverId, panelUrl }) }, 'Не удалось запустить обновление по SSH'),
  helper: (id: number, panelUrl: string, platform: 'linux' | 'windows' = 'linux', onlyUpdates = false) => request<{ command: string }>(hosts + '/' + id + '/helper',
    { method: 'POST', ...json({ panelUrl, platform, onlyUpdates }) }, 'Не удалось получить команду установки'),
  enqueue: (id: number, { serverId, pluginId, container }: AgentService, action: AgentAction) =>
    request<unknown>(hosts + '/' + id + '/jobs', { method: 'POST', ...json({ serverId, pluginId, container, action }) },
      'Не удалось отправить задание'),
  revoke: (id: number) => request<{ success: true }>(hosts + '/' + id, { method: 'DELETE' }, 'Не удалось отозвать доступ агента'),
};
