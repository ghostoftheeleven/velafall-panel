import { profile } from '#profile/index';
import React, { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Building2, Globe2, Map as MapIcon, LayoutGrid, ArrowRight, ArrowLeft, RefreshCw, CheckSquare, BarChart2 } from 'lucide-react';
import { useServerInventory } from '../hooks/useServerInventory';
import { useMetricTime } from '../hooks/useMetricTime';
import { useStoredChoice } from '../hooks/usePreference';
import { useServerReboot } from '../hooks/useServerReboot';
import { useBulkServers } from './useBulkServers';
import { ServerAgent } from './HostMonitor';
import { BulkToolbar } from './servers/BulkToolbar';
import { buildServerList, metricTone, withAgentStatus } from './servers/serverList';
import { ServerFilters } from './servers/ServerFilters';
import { useServerFilters } from './servers/useServerFilters';
import { ServerRow } from './servers/ServerRow';
import { ServerServices } from './ServerServices';
import type { Bridge, Server, Subscriber, CatalogPluginItem } from '../types';
import { nodeKey, type Selection } from '../topology/model';
import { TopologyMap } from './TopologyMap';
import { NodeDetails } from './NodeDetails';
import { NodeResources } from './NodeResources';
import { ServerMetricsCompareModal } from './ServerMetricsCompareModal';
import { NetworkOverview } from './NetworkOverview';
import { BridgeInspector, CountryInspector } from './TopologyInspectors';
import { ProbesCard } from '#profile/views';
import { PluginWidgetsRow } from './PluginWidgetsRow';
import { NodeCountry } from './NodeCountry';
import { SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL, serverIndicator, freshMetrics, fleetLoad } from '../serverHealth';

const TopologyGlobe = lazy(() => import('./TopologyGlobe').then(({ TopologyGlobe }) => ({ default: TopologyGlobe })));
// Город тянет Three.js — грузится отдельным чанком, только когда выбран этот вид
const TopologyCity = lazy(() => import('./TopologyCity').then(({ TopologyCity }) => ({ default: TopologyCity })));
type ViewMode = 'overview' | 'map' | 'globe' | 'city';

interface ServersViewProps {
  plugins?: CatalogPluginItem[];
  onMapVisible?: (visible: boolean) => void;
  owner?: string;
  inventoryEnabled?: boolean;
  showList?: boolean;
  onAddServer?: () => void;
  readOnly?: boolean;
  /** Оператор: чтение нод, без bulk-операций и перезагрузки ОС (POST /api/servers/bulk и /reboot закрыты на сервере) */
  operator?: boolean;
  servers: Server[];
  bridges: Bridge[];
  subscribers: Subscriber[];
  selectedServerId: number | null;
  onSelectServer: (id: number | null) => void;
  onServerDeleted: (id: number) => void;
  onEditServer: (server: Server) => void;
  onServerChanged: () => void;
  onOpenBridges: () => void;
}

const statusDot = (server: Server): string => SERVER_INDICATOR_DOT[serverIndicator(server)];
const statusLabel = (server: Server): string => SERVER_INDICATOR_LABEL[serverIndicator(server)];

