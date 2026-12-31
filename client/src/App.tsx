import { profile } from '#profile/index';
import type { SecurityGroup } from './components/SecurityView';
import { navigationFor } from './uiPreferences';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Navbar, type AppTab } from './components/Navbar';
import { AddServerModal } from './components/AddServerModal';
import { InviteAgent } from './components/HostMonitor';
import { InstallLogsModal, ProtocolParams, AddSubscriberModal, SubscriptionModal } from '#profile/views';
import { AccountModal } from './components/AccountModal';
import { LoginView } from './components/LoginView';
import { CommandPalette } from './components/CommandPalette';
import { useGuestLock } from './guestLock';
import { useCommandPaletteShortcut } from './hooks/useCommandPaletteShortcut';
import { FeedbackProvider } from './components/ui/Feedback';
import { useFeedback } from './components/ui/feedback-context';
import type { Server, Subscriber, AdminUser } from './types';
import { api, clearToken, getToken } from './api';
import { watchStoredSession } from './api/client';
import { resourceLabels, type PanelDataResource } from './hooks/panelResources';
import { usePanelData } from './hooks/usePanelData';
import { useHashRoute } from './hooks/useHashRoute';
import { SessionActiveContext } from './hooks/useSessionActive';
import { guestCanOpenTab, operatorCanOpenTab } from './navigation';
import { parseHashRoute } from './routing';
import { Server as ServerIcon, AlertTriangle, Eye, WifiOff } from 'lucide-react';
import { ConnectionLost } from './components/ConnectionLost';

import { defaultPluginSection, type PluginSectionId } from './plugins/menu';

const SecurityView = React.lazy(() => import('./components/SecurityView').then((m) => ({ default: m.SecurityView })));
const OverviewView = React.lazy(() => import('./components/OverviewView'));
const ProvidersView = React.lazy(() => import('./components/ProvidersView').then((m) => ({ default: m.ProvidersView })));
const UptimeView = React.lazy(() => import('./components/UptimeView').then((m) => ({ default: m.UptimeView })));
const OperationsView = React.lazy(() => import('./components/OperationsView'));
const EventsView = React.lazy(() => import('./components/EventsView').then((m) => ({ default: m.EventsView })));
const PluginsView = React.lazy(() => import('./components/PluginsView').then((m) => ({ default: m.PluginsView })));
const PluginWorkspaceView = React.lazy(() => import('./components/PluginWorkspaceView').then((m) => ({ default: m.PluginWorkspaceView })));
const DocumentationView = React.lazy(() => import('./components/DocumentationView').then((m) => ({ default: m.DocumentationView })));
// Главная вкладка серверов тоже в отдельном чанке: стартовый экран администратора — «Сводка», а карта/инспектор/формы тяжёлые
const ServersView = React.lazy(() => import('./components/ServersView').then((m) => ({ default: m.ServersView })));

type Session = { kind: 'user'; user: AdminUser; epoch: number } | { kind: 'lost' } | { kind: 'anonymous' };

