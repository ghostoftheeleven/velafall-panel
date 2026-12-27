import { extensionFor } from '../extensions/vpn/providers';
import type { NavigationPrefs } from '../uiPreferences';
import React, { useState } from 'react';
import {
  Plus,
  Command,
  LogOut,
  KeyRound,
  Eye,
  Menu,
  X,
} from 'lucide-react';
import type { Server, AdminUser, CatalogPluginItem } from '../types';
import { CORE_TABS, GUEST_CORE_TABS, OPERATOR_CORE_TABS, type AppTab, type CoreTabId } from '../navigation';
import { defaultPluginSection, getPluginIcon, getPluginMenu, pluginSectionParent, type PluginSectionId } from '../plugins/menu';
import { DesktopSidebar } from './DesktopSidebar';
import { PanelVersion } from './PanelVersion';
import { BrandMark } from './BrandMark';
import { InstallAppButton } from './InstallAppButton';
import { Inbox } from './Inbox';
import { ModalShell } from './ui/Modal';
import { SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL, serverIndicator, serverReachable } from '../serverHealth';

export type { AppTab } from '../navigation';

/** ws — статусы приходят по WebSocket, poll — панель опрашивает сервер раз в 15 секунд */
export type LiveMode = 'ws' | 'poll';

interface NavbarProps {
  servers: Server[];
  subscriberCount?: number;
  bridgeCount?: number;
  user: AdminUser | null;
  /** Гостевой режим: без кнопок добавления, учётной записи и разделов настройки */
  readOnly?: boolean;
  navigation?: NavigationPrefs;
  live: LiveMode;
  activeTab: AppTab;
  selectedServerId?: number | null;
  /** Установленные плагины панели с метаданными из каталога */
  installedCatalogPlugins?: CatalogPluginItem[];
  activePluginId?: string | null;
  activePluginSection?: PluginSectionId | null;
  onSelectTab: (tab: AppTab) => void;
  onSelectServer?: (id: number | null) => void;
  onSelectPlugin?: (pluginId: string, section?: PluginSectionId | null) => void;
  /** Открыть палитру Ctrl+K / ⌘K (обработчик живёт в App, где есть вся навигация) */
  onOpenCommandPalette?: () => void;
  onAddServer: () => void;
  onAddSubscriber: () => void;
  onOpenAccount: () => void;
  onLogout: () => void;
  /** Основное содержимое под шапкой (баннеры + <main>) */
  children?: React.ReactNode;
}

const serverStatusDot = (server: Server): string => SERVER_INDICATOR_DOT[serverIndicator(server)];
const serverStatusLabel = (server: Server): string => SERVER_INDICATOR_LABEL[serverIndicator(server)];

