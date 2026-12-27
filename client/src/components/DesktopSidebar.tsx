import { Fragment } from 'react';
import { Command, KeyRound, LogOut, PanelLeftClose, PanelLeftOpen, type LucideIcon } from 'lucide-react';
import { useMetricTime } from '../hooks/useMetricTime';
import { usePreference } from '../hooks/usePreference';
import type { AppTab, CORE_TABS, CoreNavGroup, CoreTabId } from '../navigation';
import { defaultPluginSection, getPluginIcon, getPluginMenu, pluginSectionCount } from '../plugins/menu';
import { freshMetrics, serverIndicator, SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL } from '../serverHealth';
import type { AdminUser, CatalogPluginItem, Server } from '../types';
import { BrandMark } from './BrandMark';
import { InstallAppButton } from './InstallAppButton';
import { PanelVersion } from './PanelVersion';

interface SidebarProps {
  user: AdminUser;
  readOnly: boolean;
  tabs: typeof CORE_TABS;
  activeTab: AppTab;
  servers: Server[];
  onlineCount: number;
  selectedServerId: number | null;
  plugins: CatalogPluginItem[];
  updates: number;
  activePluginId: string | null;
  activeSection?: string;
  bridgeCount: number;
  subscriberCount: number;
  selectCore: (id: CoreTabId) => void;
  selectServer: (id: number) => void;
  selectPlugin?: (id: string, section: string | null) => void;
  onSearch?: () => void;
  onAccount: () => void;
  onLogout: () => void;
}

const itemStyle = 'relative flex w-full items-center gap-2.5 rounded-lg text-left text-sm text-muted hover:bg-soft hover:text-ink';
const iconStyle = 'grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-soft hover:text-ink';
const nested = 'ml-3.5 pl-2.5 my-1 border-l border-line space-y-0.5';

function ServerLinks({ servers, selectedServerId, selectServer }: Pick<SidebarProps, 'servers' | 'selectedServerId' | 'selectServer'>) {
  const now = useMetricTime();
  return <div className={nested} aria-label="Серверы в боковом меню">
    {servers.map(server => {
      const status = serverIndicator(server);
      const metrics = freshMetrics(server, now);
      const load = Math.max(metrics?.disk_percent ?? 0, metrics?.ram_percent ?? 0);
      return <button key={server.id} onClick={() => selectServer(server.id)}
        aria-current={selectedServerId === server.id ? 'page' : undefined}
        aria-label={`${server.name}: ${SERVER_INDICATOR_LABEL[status]}`}
        title={server.name} className={`${itemStyle} px-2 py-1`}>
        <span aria-hidden title={SERVER_INDICATOR_LABEL[status]} className={`size-1.5 shrink-0 rounded-full ${SERVER_INDICATOR_DOT[status]}`} />
        <span className="truncate text-xs">{server.name}</span>
        {load >= 90 && <span className="ml-auto font-mono text-xs text-warn">{Math.round(load)}%</span>}
      </button>;
    })}
  </div>;
}

