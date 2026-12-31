export interface AgentPoint {
  at: number;
  cpu: number | null;
  ram: number | null;
  disk: number | null;
  swap: number | null;
  rx: number | null;
  tx: number | null;
  uptime: number;
}

export type AgentLimits = Record<'cpu' | 'ram' | 'disk', number>;

import { API_BASE, json, request } from './client';

export type MonitoredHost = ({
  kind: 'local';
} | {
  kind: 'agent';
  connected?: boolean;
  limits?: AgentLimits;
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
    system?: string;
    kernel?: string;
    dockerVersion?: string;
    cpuPercent?: number;
    cpuCores?: number;
    swapTotalBytes?: number;
    swapFreeBytes?: number;
    rxBytesPerSecond?: number;
    txBytesPerSecond?: number;
    volumes?: { id: string; totalBytes: number; freeBytes: number }[];
    diskTotalBytes: number;
    diskFreeBytes: number;
  };
};

export interface AgentOperation {
  id: string;
  source: 'job' | 'control';
  hostId: number;
  host: string;
  pluginId: string | null;
  serverId: number | null;
  action: string;
  state: string;
  createdAt: number;
  finishedAt: number | null;
}

export interface AgentRollout {
  id: string;
  release: string;
  total: number;
  issued: number;
  succeeded: number;
  next: number[];
  state: 'stopped' | 'ready' | 'waiting' | 'done';
}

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
  readiness?: 'offline' | 'not_allowed' | 'unverified' | 'ready' | 'download' | 'outdated' | 'incompatible';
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
  operations: () => request<{ items: AgentOperation[]; rollout: AgentRollout | null }>(hosts + '/operations', {}, 'Не удалось прочитать задания агентов'),
  setGroupInterval: (ids: number[], intervalSeconds: number) => request<{ changed: number }>(hosts + '/interval',
    { method: 'POST', ...json({ ids, intervalSeconds, confirm: true }) }, 'Не удалось изменить интервал группы'),
  beginRollout: (ids: number[]) => request<AgentRollout>(hosts + '/rollout',
    { method: 'POST', ...json({ ids, confirm: true }) }, 'Не удалось запустить обновление группы'),
  changeRollout: (plan: AgentRollout, action: 'next' | 'stop') => request<AgentRollout | null>(hosts + '/rollout/' + plan.id,
    { method: 'POST', ...json({ issued: plan.issued, action, confirm: true }) }, 'Не удалось изменить группу'),
  history: (id: number, range: string) => request<AgentPoint[]>(hosts + '/' + id + '/metrics?range=' + range, {}, 'Не удалось прочитать историю агента'),
  limits: (id: number, limits: AgentLimits) => request<{ success: true }>(hosts + '/' + id + '/limits', { method: 'PUT', ...json(limits) }, 'Не удалось сохранить пороги'),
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
