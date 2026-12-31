import type {
  MetricsRange,
  Server,
  ServerMetricsComparison,
  ServerMetricsHistory,
  ServerUpdate,
} from '../types';
import { API_BASE, json, request } from './client';

export interface PanelOperation {
  kind: 'backup' | 'verify' | 'mirror' | 'update';
  started_at: string | null;
  finished_at: string | null;
  state: 'running' | 'review' | 'failed' | 'warning' | 'success' | 'rolled_back';
  phase?: 'preparing' | 'upload' | 'rotation' | 'download' | 'restore' | null;
  to?: string | null;
}

export type { SyncJob } from '#profile/index';

export const serversApi = {
  getPanelOperations(): Promise<PanelOperation[]> {
    return request(`${API_BASE}/overview/operations`, {}, 'Ошибка загрузки операций панели');
  },
  // Servers
  getServers(): Promise<Server[]> {
    return request(`${API_BASE}/servers`, {}, 'Ошибка загрузки серверов');
  },

  getServer(id: number): Promise<Server> {
    return request(`${API_BASE}/servers/${id}`, {}, 'Ошибка загрузки сервера');
  },

  getServerMetrics(id: number, range: MetricsRange = '24h'): Promise<ServerMetricsHistory> {
    return request(`${API_BASE}/servers/${id}/metrics?range=${encodeURIComponent(range)}`, {}, 'Ошибка загрузки статистики сервера');
  },

  compareServerMetrics(ids: number[], range: MetricsRange = '24h'): Promise<ServerMetricsComparison> {
    const params = new URLSearchParams({ range });
    if (ids.length > 0) params.set('ids', ids.join(','));
    return request(`${API_BASE}/servers/metrics/compare?${params.toString()}`, {}, 'Ошибка сравнения ресурсов серверов');
  },

  createServer(data: Partial<Server> & { ssh_password?: string; ssh_key?: string }): Promise<Server> {
    return request(`${API_BASE}/servers`, { method: 'POST', ...json(data) }, 'Ошибка добавления сервера');
  },

  updateServer(id: number, data: ServerUpdate): Promise<Server> {
    return request(`${API_BASE}/servers/${id}`, { method: 'PUT', ...json(data) }, 'Ошибка обновления сервера');
  },

  updateServerCountry(id: number, country: string | null): Promise<Server> {
    return request(`${API_BASE}/servers/${id}/country`, { method: 'PUT', ...json({ country }) }, 'Ошибка сохранения страны');
  },

  updateServerTags(id: number, tags: string[]): Promise<Server> {
    return request(`${API_BASE}/servers/${id}/tags`, { method: 'PUT', ...json({ tags }) }, 'Ошибка сохранения тегов');
  },

  bulkServersAction(input: {
    action: 'sync' | 'add_tag' | 'remove_tag' | 'probe';
    server_ids?: number[];
    tag?: string;
  }): Promise<{ success: boolean; action: string; updated_ids?: number[]; results?: { server_id: number; ok: boolean; error?: string }[] }> {
    return request(`${API_BASE}/servers/bulk`, { method: 'POST', ...json(input) }, 'Ошибка групповой операции');
  },

  async deleteServer(id: number, options: { teardown?: boolean; force?: boolean } = {}): Promise<void> {
    const params = new URLSearchParams();
    if (options.teardown) params.set('teardown', '1');
    if (options.force) params.set('force', '1');
    const query = params.toString() ? `?${params}` : '';
    await request(`${API_BASE}/servers/${id}${query}`, { method: 'DELETE' }, 'Ошибка удаления сервера');
  },

  testSsh(id: number): Promise<{ success: boolean; message?: string }> {
    return request(`${API_BASE}/servers/${id}/test-ssh`, { method: 'POST' }, 'Ошибка проверки SSH');
  },

  rebootServer(id: number): Promise<{ success: boolean; message?: string }> {
    return request(`${API_BASE}/servers/${id}/reboot`, { method: 'POST' }, 'Ошибка перезагрузки ноды');
  },
};
