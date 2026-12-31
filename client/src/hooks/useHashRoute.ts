import { useEffect, useRef } from 'react';
import type { AppTab, SecurityGroup } from '../navigation';
import type { PluginSectionId } from '../plugins/menu';
import { DEFAULT_ROUTE, hashForRoute, parseHashRoute, type AppRouteState } from '../routing';

interface HashRouteActions {
  canOpen?: (tab: AppTab, pluginId: string | null) => boolean;
  setSecurityGroup?: (group: SecurityGroup) => void;
  setPluginServerId?: (id?: number) => void;
  setActiveTab: (tab: AppTab) => void;
  setSelectedServerId: (id: number | null) => void;
  setActivePluginId: (id: string | null) => void;
  setActivePluginSection: (section: PluginSectionId | null) => void;
  setCatalogFocusPluginId: (id: string | null) => void;
}

function allowedRoute(route: AppRouteState, { canOpen }: HashRouteActions): AppRouteState {
  return canOpen && !canOpen(route.activeTab, route.activePluginId) ? DEFAULT_ROUTE : route;
}

/**
 * Двусторонняя синхронизация состояния раздела с location.hash.
 * Hash не уходит на сервер: в адрес попадают только раздел, числовой id ноды и публичные id плагина/подвкладки.
 */
export function useHashRoute(state: AppRouteState, actions: HashRouteActions): AppTab {
  const visible = allowedRoute(state, actions);
  const target = hashForRoute(visible);
  const actionsRef = useRef(actions);
  const initialState = useRef(visible);
  const skipFirstWriteRef = useRef(true);

  useEffect(() => {
    actionsRef.current = actions;
  });

  useEffect(() => {
    const applyHashRoute = () => {
      const route = allowedRoute(parseHashRoute(window.location.hash), actionsRef.current);
      actionsRef.current.setActiveTab(route.activeTab);
      actionsRef.current.setPluginServerId?.(route.pluginServerId);
      if (route.activeTab === 'security') actionsRef.current.setSecurityGroup?.(route.securityGroup ?? 'protection');
      actionsRef.current.setSelectedServerId(route.selectedServerId);
      actionsRef.current.setActivePluginId(route.activePluginId);
      actionsRef.current.setActivePluginSection(route.activePluginSection);
      actionsRef.current.setCatalogFocusPluginId(route.catalogFocusPluginId);

      // Неканоничный или повреждённый hash исправляем без добавления лишней записи в историю.
      const canonical = hashForRoute(route);
      if (window.location.hash !== canonical) {
        window.history.replaceState(null, '', canonical);
      }
    };

    if (window.location.hash) applyHashRoute();
    else window.history.replaceState(null, '', hashForRoute(initialState.current));
    window.addEventListener('hashchange', applyHashRoute);
    return () => window.removeEventListener('hashchange', applyHashRoute);
  }, []);

  useEffect(() => {
    // Первый прогон уже выполнен слушателем выше: пропускаем его, чтобы не перезаписать deep link
    // состоянием, которое React ещё не успел обновить после начального применения hash.
    if (skipFirstWriteRef.current) {
      skipFirstWriteRef.current = false;
      return;
    }
    if (window.location.hash === target) return;
    window.location.hash = target;
  }, [target]);

  return visible.activeTab;
}
