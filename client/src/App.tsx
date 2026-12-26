import { bridgeProvider } from './extensions/vpn/providers';
import type { SecurityGroup } from './components/SecurityView';
import { navigationFor, type NavigationPrefs } from './uiPreferences';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Navbar, type AppTab } from './components/Navbar';
import { AddServerModal } from './components/AddServerModal';
import { InviteAgent } from './components/HostMonitor';
import { InstallLogsModal } from './components/InstallLogsModal';
import { ProtocolParams } from './extensions/vpn/ProtocolParams';
import { AddClientModal } from './components/AddClientModal';
import { AddSubscriberModal } from './components/AddSubscriberModal';
import { SubscriptionModal } from './components/SubscriptionModal';
import { AccountModal } from './components/AccountModal';
import { QrCodeModal } from './components/QrCodeModal';
import { LoginView } from './components/LoginView';
import { CommandPalette } from './components/CommandPalette';
import { useGuestLock } from './guestLock';
import { useCommandPaletteShortcut } from './hooks/useCommandPaletteShortcut';
import { useFeedback } from './components/ui/feedback-context';
import type { Server, Client, Subscriber, QrCodeData, AdminUser } from './types';
import { api, clearToken, getToken } from './api';
import { usePanelData } from './hooks/usePanelData';
import { useHashRoute } from './hooks/useHashRoute';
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

type Session = { kind: 'user'; user: AdminUser } | { kind: 'lost' } | { kind: 'anonymous' };

/** Проверка сессии: 401 стирает токен (api/client.ts), поэтому «токен остался» значит, что запрос не дошёл до панели (сеть, перезапуск) */
async function resolveSession(): Promise<Session> {
  try {
    const res = await api.me();
    return { kind: 'user', user: res.user };
  } catch {
    return getToken() ? { kind: 'lost' } : { kind: 'anonymous' };
  }
}

