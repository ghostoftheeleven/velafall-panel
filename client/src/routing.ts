import { CORE_TABS, settingsGroups, type AppTab, type SecurityGroup } from './navigation';
import type { PluginSectionId } from './plugins/menu';

export interface AppRouteState {
  activeTab: AppTab;
  pluginServerId?: number;
  securityGroup?: SecurityGroup;
  selectedServerId: number | null;
  activePluginId: string | null;
  activePluginSection: PluginSectionId | null;
  catalogFocusPluginId: string | null;
}

const CORE_ROUTE_TABS = new Set<AppTab>(CORE_TABS.map(({ id }) => id));
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const PLUGIN_SECTION_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const DEFAULT_ROUTE: AppRouteState = {
  activeTab: 'servers',
  selectedServerId: null,
  activePluginId: null,
  activePluginSection: null,
  catalogFocusPluginId: null,
};

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function validPluginId(value: string | null | undefined): value is string {
  return typeof value === 'string' && PLUGIN_ID_RE.test(value);
}

function validPluginSection(value: string | null | undefined): value is PluginSectionId {
  return typeof value === 'string' && PLUGIN_SECTION_RE.test(value);
}

function parseServerId(value: string | undefined): number | null {
  if (!value || !/^\d{1,10}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function splitHash(hash: string): { segments: string[]; search: URLSearchParams; valid: boolean } {
  let value = hash.startsWith('#') ? hash.slice(1) : hash;
  if (value.startsWith('/')) value = value.slice(1);
  const [pathPart, queryPart = ''] = value.split('?', 2);
  const rawSegments = pathPart.split('/').filter(Boolean);
  const segments: string[] = [];
  let valid = true;
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw);
    if (decoded === null) {
      valid = false;
      break;
    }
    segments.push(decoded);
  }
  return { segments, search: new URLSearchParams(queryPart), valid };
}

/** Разбирает hash-адрес интерфейса. Неизвестный или повреждённый адрес безопасно сводится к разделу серверов. */
export function parseHashRoute(hash: string): AppRouteState {
  const { segments, search, valid } = splitHash(hash);
  if (!valid || segments.length === 0) return { ...DEFAULT_ROUTE };

  const [first, second, third] = segments;
  if (first === 'servers') {
    return {
      ...DEFAULT_ROUTE,
      activeTab: 'servers',
      selectedServerId: parseServerId(second),
    };
  }

  if (first === 'plugins') {
    if (second === undefined) {
      const focus = search.get('focus');
      return {
        ...DEFAULT_ROUTE,
        activeTab: 'plugins',
        catalogFocusPluginId: validPluginId(focus) ? focus : null,
      };
    }
    if (validPluginId(second)) {
      const pluginServerId = parseServerId(search.get('server') ?? undefined);
      return {
        ...DEFAULT_ROUTE,
        ...(pluginServerId ? { pluginServerId } : {}),
        activeTab: 'plugin',
        activePluginId: second,
        activePluginSection: validPluginSection(third) ? third : null,
      };
    }
    return { ...DEFAULT_ROUTE };
  }

  if (first === 'security') {
    const group = settingsGroups.find(([key]) => key === second)?.[0];
    return { ...DEFAULT_ROUTE, activeTab: 'security', ...(group ? { securityGroup: group } : {}) };
  }
  if (CORE_ROUTE_TABS.has(first as AppTab)) {
    return { ...DEFAULT_ROUTE, activeTab: first as AppTab };
  }
  return { ...DEFAULT_ROUTE };
}

/** Собирает канонический hash-адрес текущего состояния интерфейса. Hash не отправляется на сервер и не попадает в журналы прокси. */
export function hashForRoute(state: AppRouteState): string {
  if (state.activeTab === 'servers') {
    return state.selectedServerId ? `#/servers/${state.selectedServerId}` : '#/servers';
  }
  if (state.activeTab === 'plugin' && validPluginId(state.activePluginId)) {
    const section = validPluginSection(state.activePluginSection) ? `/${encodeURIComponent(state.activePluginSection)}` : '';
    const machine = parseServerId(String(state.pluginServerId));
    return '#/plugins/' + encodeURIComponent(state.activePluginId) + section + (machine ? '?server=' + machine : '');
  }
  if (state.activeTab === 'security' && state.securityGroup && state.securityGroup !== 'protection' &&
      settingsGroups.some(([id]) => id === state.securityGroup)) return '#/security/' + state.securityGroup;
  if (state.activeTab === 'plugins') {
    const focus = validPluginId(state.catalogFocusPluginId) ? `?focus=${encodeURIComponent(state.catalogFocusPluginId)}` : '';
    return `#/plugins${focus}`;
  }
  if (CORE_ROUTE_TABS.has(state.activeTab) && state.activeTab !== 'plugin') {
    return `#/${state.activeTab}`;
  }
  return '#/servers';
}
