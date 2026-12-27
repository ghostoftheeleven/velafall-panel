import { extensionFor, providerMenu, sectionCount } from '../extensions/vpn/providers';
import {
  Activity,
  Clipboard,
  MonitorCog,
  Gauge,
  Mail,
  ShieldCheck,
  Siren,
  Box,
  Database,
  Globe,
  Handshake,
  Monitor,
  Palette,
  Puzzle,
  RefreshCw,
  ScanSearch,
  Server as ServerIcon,
  Settings,
  Shield,
  Terminal,
  Users,
  Waypoints,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { CatalogPluginItem, Server } from '../types';

/** Встроенные разделы известны ядру; runtime-плагины могут объявлять собственные строковые id через registerMenu */
export type PluginSectionId = string;

export interface PluginMenuItem {
  id: PluginSectionId;
  label: string;
  icon: LucideIcon;
  guestAllowed: boolean;
  parent?: PluginSectionId;
}

const DOCKER_DEFAULT_MENU: PluginMenuItem[] = [
  { id: 'instances', label: 'Серверы', icon: Box, guestAllowed: true },
];

const STRING_ICONS: Record<string, LucideIcon> = {
  activity: Activity,
  box: Box,
  database: Database,
  globe: Globe,
  handshake: Handshake,
  monitor: Monitor,
  palette: Palette,
  puzzle: Puzzle,
  'refresh-cw': RefreshCw,
  refreshcw: RefreshCw,
  'scan-search': ScanSearch,
  scansearch: ScanSearch,
  server: ServerIcon,
  settings: Settings,
  shield: Shield,
  terminal: Terminal,
  users: Users,
  waypoints: Waypoints,
  zap: Zap,
};

function iconFromString(name: string | undefined): LucideIcon {
  if (!name) return Puzzle;
  const key = name.trim().toLowerCase().replaceAll('_', '-');
  return STRING_ICONS[key] ?? STRING_ICONS[key.replaceAll('-', '')] ?? Puzzle;
}

function runtimeMenu(plugin: Pick<CatalogPluginItem, 'menu'>): PluginMenuItem[] {
  if (!Array.isArray(plugin.menu)) return [];
  return plugin.menu.slice(0, 16).flatMap((item) => {
    if (!item || typeof item.id !== 'string' || typeof item.label !== 'string' || !item.label.trim()) return [];
    return [{
      id: item.id,
      label: item.label.trim(),
      icon: iconFromString(item.icon),
      guestAllowed: item.guestAllowed === true,
      ...(item.parent ? { parent: item.parent } : {}),
    }];
  });
}

type PluginMenuSource = Pick<CatalogPluginItem, 'id' | 'kind' | 'category' | 'menu'>;

// До поддержки parent Сирена 2 уже показывала эти страницы внутри других разделов.
const legacySirenaParents = new Map([
  ['analytics', 'overview'], ['nodes', 'sources'], ['ports', 'sources'], ['fail2ban', 'sources'],
]);

export function pluginRoutes(plugin: PluginMenuSource, readOnly: boolean, operator: boolean): PluginMenuItem[] {
  const declaredRuntimeMenu = plugin.kind === 'runtime' ? runtimeMenu(plugin) : [];
  let items: PluginMenuItem[] = providerMenu(plugin.id)
    ?? (declaredRuntimeMenu.length > 0
      ? declaredRuntimeMenu
      : plugin.kind === 'docker-service'
        ? DOCKER_DEFAULT_MENU
        : plugin.kind === 'runtime'
          ? [{ id: 'main' as const, label: 'Управление', icon: getPluginIcon(plugin), guestAllowed: true }]
          : []);
  const sirenaV2 = plugin.id === 'sirena' && declaredRuntimeMenu.some(({id}) => id === 'entities');
  const legacy = sirenaV2 && !declaredRuntimeMenu.some(item => item.parent);
  // Доступ проверяется для самого маршрута. Родитель не даёт прав на дочерние страницы.
  if (readOnly) items = items.filter(item => item.guestAllowed);
  if (operator && plugin.id === 'sirena' && declaredRuntimeMenu.length) {
    // Sirena v1 grants case access only. The v2 menu also contains the entity browser.
    const allowed = sirenaV2
      ? ['overview', 'alerts', 'events', 'entities'] : ['alerts', 'incidents'];
    items = items.filter(({id}) => allowed.includes(id));
  }
  const roots = new Set(items.filter(item => !item.parent).map(item => item.id));
  return items.map(({ parent, ...item }) => {
    const root = legacy ? legacySirenaParents.get(item.id) : parent;
    return root && roots.has(root) ? { ...item, parent: root } : item;
  });
}

/** Меню и бандл получают один и тот же доступный маршрут, в том числе при открытии ссылки напрямую. */
export function resolvePluginSection(plugin: PluginMenuSource, requested: string, readOnly = false, operator = false) {
  const routes = pluginRoutes(plugin, readOnly, operator);
  const menu = routes.filter(item => !item.parent);
  const parent = routes.find(item => item.id === requested)?.parent ?? requested;
  const current = menu.find(item => item.id === parent) ?? menu[0] ?? null;
  const section = current?.id === parent ? requested : current?.id;
  return { menu, current, section, parent };
}

export function pluginSectionParent(plugin: PluginMenuSource, section: string, readOnly = false, operator = false): string {
  return resolvePluginSection(plugin, section, readOnly, operator).parent;
}

export function getPluginMenu(plugin: PluginMenuSource, readOnly = false, operator = false): PluginMenuItem[] {
  return pluginRoutes(plugin, readOnly, operator).filter(item => !item.parent);
}

export function defaultPluginSection(
  plugin: PluginMenuSource,
  readOnly = false,
  operator = false,
): PluginSectionId | null {
  return getPluginMenu(plugin, readOnly, operator)[0]?.id ?? null;
}

export function getPluginIcon(plugin: Pick<CatalogPluginItem, 'id' | 'kind' | 'category'>): LucideIcon {
  const extension = extensionFor(plugin.id);
  if (extension) return extension.icon;
  if (plugin.id === 'midnight-protocol') return ScanSearch;
  if (plugin.id === 'sirena') return Siren;
  if (plugin.id === 'stalwart-mail') return Mail;
  if (plugin.id === 'adguard-home') return ShieldCheck;
  if (plugin.id === 'rustdesk') return MonitorCog;
  if (plugin.id === 'librespeed') return Gauge;
  if (plugin.id === 'privatebin') return Clipboard;
  if (plugin.id === 'caddy-manager') return Globe;
  if (plugin.kind === 'docker-service') return Box;
  if (plugin.category === 'vpn') return Shield;
  if (plugin.category === 'service') return Monitor;
  if (plugin.category === 'network') return Waypoints;
  return Puzzle;
}

export function pluginSectionCount(id: PluginSectionId, pluginId: string, servers: Server[], subscribers: number, bridges: number) {
  return sectionCount(id, pluginId, servers, subscribers, bridges);
}