export const ServersView: React.FC<ServersViewProps> = (props) => {
  const { bridges, subscribers, selectedServerId, onSelectServer: selectServer, onServerChanged } = props;
  const network = !!profile.extensionFor && (!props.plugins || props.plugins.some(p => profile.extensionFor?.(p.id)));
  const canManage = !props.readOnly && !props.operator;
  const bulk = useBulkServers(onServerChanged);
  const { bulkMode, selectedIds, bulkBusy, toggleSelect } = bulk;
  const inventory = useServerInventory(props.servers, !!props.inventoryEnabled && canManage);
  const servers = props.servers.map(s => withAgentStatus(s, inventory.byServer.get(s.id)));
  const [mode, changeMode] = useStoredChoice<ViewMode>('dementia.servers.view.v2',
    ['overview', 'map', 'globe', 'city'], props.showList || !servers.length ? 'overview' : undefined);
  const onMapVisible = props.onMapVisible;
  useEffect(() => {
    onMapVisible?.(mode !== 'overview' && selectedServerId == null);
    return () => onMapVisible?.(false);
  }, [mode, selectedServerId, onMapVisible]);
  const { refresh } = inventory;
  const changed = useCallback(() => { refresh(); onServerChanged(); }, [refresh, onServerChanged]);
  const agentCard = (server: Server) => {
    const host = inventory.byServer.get(server.id);
    return host && <div className="mx-4 border-t border-line">
      <ServerAgent key={host.id} {...inventory} host={host} linked serverName={server.name} onChanged={onServerChanged} />
    </div>;
  };
  const [selection, setSelection] = useState<Selection | null>(null);
  const filters = useServerFilters(props.owner);
  const now = useMetricTime();
  const { rebooting, reboot } = useServerReboot();
  const [metricsCompareOpen, setMetricsCompareOpen] = useState(false);
  const inspectorRef = useRef<HTMLDivElement>(null);

  // Запоминаем положение до замены длинного списка более короткой карточкой.
  const listTop = useRef<number | null>(null);
  const onSelectServer = useCallback((id: number | null) => {
    if (selectedServerId === null && id !== null) listTop.current = window.scrollY;
    selectServer(id);
  }, [selectedServerId, selectServer]);

  useLayoutEffect(() => {
    if (!window.matchMedia('(max-width: 1023px)').matches) return;
    const top = selectedServerId === null ? listTop.current : 0;
    if (top !== null) window.scrollTo({ top, behavior: 'instant' });
  }, [selectedServerId]);

  // Esc снимает выделение на карте, пока не открыто модальное окно
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"]')) setSelection(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const activeServer = selectedServerId !== null ? servers.find((s) => s.id === selectedServerId) ?? null : null;
  const localServers = servers.filter((server) => server.remote_panel_id === null);
  const canCompareMetrics = canManage && localServers.length >= 2;
  const compareModal = metricsCompareOpen && canCompareMetrics && (
    <ServerMetricsCompareModal servers={localServers} onClose={() => setMetricsCompareOpen(false)} />
  );
  const compareButton = canCompareMetrics ? (
    <button
      type="button"
      onClick={() => setMetricsCompareOpen(true)}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-card border border-line text-xs text-muted hover:text-ink transition"
    >
      <BarChart2 className="w-3.5 h-3.5" />
      <span>Сравнить</span>
    </button>
  ) : null;

  // Мобильные чипы подвкладок («Обзор» + каждый сервер)
  const mobileSubtabs = (
    <div
      data-guest-ok
      role="tablist"
      aria-label="Переключение серверов"
      className="lg:hidden flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeServer === null}
        onClick={() => onSelectServer(null)}
        className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
          activeServer === null
            ? 'bg-brand-soft border-brand/40 text-brand'
            : 'bg-card border-line text-muted hover:text-ink'
        }`}
      >
        Обзор
      </button>
      {servers.map((s) => {
        const isCurrent = activeServer?.id === s.id;
        return (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-label={`${s.name}: ${statusLabel(s)}`}
            aria-selected={isCurrent}
            onClick={() => onSelectServer(s.id)}
            className={`shrink-0 flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs border transition ${
              isCurrent
                ? 'bg-brand-soft border-brand/40 text-brand font-medium'
                : 'bg-card border-line text-muted hover:text-ink'
            }`}
          >
            <span aria-hidden="true" title={statusLabel(s)} className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDot(s)}`} />
            <span className="max-w-36 truncate">{s.name}</span>
          </button>
        );
      })}
    </div>
  );

  function renderDetails(server: Server, inInspector: boolean) {
    const deleted = (id: number) => {
      if (inInspector) setSelection(null);
      else onSelectServer(null);
      props.onServerDeleted(id);
    };
    return <>
      <NodeDetails key={server.id} server={server} showResources={inInspector} showServices={inInspector}
        canManageServer={canManage} canReboot={canManage} canSyncServer={props.operator} canEditTags={props.operator}
        onServerDeleted={deleted} onEditServer={props.onEditServer} onServerChanged={changed} />
      {agentCard(server)}
    </>;
  }

  if (activeServer) {
    const hasLocalResources = activeServer.remote_panel_id === null;
    const activeBadges = activeServer.plugin_badges ?? [];
    return (
      <div className="space-y-4">
        {mobileSubtabs}

        <div className="hidden lg:flex items-center justify-between gap-3">
          <button
            type="button"
            data-guest-ok
            onClick={() => onSelectServer(null)}
            className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Ко всем серверам</span>
          </button>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Левая колонка: управление сервером и статистика ресурсов */}
          <div className="xl:col-span-8 space-y-4">
            <div className="bg-card border border-line rounded-2xl p-4 sm:p-5">
              {renderDetails(activeServer, false)}
            </div>

            {hasLocalResources && (
              <div className="bg-card border border-line rounded-2xl p-4 sm:p-5">
                <NodeResources key={`res-${activeServer.id}`} server={activeServer} />
              </div>
            )}
          </div>

          {/* Правая колонка: расположение и сводка установленных сервисов */}
          <div className="xl:col-span-4 space-y-4">
            <div className="bg-card border border-line rounded-2xl p-4 sm:p-5 space-y-3">
              <h3 className="text-xs font-medium text-muted">Расположение и сервисы</h3>
              <NodeCountry key={`country-${activeServer.id}`} server={activeServer} readOnly={!canManage} onChanged={props.onServerChanged} />
              <div className="pt-2 border-t border-line/70 space-y-2 text-xs">
                <div className="text-muted">Установленные сервисы</div>
                {canManage && props.plugins ? <ServerServices key={activeServer.id} id={activeServer.id} plugins={props.plugins} /> : activeBadges.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {activeBadges.map((badge) => (
                      <span key={badge} className="px-2.5 py-1 rounded-full bg-soft border border-line text-ink font-medium">
                        {badge}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-faint">На этом сервере сервисы плагинов пока не развёрнуты.</p>
                )}
                {!props.plugins && <p className="text-faint">
                  Установка и настройка сервисов выполняется в разделах соответствующих плагинов в боковом меню.
                </p>}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const toggle = (
    <div className="grid grid-cols-4 rounded-lg bg-paper border border-line p-0.5 w-full sm:w-auto" role="group" aria-label="Режим раздела" data-guest-ok>
      {(
        [
          ['overview', 'Список', LayoutGrid],
          ['map', 'Карта', MapIcon],
          ['globe', 'Глобус', Globe2],
          ['city', 'Город', Building2],
        ] as const
      ).map(([id, label, Icon]) => (
        <button
          key={id}
          type="button"
          onClick={() => changeMode(id)}
          aria-pressed={mode === id}
          className={`flex items-center justify-center gap-1.5 sm:px-3 min-h-10 rounded-md text-xs font-medium transition ${
            mode === id ? 'bg-brand-soft text-brand' : 'text-muted hover:text-ink'
          }`}
        >
          <Icon className="hidden sm:block w-3.5 h-3.5" />
          {label}
        </button>
      ))}
    </div>
  );

  const offline = servers.filter((s) => serverIndicator(s) === 'bad');
  const outage = offline.length > 0 && (
    <button type="button" data-guest-ok disabled={bulkBusy}
      className="flex items-center justify-between w-full rounded-lg bg-bad-soft text-bad text-sm font-medium gap-3 p-3 text-left hover:underline"
      onClick={() => {
        if (offline.length === 1) return onSelectServer(offline[0].id);
        filters.reset('bad');
        changeMode('overview');
      }}>
      <span className="wrap-anywhere">Нет связи: {offline.length === 1 ? offline[0].name : offline.length}</span>
      <ArrowRight size={16} className="shrink-0" />
    </button>
  );

  if (mode === 'overview') {
    const { online: onlineCount, cpu: avgCpu, ram: avgRam, cpuCount, ramCount } = fleetLoad(servers, now);
    const warningCount = servers.filter((s) => serverIndicator(s) === 'warn').length;
    const maxDiskServer = servers.reduce<Server | null>((best, s) => {
      const pct = freshMetrics(s, now)?.disk_percent;
      if (pct === null || pct === undefined) return best;
      const bestPct = best?.metrics?.disk_percent ?? -1;
      return pct > bestPct ? s : best;
    }, null);

    const standalone = bulkMode ? [] : inventory.standalone;
    const total = standalone.length + servers.length;
    const online = onlineCount + standalone.filter(h => h.online).length;
    const list = buildServerList(servers, standalone, inventory.byServer, filters);
    const { cards } = list;
    return (
      <div className="space-y-3 sm:space-y-4">
        {outage}

        <div className="flex items-center justify-between gap-2 flex-wrap">
          {toggle}
          <div role="group" aria-label="Действия со списком серверов" className="flex items-center gap-2 flex-wrap">
            {props.inventoryEnabled && <button type="button" className="grid place-items-center min-h-10 min-w-10 text-muted hover:text-brand"
              aria-label="Обновить мониторинг" onClick={changed}><RefreshCw size={16} /></button>}
            {canManage && inventory.entries.some(h => h.kind === 'agent') &&
              <a className="inline-flex items-center min-h-10 rounded-lg btn-press border border-line px-3 text-xs" href="#/operations">Задания агентов</a>}
            {compareButton}
            {canManage && servers.length > 0 && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={bulk.toggleMode}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border transition disabled:opacity-40 ${
                  bulkMode ? 'bg-brand text-on-accent border-brand font-semibold' : 'bg-card border-line text-muted hover:text-ink'
                }`}
              >
                <CheckSquare className="w-3.5 h-3.5" />
                <span>{bulkMode ? 'Готово' : 'Выбрать'}</span>
              </button>
            )}
          </div>
        </div>

        {bulkMode && canManage && <BulkToolbar network={network} bulk={bulk} servers={servers} cards={cards} />}
        <ServerFilters filters={filters} list={list} total={total} showFavorites={!!props.owner && servers.length > 0}>
          {mobileSubtabs}
        </ServerFilters>

        <div className="flex flex-wrap gap-x-5 gap-y-2 border-y border-line py-3 text-xs text-muted">
          <span>Вся сеть: доступны <strong className="font-mono text-ink">{online}/{total}</strong></span>
          {warningCount > 0 && <span className="text-warn">Мало места: {warningCount}</span>}
          {avgCpu != null && <span>Средний ЦП <strong className={metricTone(avgCpu).text}>{avgCpu}%</strong> ({cpuCount} из {servers.length})</span>}
          {avgRam != null && <span>Средняя ОЗУ <strong className={metricTone(avgRam).text}>{avgRam}%</strong> ({ramCount} из {servers.length})</span>}
          {maxDiskServer && <span className="wrap-anywhere">Диск (макс.) {Math.round(maxDiskServer.metrics!.disk_percent!)}% на {maxDiskServer.name}</span>}
          {!standalone.length && avgCpu == null && avgRam == null && !maxDiskServer && <span>Нет свежих замеров</span>}
        </div>

        {canManage && <PluginWidgetsRow />}

        {/* Карточки серверов */}
        {inventory.error && <p role="alert" className="text-sm text-warn">{inventory.error}</p>}
        {inventory.loading && <p role="status" className="text-sm text-muted">Обновляем метрики…</p>}
        {cards.length > 0 ? (
          <div className="fleet-list" role="list" aria-label="Список серверов">
            {cards.map(card => 'hostname' in card ? (
              <div key={'host-' + card.id} role="listitem" aria-label={'Сервер ' + card.name}
                className="bg-card border border-line rounded-xl px-4 min-w-0">
                <ServerAgent {...inventory} host={card} onChanged={onServerChanged} />
              </div>
            ) : (
              <ServerRow key={card.id} server={card} now={now} canManage={canManage}
                hasAgent={inventory.byServer.has(card.id)}
                selected={bulkMode ? selectedIds.has(card.id) : undefined} bulkBusy={bulkBusy}
                isRebooting={rebooting.includes(card.id)} reboot={reboot} onChanged={changed}
                favorite={props.owner ? filters.favoriteIds.has(card.id) : undefined} onFavorite={filters.toggleFavorite}
                onSelect={bulkMode ? toggleSelect : onSelectServer}>
                {!bulkMode && agentCard(card)}
              </ServerRow>
            ))}
          </div>
        ) : total > 0 ? (
          <div className="bg-card border border-line rounded-2xl p-8 text-center space-y-3">
            <p className="text-sm text-ink">Ничего не найдено</p>
            <p className="text-xs text-muted">Измените поисковый запрос или выберите другой статус.</p>
            <button
              type="button"
              data-guest-ok onClick={() => filters.reset()}
              className="px-4 py-2 rounded-lg bg-soft hover:bg-soft-2 border border-line text-xs font-medium text-ink transition"
            >
              Сбросить фильтр
            </button>
          </div>
        ) : !inventory.loading && props.inventoryEnabled && <button className="control-field" onClick={props.onAddServer}>Добавить первый сервер</button>}

        {network && ProbesCard && <ProbesCard readOnly={!canManage} onChanged={props.onServerChanged} />}
        {compareModal}
      </div>
    );
  }

  // Карта, глобус и город используют один инспектор.
  const valid =
    selection &&
    (selection.kind === 'server'
      ? servers.some((s) => s.id === selection.id)
      : selection.kind === 'bridge'
        ? bridges.some((b) => b.id === selection.id)
        : true)
      ? selection
      : null;

  const selectOnMap = (next: Selection | null) => {
    setSelection(next);
    if (next && window.matchMedia('(max-width: 1023px)').matches) {
      requestAnimationFrame(() => inspectorRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' }));
    }
  };

  const topology = { servers, bridges, subscribers, selected: valid, onSelect: selectOnMap };
  const mapSelectedServer = valid?.kind === 'server' ? servers.find((s) => s.id === valid.id) ?? null : null;

  return (
    <div className="space-y-3">
      {outage}
      {mobileSubtabs}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        {toggle}
        {compareButton}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_420px] gap-4 items-start">
        {mode === 'map' ? (
          <TopologyMap {...topology}
            className="h-[58dvh] min-h-[380px] lg:h-[calc(100dvh-8.5rem)] lg:min-h-[520px] rounded-2xl border border-line bg-paper"
          />
        ) : (
          <Suspense fallback={<p className="rounded-2xl border border-line bg-card p-5 text-xs text-muted">
            Загружается {mode === 'city' ? 'город' : 'глобус'}…
          </p>}>
            {mode === 'city' ? <TopologyCity {...topology} onOpenMap={() => changeMode('map')} /> : <TopologyGlobe {...topology} />}
          </Suspense>
        )}

        <div
          ref={inspectorRef}
          className="lg:h-[calc(100dvh-8.5rem)] lg:min-h-[520px] lg:overflow-y-auto rounded-2xl border border-line bg-card p-5 space-y-4 scroll-mt-20"
          aria-live="polite"
          data-testid="inspector"
        >
          {valid?.kind === 'server' && mapSelectedServer ? (
            <>
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-line">
                <button
                  type="button"
                  data-guest-ok
                  onClick={() => onSelectServer(mapSelectedServer.id)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-ink hover:underline"
                >
                  <span>Открыть страницу сервера</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-guest-ok
                  onClick={() => setSelection(null)}
                  className="text-xs text-faint hover:text-ink transition shrink-0"
                  data-key={nodeKey(valid.kind, valid.id)}
                >
                  ← Сводка
                </button>
              </div>
              {renderDetails(mapSelectedServer, true)}
            </>
          ) : valid?.kind === 'bridge' ? (
            <BridgeInspector bridge={bridges.find((b) => b.id === valid.id)!} servers={servers} onOpenBridges={props.onOpenBridges} />
          ) : valid?.kind === 'country' ? (
            <CountryInspector code={String(valid.id)} servers={servers} bridges={bridges} subscribers={subscribers} />
          ) : (
            <>
              <NetworkOverview network={network} servers={servers} bridges={bridges} onSelect={selectOnMap} />
              {network && ProbesCard && <ProbesCard readOnly={!canManage} onChanged={props.onServerChanged} />}
            </>
          )}
          {valid && valid.kind !== 'server' && (
            <button
              type="button"
              data-guest-ok
              onClick={() => setSelection(null)}
              className="text-xs text-muted hover:text-ink transition"
              data-key={nodeKey(valid.kind, valid.id)}
            >
              ← К сводке сети
            </button>
          )}
        </div>
      </div>
      {compareModal}
    </div>
  );
};