export const Navbar: React.FC<NavbarProps> = ({
  servers,
  subscriberCount = 0,
  bridgeCount = 0,
  user,
  readOnly = false,
  navigation,
  live,
  activeTab,
  selectedServerId = null,
  installedCatalogPlugins = [],
  activePluginId = null,
  activePluginSection = null,
  onSelectTab,
  onSelectServer,
  onSelectPlugin,
  onOpenCommandPalette,
  onAddServer,
  onAddSubscriber,
  onOpenAccount,
  onLogout,
  children,
}) => {
  const isOperator = user?.role === 'operator';
  // Оператору доступна только рабочая область Сирены: остальные runtime-плагины сервер закрывает (auth.middleware.ts).
  const visibleCatalogPlugins = installedCatalogPlugins.filter((plugin) => !isOperator || plugin.id === 'sirena');
  const onlineCount = servers.filter(serverReachable).length;
  const pluginUpdatesCount = visibleCatalogPlugins.filter((p) => p.installed && p.update_available).length;

  const coreTabs = CORE_TABS.filter(({ id }) =>
    readOnly ? GUEST_CORE_TABS.includes(id) : !isOperator || OPERATOR_CORE_TABS.includes(id)
  );
  const prefs = !readOnly && !isOperator ? navigation : undefined;
  if (prefs) {
    const rank = (id: CoreTabId) => prefs.pinned.includes(id) ? prefs.pinned.indexOf(id) : CORE_TABS.length;
    coreTabs.sort((a, b) => rank(a.id) - rank(b.id));
  }
  const shortcuts = prefs?.shortcuts ?? (isOperator || readOnly ? ['servers', 'plugins', 'events'] : ['overview', 'servers', 'uptime']);
  const currentCore = coreTabs.find((t) => t.id === activeTab) ?? coreTabs[0] ?? CORE_TABS[0];
  const selectedServer = activeTab === 'servers' && selectedServerId !== null
    ? servers.find((s) => s.id === selectedServerId) ?? null
    : null;
  const activePlugin = activeTab === 'plugin' && activePluginId
    ? visibleCatalogPlugins.find((p) => p.id === activePluginId) ?? null
    : null;
  const activePluginMenu = activePlugin ? getPluginMenu(activePlugin, readOnly, isOperator) : [];
  const activeSectionParent = activePlugin
    ? pluginSectionParent(activePlugin, activePluginSection ?? '', readOnly, isOperator)
    : null;
  const currentPluginSectionItem = activePluginMenu.find(m => m.id === activeSectionParent) ?? activePluginMenu[0] ?? null;

  const [menuOpen, setMenuOpen] = useState(false);

  const addAction = !readOnly && !isOperator && (activeTab === 'servers' || (activeTab === 'overview' && servers.length > 0))
    ? { label: 'Сервер', onClick: onAddServer }
    : !readOnly && !isOperator && extensionFor(activePlugin?.id) && currentPluginSectionItem?.id === 'subscribers'
      ? { label: 'Пользователь', onClick: onAddSubscriber }
      : null;

  const liveTitle = live === 'ws' ? 'Статусы приходят по WebSocket мгновенно' : 'Статусы обновляются опросом раз в 15 секунд';

  const selectCore = (id: CoreTabId) => {
    onSelectTab(id);
    if (id === 'servers') onSelectServer?.(null);
    setMenuOpen(false);
  };
  const sidebar = user && (
    <DesktopSidebar key={`${user.id}:${user.role}`} user={user} readOnly={readOnly} tabs={coreTabs} activeTab={activeTab}
      servers={servers} onlineCount={onlineCount} selectedServerId={selectedServer?.id ?? null}
      plugins={visibleCatalogPlugins} updates={pluginUpdatesCount} activePluginId={activePlugin?.id ?? null}
      activeSection={currentPluginSectionItem?.id} subscriberCount={subscriberCount} bridgeCount={bridgeCount}
      selectCore={selectCore} selectServer={id => { onSelectTab('servers'); onSelectServer?.(id); }}
      selectPlugin={onSelectPlugin} onSearch={onOpenCommandPalette} onAccount={onOpenAccount} onLogout={onLogout} />
  );

  const header = (
    <header className="bg-page sticky top-0 z-30 border-b border-line pt-safe">
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center gap-2">
        <button data-guest-ok onClick={() => selectCore(readOnly || isOperator ? 'servers' : 'overview')}
          aria-label="Velafall" className="lg:hidden grid size-10 shrink-0 place-items-center">
          <BrandMark className="size-9" />
        </button>
        <span className="hidden lg:flex items-center gap-3 text-lg font-semibold tracking-tight">Velafall <span className="text-muted font-normal">/</span></span>
        {selectedServer && <button data-guest-ok onClick={() => selectCore('servers')}
          className="hidden lg:block text-sm text-muted hover:text-ink">Серверы /</button>}
        <div className="min-w-0 text-sm font-semibold truncate">
          {selectedServer?.name ?? activePlugin?.name ?? currentCore.label}
        </div>
        {activePlugin && currentPluginSectionItem && activePluginMenu.length > 1 &&
          <span className="hidden lg:block text-sm text-muted truncate">/ {currentPluginSectionItem.label}</span>}
        {!activePlugin && !selectedServer && servers.length > 0 &&
          <span className="hidden lg:block text-xs font-mono text-faint">{onlineCount}/{servers.length} нод</span>}
        <div className="ml-auto flex items-center gap-1 sm:gap-2 shrink-0">
          <span className="hidden lg:flex items-center gap-1.5 text-xs font-mono text-ok" title={liveTitle}>
            <span className="size-1.5 rounded-full bg-ok" />{live === 'ws' ? 'live' : '15с'}
          </span>
          {user?.role === 'admin' && !readOnly && children !== undefined && <Inbox key={user.id} owner={String(user.id)} />}
          {user && readOnly && (
            <span title="Гостевой доступ: только просмотр" className="flex items-center gap-1.5 px-2.5 py-1.5 text-info bg-info-soft rounded-lg text-xs font-medium">
              <Eye className="w-4 h-4" />
              <span className="hidden sm:inline">Гость</span>
            </span>
          )}

          {addAction && (
            <button
              onClick={addAction.onClick}
              aria-label={`Добавить: ${addAction.label}`}
              className="min-h-10 flex items-center gap-1.5 bg-brand text-on-accent font-semibold text-xs sm:text-sm px-3 sm:px-3.5 py-2 rounded-lg btn-press"
            >
              <Plus className="w-4 h-4" />
              <span className="hidden sm:inline">{addAction.label}</span>
            </button>
          )}
          {user && <button data-guest-ok onClick={() => setMenuOpen(true)} aria-expanded={menuOpen}
            aria-label="Меню разделов" className="lg:hidden grid place-items-center size-10 rounded-lg border border-line hover:bg-soft">
            <Menu size={19} />
          </button>}
        </div>
      </div>
    </header>
  );

  const drawer = menuOpen && user && (
    <ModalShell label="Меню разделов" variant="drawer" onClose={() => setMenuOpen(false)}>
      <div className="w-[min(20rem,86vw)] h-full bg-paper border-r border-line flex flex-col pt-safe animate-in slide-in-from-left duration-200">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-line">
          <BrandMark className="w-7 h-7" />
          <div className="min-w-0 flex-1">
            <div className="font-display font-semibold text-sm text-ink leading-none">
              Velafall
            </div>
            <PanelVersion canUpdate={!readOnly && !isOperator} />
          </div>
          <button onClick={() => setMenuOpen(false)} aria-label="Закрыть меню" data-guest-ok className="size-10 grid place-items-center rounded-lg text-muted hover:text-ink hover:bg-soft border border-line">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
          {onOpenCommandPalette && (
            <button
              type="button"
              data-guest-ok
              onClick={() => {
                setMenuOpen(false);
                onOpenCommandPalette();
              }}
              className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-line bg-card text-muted hover:text-ink hover:bg-soft transition text-left"
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <Command className="w-4 h-4 text-faint shrink-0" />
                <span className="truncate text-sm font-medium">Быстрый переход</span>
              </span>
              <kbd className="font-mono text-xs text-faint shrink-0">⌘K</kbd>
            </button>
          )}

          <div className="grid grid-cols-2 gap-1.5" aria-label="Сводка панели">
            {([
              ['Серверы', `${onlineCount}/${servers.length}`, 'Серверы в сети'],
              ['Плагины', String(visibleCatalogPlugins.length), 'Установленные плагины'],
            ] as const).map(([label, value, title]) => (
              <div key={label} title={title} className="bg-card border border-line rounded-lg px-2.5 py-1.5 min-w-0">
                <div className="text-xs font-mono text-faint truncate">{label}</div>
                <div className="font-mono font-semibold text-sm text-ink truncate">{value}</div>
              </div>
            ))}
          </div>

          <nav aria-label="Разделы панели (меню)" className="space-y-1">
            {(['Сеть', 'Система'] as const).map(group => <div key={group}>
              <div className="px-3 pt-2 pb-1 text-xs font-medium text-faint">{group === 'Сеть' ? 'Инфраструктура' : group}</div>
              {coreTabs.filter(t => t.group === group).map(({ id, label, icon: Icon }) => {
                const active = activeTab === id && (id !== 'servers' || selectedServer === null);
                return (
                  <button
                    key={id}
                    data-guest-ok
                    onClick={() => selectCore(id)}
                    aria-current={active ? 'page' : undefined}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-left transition ${
                      active ? 'bg-soft text-ink' : 'text-muted hover:text-ink hover:bg-soft/60'
                    }`}
                  >
                    <Icon className={`w-4 h-4 ${active ? 'text-ink' : 'text-faint'}`} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>)}
          </nav>

          {visibleCatalogPlugins.length > 0 && (
            <div className="pt-2 border-t border-line space-y-1" aria-label="Плагины (меню)">
              <div className="px-3 text-xs font-medium text-faint">Плагины</div>
              {visibleCatalogPlugins.map((plugin) => {
                const Icon = getPluginIcon(plugin);
                const isPluginActive = activeTab === 'plugin' && activePluginId === plugin.id;
                return (
                  <button
                    key={plugin.id}
                    data-guest-ok
                    onClick={() => {
                      onSelectPlugin?.(plugin.id, defaultPluginSection(plugin, readOnly, isOperator));
                      setMenuOpen(false);
                    }}
                    aria-current={isPluginActive ? 'page' : undefined}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-left transition ${
                      isPluginActive ? 'bg-soft text-ink' : 'text-muted hover:text-ink hover:bg-soft/60'
                    }`}
                  >
                    <Icon className={`w-4 h-4 ${isPluginActive ? 'text-ink' : 'text-faint'}`} />
                    <span className="truncate">{plugin.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {servers.length > 0 && (
            <details className="pt-2 border-t border-line space-y-1" aria-label="Подвкладки серверов">
              <summary className="px-3 py-2 text-sm text-muted cursor-pointer">Выбрать сервер</summary>
              {servers.map((s) => {
                const srvActive = activeTab === 'servers' && selectedServerId === s.id;
                return (
                  <button
                    key={s.id}
                    data-guest-ok
                    onClick={() => {
                      onSelectTab('servers');
                      onSelectServer?.(s.id);
                      setMenuOpen(false);
                    }}
                    aria-current={srvActive ? 'page' : undefined}
                    aria-label={`${s.name}: ${serverStatusLabel(s)}`}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-left transition ${
                      srvActive ? 'bg-soft text-ink font-medium' : 'text-muted hover:text-ink hover:bg-soft/60'
                    }`}
                  >
                    <span aria-hidden="true" title={serverStatusLabel(s)} className={`w-1.5 h-1.5 rounded-full shrink-0 ${serverStatusDot(s)}`} />
                    <span className="truncate">{s.name}</span>
                  </button>
                );
              })}
            </details>
          )}

          <div className="flex items-center gap-1.5 px-3 text-xs text-muted" title={liveTitle}>
            {live === 'ws' ? 'Обновление в реальном времени' : 'Опрос каждые 15 с'}
          </div>
        </div>

        <div className="border-t border-line p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2">
          <InstallAppButton wide />
          {!readOnly && !isOperator && (
            <button
              onClick={() => {
                setMenuOpen(false);
                onOpenAccount();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2.5 text-ink bg-card border border-line rounded-lg hover:bg-soft transition text-sm"
            >
              <KeyRound className="w-4 h-4 text-muted" />
              <span className="truncate font-mono">Учётная запись {user.username}</span>
            </button>
          )}
          <button
            data-guest-ok
            onClick={() => {
              setMenuOpen(false);
              onLogout();
            }}
            className="w-full flex items-center justify-center gap-2 px-3 py-2.5 text-bad bg-bad-soft border border-line rounded-lg hover:bg-bad hover:text-on-accent transition text-sm font-medium"
          >
            <LogOut className="w-4 h-4" />
            <span>Выйти</span>
          </button>
        </div>
      </div>
    </ModalShell>
  );

  if (children !== undefined) {
    return (
      <div className="min-h-dvh bg-page text-ink flex flex-col lg:flex-row font-sans">
        {sidebar}
        <div className="flex-1 min-w-0 flex flex-col pb-[calc(3.75rem+env(safe-area-inset-bottom))] lg:pb-0">
          {header}
          {children}
        </div>
        <nav aria-label="Быстрые разделы" className="lg:hidden fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-paper pb-[env(safe-area-inset-bottom)] text-xs">
          {shortcuts.flatMap(id => coreTabs.filter(tab => tab.id === id))
            .map(({ id, label, icon: Icon }) => <button key={id} data-guest-ok aria-current={activeTab === id ? 'page' : undefined}
              className="min-w-0 flex-1 flex flex-col gap-1 items-center justify-center min-h-14 text-muted aria-[current=page]:text-brand aria-[current=page]:bg-brand-soft"
              onClick={() => selectCore(id)}>
              <Icon size={17} /><span className="max-w-full truncate">{id === 'plugins' ? 'Плагины' : label}</span>
            </button>)}
          <button data-guest-ok className="min-w-0 flex-1 flex flex-col gap-1 items-center justify-center min-h-14 text-muted" onClick={() => setMenuOpen(true)}>
            <Menu size={17} />Ещё
          </button>
        </nav>
        {drawer}
      </div>
    );
  }

  return (
    <>
      {sidebar}
      {header}
      {drawer}
    </>
  );
};
