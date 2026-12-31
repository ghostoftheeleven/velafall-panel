import { api } from '../api';

export const resourceLabels = {
  servers: 'серверы', subscribers: 'подписки', bridges: 'мосты', settings: 'настройки',
  migration: 'перенос', panelIp: 'IP панели', plugins: 'плагины',
};

export type PanelDataResource = keyof typeof resourceLabels;
export type PanelDataResourceErrors = Partial<Record<PanelDataResource, string>>;

/** Области сигнала live описывают изменения, а не список запросов один к одному. */
export async function readPanelResources(admin: boolean, scopes?: ReadonlySet<string>, withNetwork = true) {
  const full = !scopes || scopes.has('other');
  const requested: PanelDataResource[] = [];
  const errors: PanelDataResourceErrors = {};

  async function read<T>(key: PanelDataResource, load: () => Promise<T>, ...triggers: string[]) {
    if (!full && !triggers.some(trigger => scopes.has(trigger))) return;
    requested.push(key);
    try {
      return await load();
    } catch (error) {
      errors[key] = error instanceof Error && error.message ? error.message : 'Неизвестная ошибка загрузки';
    }
  }

  // Разделы VPN читают клиентов самостоятельно. Изменение клиента влияет и на общие счётчики.
  const [servers, subscribers, bridges, settings, migration, panelIp, plugins] = await Promise.all([
    read('servers', api.getServers, 'servers', 'clients', 'bridges'),
    withNetwork && api.getSubscribers ? read('subscribers', api.getSubscribers, 'subscribers', 'clients') : undefined,
    withNetwork && api.getBridges ? read('bridges', api.getBridges, 'bridges') : undefined,
    read('settings', api.getSettings, 'settings', 'security'),
    admin ? read('migration', api.getMigrationStatus, 'migration') : undefined,
    admin ? read('panelIp', api.getPanelIp, 'security') : undefined,
    read('plugins', api.getPlugins, 'plugins'),
  ]);
  return { full, requested, errors, servers, subscribers, bridges, settings, migration, panelIp, plugins };
}

/** Чтение одной области не сбрасывает предупреждения остальных. */
export function mergeResourceErrors(
  previous: PanelDataResourceErrors,
  { requested, errors }: { requested: PanelDataResource[]; errors: PanelDataResourceErrors },
): PanelDataResourceErrors {
  if (requested.every(key => previous[key] === errors[key])) return previous;
  const next = { ...previous };
  for (const key of requested) {
    if (errors[key]) next[key] = errors[key];
    else delete next[key];
  }
  return next;
}