export const App: React.FC = () => {
  const { toast } = useFeedback();
  const [user, setUser] = useState<AdminUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  // Сессия есть, но сервер недоступен (сеть, перезапуск панели): не показываем форму входа и не стираем токен
  const [connectionLost, setConnectionLost] = useState(false);

  const [openedRoot] = useState(() => !window.location.hash);
  const [initialRoute] = useState(() => parseHashRoute(window.location.hash || '#/overview'));
  const [securityGroup, setSecurityGroup] = useState<SecurityGroup>('protection');
  const [activeTab, setActiveTab] = useState<AppTab>(initialRoute.activeTab);
  const [activePluginId, setActivePluginId] = useState<string | null>(initialRoute.activePluginId);
  const [activePluginSection, setActivePluginSection] = useState<PluginSectionId | null>(initialRoute.activePluginSection);
  const [catalogFocusPluginId, setCatalogFocusPluginId] = useState<string | null>(initialRoute.catalogFocusPluginId);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);

  // Modals state
  const [adding, setAdding] = useState<'agent' | 'ssh' | null>(null);
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const addServer = () => setAdding('agent');
  const [installModalServer, setInstallModalServer] = useState<Server | null>(null);
  const [paramsModalServer, setParamsModalServer] = useState<Server | null>(null);
  const [isAddClientOpen, setIsAddClientOpen] = useState(false);
  const [qrModalClientId, setQrModalClientId] = useState<number | null>(null);
  const [qrData, setQrData] = useState<QrCodeData | null>(null);

  // Subscriber modals
  const [isAddSubscriberOpen, setIsAddSubscriberOpen] = useState(false);
  const [editingSubscriber, setEditingSubscriber] = useState<Subscriber | null>(null);
  const [subscriptionModalSubId, setSubscriptionModalSubId] = useState<number | null>(null);
  const [editingServer, setEditingServer] = useState<Server | null>(null);
  const [isAccountOpen, setIsAccountOpen] = useState(false);
  // Гость видит панель, но не меняет её: кнопки и поля внутри <main> блокируются (сервер всё равно отклонит запись)
  const isGuest = user?.role === 'guest';
  const isOperator = user?.role === 'operator';
  const {
    servers,
    setServers,
    selectedServerId,
    setSelectedServerId,
    clients,
    setClients,
    subscribers,
    setSubscribers,
    bridges,
    installedPlugins,
    catalogPlugins,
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
  } = usePanelData({ user, isGuest, initialSelectedServerId: initialRoute.selectedServerId });

  useHashRoute({
    activeTab,
    selectedServerId,
    activePluginId,
    activePluginSection,
    catalogFocusPluginId,
  }, {
    setActiveTab,
    setSelectedServerId,
    setActivePluginId,
    setActivePluginSection,
    setCatalogFocusPluginId,
    resetClients: () => setClients([]),
  });

  // Deep link не обходит гостевое меню: закрытые разделы ядра заменяются общим обзором серверов.
  useEffect(() => {
    if ((isGuest && !guestCanOpenTab(activeTab)) || (isOperator && !operatorCanOpenTab(activeTab, activePluginId))) setActiveTab('servers');
    if (isGuest && activeTab === 'plugin') {
      const plugin = catalogPlugins.find(p => p.id === activePluginId);
      if (plugin && !defaultPluginSection(plugin, true)) setActiveTab('servers');
    }
  }, [isGuest, isOperator, activeTab, activePluginId, catalogPlugins]);

  // Выход, 401 или смена пользователя/роли: закрываем все модальные окна и стираем выбор прежней сессии
  // (QR-коды, открытые карточки клиентов и серверов не должны показаться следующему пользователю вкладки).
  const identity = user ? `${user.id}:${user.role}` : null;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const [navState, setNavState] = useState<{ owner: string; value: NavigationPrefs } | null>(null);
  const navigation = identity && user?.role === 'admin'
    ? (navState?.owner === identity ? navState.value : navigationFor(identity)) : undefined;
  const prevIdentityRef = useRef<string | null>(identity);
  const hadSessionIdentityRef = useRef(Boolean(identity));
  useEffect(() => {
    if (prevIdentityRef.current === identity) return;
    const hadSessionIdentity = hadSessionIdentityRef.current;
    if (identity) hadSessionIdentityRef.current = true;
    prevIdentityRef.current = identity;
    if (!hadSessionIdentity) {
      if (openedRoot && identity && user?.role === 'admin' && window.location.hash === '#/overview') {
        const start = navigationFor(identity).start;
        if (start !== 'overview') {
          window.history.replaceState(null, '', '#/' + start);
          setActiveTab(start);
        }
      }
      return;
    }
    setAdding(null);
    setInventoryRevision(0);
    setInstallModalServer(null);
    setParamsModalServer(null);
    setIsAddClientOpen(false);
    setQrModalClientId(null);
    setQrData(null);
    setIsAddSubscriberOpen(false);
    setEditingSubscriber(null);
    setSubscriptionModalSubId(null);
    setEditingServer(null);
    setIsAccountOpen(false);
    setActivePluginId(null);
    setActivePluginSection(null);
    setCatalogFocusPluginId(null);
    setIsCommandPaletteOpen(false);
    setActiveTab('servers');
    // Все перечисленные выше состояния — стабильные сеттеры useState, зависимостей не требуется
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  const mainRef = useRef<HTMLElement>(null);
  useGuestLock(isGuest, mainRef);

  // Результат проверки применяется отдельно от самой проверки: состояние меняется только в ответе, а не в теле эффекта
  const applySession = useCallback((session: Session) => {
    if (session.kind === 'user') setUser(session.user);
    else if (session.kind === 'anonymous') setUser(null);
    setConnectionLost(session.kind === 'lost');
    setAuthChecking(false);
  }, []);
  const checkAuth = useCallback(() => resolveSession().then(applySession), [applySession]);

  useEffect(() => {
    checkAuth();

    const handleUnauthorized = () => {
      setUser(null);
    };
    window.addEventListener('auth_unauthorized', handleUnauthorized);
    return () => window.removeEventListener('auth_unauthorized', handleUnauthorized);
  }, [checkAuth]);

  useCommandPaletteShortcut(Boolean(user), () => setIsCommandPaletteOpen(true));

  if (authChecking) {
    return (
      <div className="min-h-dvh bg-page flex items-center justify-center text-faint text-sm">
        Загрузка панели...
      </div>
    );
  }

  if (connectionLost) {
    return <ConnectionLost onRetry={checkAuth} onLogout={() => {
      // Сеть недоступна: серверный выход невозможен, но локальный токен можно стереть и вернуться к форме входа
      clearToken();
      setUser(null);
      setConnectionLost(false);
    }} />;
  }

  if (!user) {
    return <LoginView onLoginSuccess={(loggedInUser) => setUser(loggedInUser)} />;
  }

  const selectedServer = servers.find((s) => s.id === selectedServerId) || null;
  const subscriptionModalSub = subscribers.find((s) => s.id === subscriptionModalSubId) || null;
  const installedCatalogPlugins = catalogPlugins.filter((p) =>
    installedPlugins.includes(p.id) && (!isGuest || defaultPluginSection(p, true) !== null));
  const activePlugin = activePluginId && (!isOperator || activePluginId === 'sirena')
    ? installedCatalogPlugins.find((p) => p.id === activePluginId) ?? null
    : null;

  const openPlugin = (pluginId: string, section?: PluginSectionId | null) => {
    if (isOperator && pluginId !== 'sirena') return;
    const target = installedCatalogPlugins.find((p) => p.id === pluginId);
    if (isGuest && !target) return;
    setActivePluginId(pluginId);
    setActivePluginSection(section ?? (target ? defaultPluginSection(target, isGuest) : null));
    setActiveTab('plugin');
  };

  // Новая нода добавляется в панель как чистый сервер с базовым мониторингом; установка протоколов и сервисов — через меню плагинов
  const handleServerAdded = (newServer: Server) => {
    setServers((prev) => [newServer, ...prev]);
    setActiveTab('servers');
    setSelectedServerId(newServer.id);
    toast(`Сервер «${newServer.name}» добавлен. Установить протоколы и сервисы можно через меню плагинов.`, 'success');
  };

  const handleShowQr = async (clientId: number) => {
    // Ответ запроса, начатого под прежним пользователем, не должен открыть QR-код (с приватным ключом) следующему
    const owner = identityRef.current;
    try {
      const data = await api.getClientQr(clientId);
      if (identityRef.current !== owner) return;
      setQrData(data);
      setQrModalClientId(clientId);
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  const handleClientAdded = (newClient: Client) => {
    setClients((prev) => [newClient, ...prev]);
    setServers((prev) =>
      prev.map((s) =>
        s.id === newClient.server_id
          ? { ...s, client_count: (s.client_count || 0) + 1, active_client_count: (s.active_client_count || 0) + 1 }
          : s
      )
    );
    // Конфигурации ещё нет, пока панель владельца не выдала IP клиенту на ноде партнёра (сервер ответил бы 409)
    if (!newClient.pending && !newClient.external && !newClient.partner_id) handleShowQr(newClient.id);
  };

  const handleClientUpdated = (updated: Client) => {
    setClients((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
  };

  const handleClientDeleted = (clientId: number) => {
    setClients((prev) => prev.filter((c) => c.id !== clientId));
    setServers((prev) =>
      prev.map((s) =>
        s.id === selectedServerId
          ? { ...s, client_count: Math.max(0, (s.client_count || 1) - 1) }
          : s
      )
    );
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
      onSelectTab={(tab) => {
        if (tab === 'plugins') setCatalogFocusPluginId(null);
        setActiveTab(tab);
      }}
      onSelectServer={(id) => {
        if (id !== selectedServerId) setClients([]);
        setSelectedServerId(id);
      }}
      onSelectPlugin={(pluginId, section) => openPlugin(pluginId, section)}
      onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
      onAddServer={addServer}
      onAddSubscriber={() => {
        setEditingSubscriber(null);
        setIsAddSubscriberOpen(true);
      }}
      onOpenAccount={() => setIsAccountOpen(true)}
      onLogout={async () => {
        await api.logout();
        setUser(null);
      }}
    >
      {!offline && Object.keys(resourceErrors).length > 0 && (
        <div role="status" className="bg-warn-soft text-warn px-4 py-2 text-xs flex flex-wrap items-center gap-2">
          <span>Не удалось обновить {Object.keys(resourceErrors).map(key => ({
            servers: 'серверы', subscribers: 'подписки', bridges: 'мосты', settings: 'настройки',
            migration: 'перенос', panelIp: 'IP панели', plugins: 'плагины', clients: 'клиенты',
          } as Record<string, string>)[key]).join(', ')}. Данные могут быть устаревшими.</span>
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
          user.role === 'admin' && <OverviewView onBackups={() => setSecurityGroup('backups')} key={`${identity}:${activeTab}`} owner={identity!} servicesOnly={activeTab === 'services'}
            servers={servers} plugins={installedCatalogPlugins} onAddServer={addServer} />
        ) : activeTab === 'providers' ? (
          <ProvidersView />
        ) : activeTab === 'plugins' ? (
          <PluginsView
            key={catalogFocusPluginId ?? 'catalog'}
            readOnly={isGuest || isOperator}
            workspaces={installedCatalogPlugins.filter(p => !isOperator || p.id === 'sirena')}
            initialPluginId={catalogFocusPluginId}
            onOpenPlugin={(pluginId) => openPlugin(pluginId)}
            onChanged={() => loadData()}
          />
        ) : activeTab === 'plugin' ? (
          activePlugin ? (
            <PluginWorkspaceView
              key={activePlugin.id}
              plugin={activePlugin}
              role={user.role}
              activeSection={activePluginSection ?? defaultPluginSection(activePlugin, isGuest) ?? 'instances'}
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
              onOpenServer={(id) => {
                if (id !== selectedServerId) setClients([]);
                setSelectedServerId(id);
                setActiveTab('servers');
              }}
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
              onSubscriberUpdated={(updated) => {
                setSubscribers((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
              }}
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
          isGuest || isOperator ? null : <OperationsView servers={servers} />
        ) : activeTab === 'events' ? (
          <EventsView />
        ) : activeTab === 'uptime' ? (
          <UptimeView servers={servers} readOnly={isGuest || isOperator} />
        ) : activeTab === 'security' ? (
          /* Security: HTTPS & Fail2ban Tab */
          <SecurityView group={securityGroup} onGroup={setSecurityGroup}
            owner={identity!}
            navigation={navigation}
            onNavigationChange={value => {
              setNavState({ owner: identity!, value });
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
          <ServersView
            key={`${identity}:${inventoryRevision}`}
            inventoryEnabled={user.role === 'admin'}
            showList={inventoryRevision > 0}
            onAddServer={addServer}
            owner={identity!}
            readOnly={isGuest}
            operator={isOperator}
            installedPlugins={installedPlugins}
            catalogPlugins={installedCatalogPlugins}
            servers={servers}
            bridges={bridges}
            subscribers={subscribers}
            clients={clients}
            selectedServerId={selectedServerId}
            onSelectServer={(id) => {
              if (id !== selectedServerId) setClients([]);
              setSelectedServerId(id);
            }}
            onInstallServer={(s) => setInstallModalServer(s)}
            onEditParams={(s) => setParamsModalServer(s)}
            onServerDeleted={handleServerDeleted}
            onEditServer={(s) => setEditingServer(s)}
            onServerChanged={loadData}
            onAddClient={() => setIsAddClientOpen(true)}
            onShowQr={handleShowQr}
            onClientUpdated={handleClientUpdated}
            onClientDeleted={handleClientDeleted}
            onOpenBridges={() => {
              const { id } = bridgeProvider(installedPlugins);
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
          onSelectServer={(id) => {
            if (id !== selectedServerId) setClients([]);
            setSelectedServerId(id);
            setActiveTab('servers');
          }}
          onSelectTab={(tab) => {
            if (tab === 'plugins') setCatalogFocusPluginId(null);
            setActiveTab(tab);
          }}
          onSelectPlugin={(pluginId) => openPlugin(pluginId)}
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

      <InstallLogsModal
        isOpen={!!installModalServer}
        server={installModalServer}
        onClose={() => setInstallModalServer(null)}
        onFinished={loadData}
      />

      <ProtocolParams
        server={paramsModalServer}
        onClose={() => setParamsModalServer(null)}
        onUpdated={handleServerUpdated}
      />

      <AddClientModal
        isOpen={isAddClientOpen}
        serverId={selectedServerId}
        serverName={selectedServer?.name || ''}
        protocol={selectedServer?.protocol}
        onClose={() => setIsAddClientOpen(false)}
        onClientAdded={handleClientAdded}
      />

      <AddSubscriberModal
        isOpen={isAddSubscriberOpen}
        servers={servers}
        editingSubscriber={editingSubscriber}
        onClose={() => setIsAddSubscriberOpen(false)}
        onSaved={() => loadData()}
      />

      <SubscriptionModal
        isOpen={!!subscriptionModalSub}
        subscriber={subscriptionModalSub}
        publicUrl={subscriptionBase}
        onClose={() => setSubscriptionModalSubId(null)}
        onTokenReset={(updated) => {
          setSubscribers((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        }}
      />

      <AccountModal
        isOpen={isAccountOpen}
        user={user}
        onClose={() => setIsAccountOpen(false)}
        onUsernameChanged={(updated) => setUser(updated)}
      />

      <QrCodeModal
        isOpen={!!qrModalClientId}
        clientId={qrModalClientId}
        qrData={qrData}
        onClose={() => {
          setQrModalClientId(null);
          setQrData(null);
        }}
      />
    </Navbar>
  );
};

export default App;
