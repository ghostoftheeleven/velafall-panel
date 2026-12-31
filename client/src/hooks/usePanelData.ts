import { clearClientModule, syncClientModule } from '../plugins/modules';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLiveUpdates } from '../live';
import type { AdminUser, Bridge, MigrationStatus, PluginsOverview, Server, Subscriber } from '../types';
import { mergeResourceErrors, readPanelResources, type PanelDataResourceErrors } from './panelResources';

const emptyPlugins: PluginsOverview = { installed_ids: [], catalog: [], repos: [] };

interface RefreshQueue {
  identity: string;
  inFlight: Promise<void> | null;
  pending: Set<string> | 'full' | null;
}

interface UsePanelDataOptions {
  user: AdminUser | null;
  withNetwork?: boolean;
  initialSelectedServerId?: number | null;
}

export function usePanelData({ user, initialSelectedServerId = null, withNetwork = true }: UsePanelDataOptions) {
  const [servers, setServers] = useState<Server[]>([]);
  const [selectedServerId, setSelectedServerId] = useState<number | null>(initialSelectedServerId);
  const [subscribers, setSubscribers] = useState<Subscriber[]>([]);
  const [bridges, setBridges] = useState<Bridge[]>([]);
  const [plugins, setPlugins] = useState(emptyPlugins);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [resourceErrors, setResourceErrors] = useState<PanelDataResourceErrors>({});
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [subscriptionUrl, setSubscriptionUrl] = useState<string | null>(null);
  const [panelIpChange, setPanelIpChange] = useState<{ known: string | null; detected: string | null } | null>(null);
  const [migrationState, setMigrationState] = useState<MigrationStatus['state']>('idle');

  const identity = user ? user.id + ':' + user.role : null;
  const admin = user?.role !== 'guest' && user?.role !== 'operator';
  const previousIdentity = useRef(identity);
  const active = useRef<RefreshQueue | null>(null);

  useLayoutEffect(() => {
    const previous = previousIdentity.current;
    previousIdentity.current = identity;
    active.current = identity ? { identity, inFlight: null, pending: null } : null;
    // До первого ответа /auth/me сохраняем маршрут. При выходе или смене роли очищаем данные до отрисовки.
    if (previous !== null && previous !== identity) {
      setServers([]);
      setSelectedServerId(null);
      setSubscribers([]);
      setBridges([]);
      setPlugins(emptyPlugins);
      setPublicUrl(null);
      setSubscriptionUrl(null);
      setPanelIpChange(null);
      setMigrationState('idle');
      setLoading(true);
      setOffline(false);
      setResourceErrors({});
    }
    return () => { active.current = null; clearClientModule(); };
  }, [identity]);

  const wantsNetwork = useRef(withNetwork);
  useLayoutEffect(() => { wantsNetwork.current = withNetwork; }, [withNetwork]);

  const loadData = useCallback(async function loadData(scopes?: ReadonlySet<string>): Promise<void> {
    const queue = active.current;
    if (!queue || queue.identity !== identity) return;
    if (queue.inFlight) {
      if (!scopes) queue.pending = 'full';
      else if (queue.pending !== 'full') queue.pending = new Set([...(queue.pending ?? []), ...scopes]);
      // Операция, заставшая фоновое чтение, ждёт и объединённый запрос со своими изменениями.
      const current = queue.inFlight;
      await current;
      if (queue === active.current) await queue.inFlight;
      return;
    }
    queue.inFlight = readPanelResources(admin, scopes, wantsNetwork.current).then(async result => {
      if (queue !== active.current) return;
      const { plugins, migration, panelIp, servers, settings, errors, requested } = result;
      let { subscribers, bridges } = result;
      if (plugins) {
        try {
          const change = await syncClientModule(plugins.module, () => queue === active.current);
          if (queue !== active.current) return;
          if (change === 'loaded' && wantsNetwork.current) {
            // The first request had no module API yet. Do not wait for the next polling interval.
            const extra = await readPanelResources(admin, new Set(['subscribers','bridges']), true);
            if (queue !== active.current) return;
            subscribers = extra.subscribers;
            bridges = extra.bridges;
            for (const key of extra.requested) {
              if (!requested.includes(key)) requested.push(key);
              if (extra.errors[key]) errors[key] = extra.errors[key];
              else delete errors[key];
            }
          } else if (change === 'cleared') {
            subscribers = [];
            bridges = [];
            requested.push('subscribers','bridges');
            delete errors.subscribers;
            delete errors.bridges;
          }
          setPlugins(plugins);
        } catch (error) {
          if (queue !== active.current) return;
          setPlugins(plugins);
          errors.plugins = error instanceof Error ? error.message : 'Не удалось загрузить интерфейс плагина';
        }
      }
      if (migration) setMigrationState(migration.state);
      if (panelIp) setPanelIpChange(panelIp.changed ? { known: panelIp.known, detected: panelIp.detected } : null);
      if (servers) {
        setServers(servers);
        setSelectedServerId(current => current !== null && servers.some(s => s.id === current) ? current : null);
      }
      if (wantsNetwork.current && subscribers) setSubscribers(subscribers);
      if (wantsNetwork.current && bridges) setBridges(bridges);
      if (settings) {
        setPublicUrl(settings.public_url || null);
        setSubscriptionUrl(settings.subscription_url || null);
      }
      setResourceErrors(current => mergeResourceErrors(current, result));
      const failures = Object.keys(errors).length;
      if (failures) console.error('Ошибка частичной загрузки данных:', errors);
      if (failures < requested.length) setOffline(false);
      else if (result.full && failures) setOffline(true);
    }).catch(error => {
      if (queue === active.current) {
        console.error('Ошибка загрузки данных:', error);
        setOffline(true);
      }
    }).finally(() => {
      // Старый ответ не завершает опрос новой сессии и не забирает её очередь.
      if (queue === active.current) {
        queue.inFlight = null;
        setLoading(false);
        const queued = queue.pending;
        queue.pending = null;
        if (queued) void loadData(queued === 'full' ? undefined : queued);
      }
    });
    return queue.inFlight;
  }, [admin, identity]);

  useEffect(() => { void loadData(); }, [loadData]);
  const previousNetwork = useRef(withNetwork);
  useEffect(() => {
    if (withNetwork && !previousNetwork.current) void loadData(new Set(['subscribers', 'bridges']));
    if (!withNetwork && previousNetwork.current) {
      setSubscribers([]);
      setBridges([]);
      setResourceErrors(({ subscribers: _subscribers, bridges: _bridges, ...rest }) => rest);
    }
    previousNetwork.current = withNetwork;
  }, [withNetwork, loadData]);

  const refresh = useCallback((scopes?: string[]) => {
    if (!document.hidden) void loadData(scopes?.length ? new Set(scopes) : undefined);
  }, [loadData]);
  const live = useLiveUpdates(Boolean(user) && user?.role !== 'guest', refresh);

  useEffect(() => {
    if (!identity) return;
    const reload = () => refresh();
    window.addEventListener('online', reload);
    const timer = setInterval(reload, live ? 60_000 : 15_000);
    return () => {
      window.removeEventListener('online', reload);
      clearInterval(timer);
    };
  }, [identity, live, refresh]);

  return {
    servers, setServers, selectedServerId, setSelectedServerId,
    subscribers, setSubscribers, bridges, plugins,
    loading, offline, resourceErrors, publicUrl, setPublicUrl, setSubscriptionUrl,
    subscriptionBase: subscriptionUrl || publicUrl, panelIpChange, migrationState,
    live, loadData, refresh,
  };
}