export function DesktopSidebar({
  user, readOnly, tabs, activeTab, servers, onlineCount, selectedServerId, plugins, updates,
  activePluginId, activeSection, bridgeCount, subscriberCount, selectCore, selectServer,
  selectPlugin, onSearch, onAccount, onLogout,
}: SidebarProps) {
  const [compact, setCompact] = usePreference(
    `dementia.sidebar.${user.id}:${user.role}`, user.role !== 'admin', value => typeof value === 'boolean',
  );
  const admin = user.role === 'admin' && !readOnly;
  const operator = user.role === 'operator';
  const toggleLabel = compact ? 'Развернуть боковое меню' : 'Свернуть боковое меню';
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;

  function link(Icon: LucideIcon, label: string, active: boolean, action: () => void,
    { badge, update, parent, plugin }: { badge?: number; update?: boolean; parent?: boolean; plugin?: string } = {}) {
    const title = update && badge ? `${label} — доступно обновлений: ${badge}` : label;
    return <button onClick={action} aria-label={label} title={title} aria-current={active ? (parent ? 'true' : 'page') : undefined}
      className={`${itemStyle} ${compact ? 'h-11 justify-center' : 'px-2.5 py-2'}`}>
      <Icon data-plugin={plugin} className={`${compact ? 'size-5' : 'size-4.5 shrink-0'} ${plugin && !(compact && active) ? 'plugin-glyph' : ''}`} />
      {!compact && <span className="truncate">{label}</span>}
      {!!badge && (!compact || update) && <span className={`text-xs font-mono tabular-nums ${compact ? 'absolute -right-1 top-0' : 'ml-auto'} ${update ? 'rounded-md px-1.5 bg-info-soft text-info' : 'text-faint'}`}>{badge}</span>}
    </button>;
  }

  function group(name: CoreNavGroup) {
    const items = tabs.filter(t => t.group === name && !(admin && (t.id === 'servers' || t.id === 'services')));
    if (!items.length) return null;
    return <div className="space-y-0.5">
      {!compact && <div className="mb-1.5 px-2.5 text-xs font-medium text-faint">{name}</div>}
      {items.map(({ id, label, icon }) => {
        const isServers = id === 'servers';
        return <Fragment key={id}>
          {link(icon, label, activeTab === id && (compact || !isServers || selectedServerId === null),
            () => selectCore(id), { badge: isServers ? servers.length : id === 'plugins' ? updates : undefined, update: id === 'plugins' })}
          {isServers && activeTab === 'servers' && !compact && servers.length > 0 &&
            <ServerLinks servers={servers} selectedServerId={selectedServerId} selectServer={selectServer} />}
        </Fragment>;
      })}
    </div>;
  }

  return <aside aria-label="Боковое меню" data-expanded={!compact}
    className={`panel-sidebar hidden lg:flex shrink-0 flex-col bg-paper border-r border-line h-dvh sticky top-0 select-none ${compact ? 'w-[4.75rem]' : 'w-60'}`}>
    <div className={compact ? 'px-3 pt-3 pb-1 flex flex-col items-center' : 'px-3 pt-2 pb-1'}>
      <div className={compact ? 'flex flex-col items-center gap-1' : 'flex items-center justify-between'}>
        <button aria-label="Velafall" title="Velafall" className="flex min-h-10 items-center justify-center gap-2 text-lg font-semibold"
          onClick={() => selectCore(admin ? 'overview' : 'servers')}><BrandMark />{!compact && 'Velafall'}</button>
        <button aria-label={toggleLabel} title={toggleLabel} aria-expanded={!compact} aria-controls="desktop-navigation"
          onClick={() => setCompact(value => !value)} className={iconStyle}><Toggle size={18} /></button>
      </div>
      {!compact && <div className="pl-9 mb-2"><PanelVersion canUpdate={admin} /></div>}
      {onSearch && <button aria-label="Быстрый переход" title="Быстрый переход (Ctrl+K)" onClick={onSearch}
        className={compact ? iconStyle : `${itemStyle} px-2.5 py-2 border border-line bg-card`}>
        <Command size={16} />
        {!compact && <><span className="text-xs">Быстрый переход</span><kbd className="ml-auto text-xs">⌘K</kbd></>}
      </button>}
    </div>
    <nav id="desktop-navigation" aria-label="Разделы панели" className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-4">
      {group('Сеть')}
      {plugins.length > 0 && <div aria-label="Установленные плагины" className="space-y-0.5">
        {!compact && <div className="mb-1.5 px-2.5 text-xs font-medium text-faint">Плагины</div>}
        {plugins.map(plugin => {
          const active = activePluginId === plugin.id;
          const menu = active && !compact ? getPluginMenu(plugin, readOnly, operator) : [];
          return <Fragment key={plugin.id}>
            {link(getPluginIcon(plugin), plugin.name, active, () => selectPlugin?.(plugin.id, defaultPluginSection(plugin, readOnly, operator)), { parent: menu.length > 1, plugin: plugin.id })}
            {menu.length > 1 && <div className={nested} aria-label={`Подменю плагина ${plugin.name}`}>
              {menu.map(({ id, icon: Icon, label }) => {
                const count = pluginSectionCount(id, plugin.id, servers, subscriberCount, bridgeCount);
                return <button key={id} onClick={() => selectPlugin?.(plugin.id, id)} title={label}
                  aria-current={id === activeSection ? 'page' : undefined} className={`${itemStyle} px-2 py-1`}>
                  <Icon className="size-3.5 shrink-0" />
                  <span className="text-xs wrap-anywhere">{label}</span>
                  {!!count && <span className="ml-auto text-xs font-mono">{count}</span>}
                </button>;
              })}
            </div>}
          </Fragment>;
        })}
      </div>}
      {group('Система')}
    </nav>
    <div className="border-t border-line p-3 space-y-2">
      {!compact && <div className="grid grid-cols-2 gap-1.5 text-xs text-faint">
        <div className="bg-card border border-line rounded-lg px-2.5 py-1.5">Серверы<div className="text-ink font-mono">{onlineCount}/{servers.length}</div></div>
        <div className="bg-card border border-line rounded-lg px-2.5 py-1.5">Плагины<div className="text-ink font-mono">{plugins.length}</div></div>
      </div>}
      {!compact && <InstallAppButton wide />}
      <div className={compact ? 'flex flex-col items-center gap-1' : 'flex items-center gap-1.5'}>
        {admin && <button onClick={onAccount} aria-label={`Учётная запись «${user.username}»`} title={`Учётная запись «${user.username}»`}
          className={compact ? iconStyle : `${itemStyle} px-2.5 py-2 min-w-0 border border-line`}>
          <KeyRound size={16} className="shrink-0" />{!compact && <span className="truncate text-xs font-mono">{user.username}</span>}
        </button>}
        <button onClick={onLogout} aria-label="Выйти из панели" title="Выйти из панели"
          className={compact || admin ? iconStyle : `${itemStyle} px-2.5 py-2`}>
          <LogOut size={16} />{!compact && !admin && 'Выйти'}
        </button>
      </div>
    </div>
  </aside>;
}