/** Проверка сессии: при сетевой ошибке токен остаётся, а 401 стирает его в api/client.ts. */
async function resolveSession(epoch: number): Promise<Session> {
  try {
    const { user } = await api.me();
    return { kind: 'user', user, epoch };
  } catch {
    return getToken() ? { kind: 'lost' } : { kind: 'anonymous' };
  }
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const active = useRef(0);
  const checkAuth = useCallback(async () => {
    const epoch = ++active.current;
    const next = await resolveSession(epoch);
    if (epoch === active.current) setSession(next);
  }, []);

  useEffect(() => {
    void checkAuth();
    return watchStoredSession(signedIn => {
      window.history.replaceState(null, '', '#/servers');
      if (signedIn) {
        setSession(null);
        void checkAuth();
      } else {
        active.current++;
        setSession({ kind: 'anonymous' });
      }
    });
  }, [checkAuth]);

  if (!session) return (
    <div className="min-h-dvh bg-page flex items-center justify-center text-faint text-sm">
      Загрузка панели...
    </div>
  );
  if (session.kind === 'lost') return <ConnectionLost onRetry={checkAuth} onLogout={() => {
    active.current++;
    clearToken();
    setSession({ kind: 'anonymous' });
  }} />;

  const login = (user: AdminUser) => setSession({ kind: 'user', user, epoch: ++active.current });
  if (session.kind === 'anonymous') return <LoginView onLoginSuccess={login} />;

  const { epoch, user } = session;
  const isActive = () => active.current === epoch;
  const logout = () => {
    if (!isActive()) return;
    active.current++;
    window.history.replaceState(null, '', '#/servers');
    setSession({ kind: 'anonymous' });
  };
  const updateProfile = (updated: AdminUser) => {
    if (!isActive()) return;
    if (updated.id === user.id && (updated.role ?? 'admin') === (user.role ?? 'admin')) {
      setSession({ ...session, user: { ...user, ...updated } });
    } else {
      window.history.replaceState(null, '', '#/servers');
      login(updated);
    }
  };

  // Поздние ответы меняют состояние только своего дерева, даже если снова вошёл тот же пользователь.
  return (
    <SessionActiveContext.Provider key={epoch} value={isActive}>
      <FeedbackProvider>
        <SessionPanel user={user} onLogout={logout} onUsernameChanged={updateProfile} />
      </FeedbackProvider>
    </SessionActiveContext.Provider>
  );
}

interface SessionPanelProps {
  user: AdminUser;
  onLogout: () => void;
  onUsernameChanged: (user: AdminUser) => void;
}

function SessionPanel({ user, onLogout, onUsernameChanged }: SessionPanelProps) {
  const { toast } = useFeedback();
  const identity = `${user.id}:${user.role}`;
  const [navigation, setNavigation] = useState(() => user.role === 'admin' ? navigationFor(identity) : undefined);
  const [initialRoute] = useState(() => parseHashRoute(window.location.hash || '#/' + (navigation?.start ?? 'overview')));
  useEffect(() => {
    window.addEventListener('auth_unauthorized', onLogout);
    return () => window.removeEventListener('auth_unauthorized', onLogout);
  }, [onLogout]);
  const [securityGroup, setSecurityGroup] = useState<SecurityGroup>(initialRoute.securityGroup ?? 'protection');
  const [pluginServerId, setPluginServerId] = useState(initialRoute.pluginServerId);
  const [requestedTab, setActiveTab] = useState<AppTab>(initialRoute.activeTab);
  const [activePluginId, setActivePluginId] = useState<string | null>(initialRoute.activePluginId);
  const [activePluginSection, setActivePluginSection] = useState<PluginSectionId | null>(initialRoute.activePluginSection);
  const [catalogFocusPluginId, setCatalogFocusPluginId] = useState<string | null>(initialRoute.catalogFocusPluginId);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);

  // Modals state
  const [adding, setAdding] = useState<'agent' | 'ssh' | null>(null);
  const [mapVisible, setMapVisible] = useState(false);
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const addServer = () => setAdding('agent');
  const [installModalServer, setInstallModalServer] = useState<Server | null>(null);
  const [paramsModalServer, setParamsModalServer] = useState<Server | null>(null);
  // Subscriber modals
  const [isAddSubscriberOpen, setIsAddSubscriberOpen] = useState(false);
  const [editingSubscriber, setEditingSubscriber] = useState<Subscriber | null>(null);
  const [subscriptionModalSubId, setSubscriptionModalSubId] = useState<number | null>(null);
  const [editingServer, setEditingServer] = useState<Server | null>(null);
  const [isAccountOpen, setIsAccountOpen] = useState(false);
  // Гость видит панель, но не меняет её: кнопки и поля внутри <main> блокируются (сервер всё равно отклонит запись)
  const isGuest = user.role === 'guest';
  const isOperator = user.role === 'operator';
  const {
    servers,
    setServers,
    selectedServerId,
    setSelectedServerId,
    subscribers,
    setSubscribers,
    bridges,
    plugins,
    loading,
    offline,
    resourceErrors = {},
    publicUrl,
    setPublicUrl,
    setSubscriptionUrl,
    subscriptionBase,
    panelIpChange,
    migrationState,
    live,
    loadData,
    refresh,
  } = usePanelData({
    user, initialSelectedServerId: initialRoute.selectedServerId,
    withNetwork: (requestedTab === 'servers' && mapVisible) ||
      (requestedTab === 'plugin' && !!profile.extensionFor?.(activePluginId ?? undefined)) ||
      isAddSubscriberOpen || !!subscriptionModalSubId,
  });

  const { catalog: catalogPlugins, installed_ids: installedPlugins } = plugins;
  const activeTab = useHashRoute({
    activeTab: requestedTab,
    securityGroup, pluginServerId,
    selectedServerId,
    activePluginId,
    activePluginSection,
    catalogFocusPluginId,
  }, {
    // Проверяем до монтирования раздела, чтобы закрытый deep link не запустил его запросы.
    canOpen(tab, pluginId) {
      if (isOperator) return operatorCanOpenTab(tab, pluginId);
      if (!isGuest) return true;
      if (tab !== 'plugin') return guestCanOpenTab(tab);
      const plugin = catalogPlugins.find(p => p.id === pluginId);
      return !plugin || defaultPluginSection(plugin, true) !== null;
    },
    setActiveTab, setPluginServerId, setSecurityGroup,
    setSelectedServerId,
    setActivePluginId,
    setActivePluginSection,
    setCatalogFocusPluginId,
  });

  const mainRef = useRef<HTMLElement>(null);
  useGuestLock(isGuest, mainRef);
  useCommandPaletteShortcut(true, () => setIsCommandPaletteOpen(true));

  const subscriptionModalSub = subscribers.find((s) => s.id === subscriptionModalSubId) || null;
  const installedCatalogPlugins = catalogPlugins.filter((p) =>
    installedPlugins.includes(p.id) && (!isGuest || defaultPluginSection(p, true) !== null));
  const hasNetwork = installedCatalogPlugins.some(plugin => !!profile.extensionFor?.(plugin.id));
  const activePlugin = activePluginId && (!isOperator || activePluginId === 'sirena')
    ? installedCatalogPlugins.find((p) => p.id === activePluginId) ?? null
    : null;

  const openServer = (id: number) => {
    setSelectedServerId(id);
    setActiveTab('servers');
  };
  const selectTab = (tab: AppTab) => {
    if (tab === 'plugins') setCatalogFocusPluginId(null);
    setActiveTab(tab);
  };
  const updateSubscriber = (updated: Subscriber) => {
    setSubscribers(list => list.map(s => s.id === updated.id ? updated : s));
  };

  const openPlugin = (pluginId: string, section?: PluginSectionId | null) => {
    if (isOperator && pluginId !== 'sirena') return;
    const target = installedCatalogPlugins.find((p) => p.id === pluginId);
    if (isGuest && !target) return;
    if (pluginId !== activePluginId) setPluginServerId(undefined);
    setActivePluginId(pluginId);
    setActivePluginSection(section ?? (target ? defaultPluginSection(target, isGuest, isOperator) : null));
    setActiveTab('plugin');
  };

  // Новая нода добавляется в панель как чистый сервер с базовым мониторингом; установка протоколов и сервисов — через меню плагинов
  const handleServerAdded = (newServer: Server) => {
    setServers((prev) => [newServer, ...prev]);
    openServer(newServer.id);
    toast(`Сервер «${newServer.name}» добавлен. Установить протоколы и сервисы можно через меню плагинов.`, 'success');
  };

  const handleServerDeleted = (id: number) => {
    setServers((prev) => prev.filter((s) => s.id !== id));
    // Если удалили открытую ноду — возвращаемся к обзору серверов
    setSelectedServerId((current) => (current === id ? null : current));
    // Клиенты удалённого сервера пропали и из подписок
    loadData();
  };

  const handleServerUpdated = (updated: Server) => {
    setServers((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
  };

  const failedResources = Object.keys(resourceErrors) as PanelDataResource[];

  return (
    <Navbar
      servers={servers}
      subscriberCount={subscribers.length}
      bridgeCount={bridges.length}
      user={user}
      readOnly={isGuest}
      navigation={navigation}
      live={live ? 'ws' : 'poll'}
      activeTab={activeTab}
      selectedServerId={selectedServerId}
      installedCatalogPlugins={installedCatalogPlugins}
      activePluginId={activePluginId}
      activePluginSection={activePluginSection}
      onSelectTab={selectTab}
      onSelectServer={setSelectedServerId}
      onSelectPlugin={openPlugin}
      onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
      onAddServer={addServer}
      onAddSubscriber={() => {
        setEditingSubscriber(null);
        setIsAddSubscriberOpen(true);
      }}
      onOpenAccount={() => setIsAccountOpen(true)}
      onLogout={async () => {
        await api.logout();
        onLogout();
      }}
    >
      {!offline && failedResources.length > 0 && (
        <div role="status" className="bg-warn-soft text-warn px-4 py-2 text-xs flex flex-wrap items-center gap-2">
          <span>Не удалось обновить {failedResources.map(key => resourceLabels[key]).join(', ')}. Данные могут быть устаревшими.</span>
          <button className="rounded-lg btn-press underline min-h-10" onClick={() => refresh()}>Обновить</button>
        </div>
      )}
      {offline && (
        <div role="status" className="bg-warn-soft border-b border-line text-warn text-xs">
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center gap-2">
            <WifiOff className="w-4 h-4 flex-shrink-0" />
            <span>Нет связи с панелью: показаны последние полученные данные, панель переподключится сама.</span>
          </div>
        </div>
      )}

      {isGuest && (
        <div className="bg-info-soft border-b border-line text-info text-xs">
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center gap-2">
            <Eye className="w-4 h-4 flex-shrink-0" />
            <span>Гостевой режим: панель открыта только для просмотра. Ссылки подписок, ключи и доступы к серверам скрыты.</span>
          </div>
        </div>
      )}

      {panelIpChange && (
        <div role="status" className="bg-warn-soft border-b border-line text-warn text-xs">
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>
              IP панели изменился: <span className="font-mono">{panelIpChange.known}</span> → <span className="font-mono">{panelIpChange.detected}</span>.
              Домен, мосты и резервный домен пока ведут на старый адрес.
            </span>
            <button onClick={() => { setSecurityGroup('protection'); setActiveTab('security'); }} className="underline hover:text-ink">
              Обновить адрес
            </button>
          </div>
        </div>
      )}

      {migrationState === 'exporting' && (
        <div className="bg-warn-soft border-b border-line text-warn text-xs">
          <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>
              Идёт перенос панели на другой сервер: изменения сейчас не сохраняются, опрос нод приостановлен.
            </span>
            <button onClick={() => { setSecurityGroup('backups'); setActiveTab('security'); }} className="underline hover:text-ink">
              Завершить или отменить перенос
            </button>
          </div>
        </div>
      )}

      <main ref={mainRef} className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <React.Suspense fallback={<div className="flex items-center justify-center py-24 text-faint text-sm">Загрузка раздела...</div>}>
        <div className={activeTab === 'servers' ? '' : 'max-w-7xl mx-auto space-y-8'}>
        {activeTab === 'docs' ? (
          <DocumentationView />
        ) : loading ? (
          <div className="flex items-center justify-center py-24 text-faint text-sm">
            Загрузка данных...
          </div>
        ) : activeTab === 'overview' || activeTab === 'services' ? (
          user.role === 'admin' && <OverviewView onBackups={() => setSecurityGroup('backups')} key={`${identity}:${activeTab}`} owner={identity} servicesOnly={activeTab === 'services'}
            servers={servers} plugins={installedCatalogPlugins} onAddServer={addServer} />
        ) : activeTab === 'providers' ? (
          <ProvidersView />
        ) : activeTab === 'plugins' ? (
          <PluginsView
            key={catalogFocusPluginId ?? 'catalog'}
            overview={plugins}
            readOnly={isGuest || isOperator}
            workspaces={installedCatalogPlugins.filter(p => !isOperator || p.id === 'sirena')}
            initialPluginId={catalogFocusPluginId}
            onOpenPlugin={(pluginId) => openPlugin(pluginId)}
            onChanged={scope => loadData(scope === 'plugins' ? new Set(['plugins']) : undefined)}
          />
        ) : activeTab === 'plugin' ? (
          activePlugin ? (
            <PluginWorkspaceView
              key={activePlugin.id}
              plugin={activePlugin}
              focusServerId={pluginServerId}
              role={user.role}
              activeSection={activePluginSection ?? defaultPluginSection(activePlugin, isGuest, isOperator) ?? 'instances'}
              readOnly={isGuest}
              servers={servers}
              bridges={bridges}
              subscribers={subscribers}
              publicUrl={publicUrl}
              subscriptionBase={subscriptionBase}
              onSelectSection={(sec) => setActivePluginSection(sec)}
              onOpenCatalog={() => {
                setCatalogFocusPluginId(activePlugin.id);
                setActiveTab('plugins');
              }}
              onOpenServer={openServer}
              onInstallServer={(s) => setInstallModalServer(s)}
              onEditParams={(s) => setParamsModalServer(s)}
              onSubscriptionUrlChange={setSubscriptionUrl}
              onChanged={loadData}
              onAddSubscriber={() => {
                setEditingSubscriber(null);
                setIsAddSubscriberOpen(true);
              }}
              onEditSubscriber={(sub) => {
                setEditingSubscriber(sub);
                setIsAddSubscriberOpen(true);
              }}
              onShowSubscription={(sub) => setSubscriptionModalSubId(sub.id)}
              onSubscriberUpdated={updateSubscriber}
              onSubscriberDeleted={(id) => {
                setSubscribers((prev) => prev.filter((s) => s.id !== id));
              }}
            />
          ) : (
            <div className="bg-card border border-line rounded-2xl p-8 text-center space-y-3">
              <p className="text-sm text-muted">Плагин отключён или не установлен.</p>
              <button
                type="button"
                data-guest-ok
                onClick={() => {
                  setCatalogFocusPluginId(null);
                  setActiveTab('plugins');
                }}
                className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs font-medium px-3.5 py-2 rounded-lg transition"
              >
                Открыть каталог плагинов
              </button>
            </div>
          )
        ) : activeTab === 'operations' ? (
          isGuest || isOperator ? null : <OperationsView servers={servers} withNetwork={hasNetwork} />
        ) : activeTab === 'events' ? (
          <EventsView />
        ) : activeTab === 'uptime' ? (
          <UptimeView servers={servers} readOnly={isGuest || isOperator} />
        ) : activeTab === 'security' ? (
          /* Security: HTTPS & Fail2ban Tab */
          <SecurityView group={securityGroup} onGroup={setSecurityGroup}
            owner={identity}
            navigation={navigation}
            onNavigationChange={value => {
              setNavigation(value);
              try { localStorage.setItem('dementia.navigation.' + identity, JSON.stringify(value)); }
              catch { toast('Настройки действуют до закрытия страницы', 'info'); }
            }}
            publicUrl={publicUrl}
            onSettingsSaved={(settings) => {
            setPublicUrl(settings.public_url || null);
            setSubscriptionUrl(settings.subscription_url || null);
          }}
            onMigrationChange={loadData}
          />
        ) : servers.length === 0 && user.role !== 'admin' ? (
          <section className="max-w-2xl mx-auto text-center py-14 px-6 bg-card rounded-2xl space-y-5">
            <ServerIcon className="size-8 text-brand mx-auto" />
            <h1 className="text-3xl font-semibold tracking-tight">Нет настроенных нод</h1>
          </section>
        ) : (
          /* Карта сети с инспектором (или список) */
          <ServersView plugins={installedCatalogPlugins} onMapVisible={setMapVisible}
            key={`${identity}:${inventoryRevision}`}
            inventoryEnabled={user.role === 'admin'}
            showList={inventoryRevision > 0}
            onAddServer={addServer}
            owner={identity}
            readOnly={isGuest}
            operator={isOperator}
            servers={servers}
            bridges={bridges}
            subscribers={subscribers}
            selectedServerId={selectedServerId}
            onSelectServer={setSelectedServerId}
            onServerDeleted={handleServerDeleted}
            onEditServer={(s) => setEditingServer(s)}
            onServerChanged={loadData}
            onOpenBridges={() => {
              const id = profile.bridgeProvider?.(installedPlugins)?.id;
              if (!id) return;
              if (installedPlugins.includes(id)) {
                openPlugin(id, 'bridges');
              } else {
                setCatalogFocusPluginId(id);
                setActiveTab('plugins');
              }
            }}
          />
        )}
        </div>
        </React.Suspense>
      </main>

      {isCommandPaletteOpen && (
        <CommandPalette
          operator={user.role === 'operator'}
          servers={servers}
          installedCatalogPlugins={installedCatalogPlugins}
          readOnly={isGuest}
          onClose={() => setIsCommandPaletteOpen(false)}
          onSelectServer={openServer}
          onSelectTab={selectTab}
          onSelectPlugin={openPlugin}
        />
      )}

      {/* Modals */}
      {adding === 'agent' && user.role === 'admin' && <InviteAgent onAddSsh={() => setAdding('ssh')} onClose={() => setAdding(null)} onDone={() => {
        setAdding(null);
        setSelectedServerId(null);
        setActiveTab('servers');
        setInventoryRevision(n => n + 1);
      }} />}
      <AddServerModal
        isOpen={adding === 'ssh' || !!editingServer}
        editingServer={editingServer}
        onClose={() => {
          setAdding(null);
          setEditingServer(null);
        }}
        onServerAdded={handleServerAdded}
        onServerUpdated={handleServerUpdated}
      />

      {InstallLogsModal && <InstallLogsModal
        isOpen={!!installModalServer}
        server={installModalServer}
        onClose={() => setInstallModalServer(null)}
        onFinished={loadData}
      />}

      {ProtocolParams && <ProtocolParams
        server={paramsModalServer}
        onClose={() => setParamsModalServer(null)}
        onUpdated={handleServerUpdated}
      />}

      {AddSubscriberModal && <AddSubscriberModal
        isOpen={isAddSubscriberOpen}
        servers={servers}
        editingSubscriber={editingSubscriber}
        onClose={() => setIsAddSubscriberOpen(false)}
        onSaved={() => loadData()}
      />}

      {SubscriptionModal && <SubscriptionModal
        isOpen={!!subscriptionModalSub}
        subscriber={subscriptionModalSub}
        publicUrl={subscriptionBase}
        onClose={() => setSubscriptionModalSubId(null)}
        onTokenReset={updateSubscriber}
      />}

      <AccountModal
        isOpen={isAccountOpen}
        user={user}
        onClose={() => setIsAccountOpen(false)}
        onUsernameChanged={onUsernameChanged}
      />
    </Navbar>
  );
}

export default App;
