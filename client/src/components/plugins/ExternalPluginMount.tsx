import { MonitorEditor, type MonitorDraft } from '../uptime/MonitorEditor';
import { useEffect, useRef, useState } from 'react';
import type { Server } from '../../types';
import type { PluginSectionId } from '../../plugins/menu';
import type { PluginWorkspaceViewProps } from '../PluginWorkspaceView';
import { useFeedback, type Feedback } from '../ui/feedback-context';
import { pluginApiFetch } from '../plugin-runtime-client';

interface Props extends Pick<PluginWorkspaceViewProps,
  'plugin' | 'role' | 'focusServerId' | 'servers' | 'onOpenServer' | 'onInstallServer' | 'onEditParams' | 'onChanged'> {
  readOnly: boolean;
  section: PluginSectionId;
  sectionParent: PluginSectionId;
  onNavigateSection: (section: PluginSectionId) => void;
}

/** Данные панели меняются независимо от жизненного цикла внешнего модуля. */
export function ExternalPluginMount(props: Props) {
  const { plugin, role, readOnly, section, sectionParent } = props;
  // Новая версия в каталоге не меняет открытый модуль до её установки.
  const version = plugin.installed_version || plugin.version;
  const focused = props.focusServerId;
  const missing = focused !== undefined && !props.servers.some(s => s.id === focused);
  const [monitor, setMonitor] = useState<MonitorDraft | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const feedback = useFeedback();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef({ props, feedback });
  useEffect(() => { latest.current = { props, feedback }; });

  useEffect(() => {
    const el = hostRef.current;
    if (!el || missing) return;
    let disposed = false;
    let unmount: (() => void) | undefined;
    setLoading(true);
    setError(null);

    const id = encodeURIComponent(plugin.id);
    const url = `/plugin-assets/${id}/client.mjs?v=${encodeURIComponent(version)}`;
    const notifications: Feedback = {
      toast: (...args) => latest.current.feedback.toast(...args),
      confirm: (...args) => latest.current.feedback.confirm(...args),
      alert: (...args) => latest.current.feedback.alert(...args),
    };

    import(/* @vite-ignore */ url)
      .then((mod: { mount?: (container: HTMLElement, ctx: Record<string, unknown>) => (() => void) | void }) => {
        if (disposed || !hostRef.current) return;
        if (typeof mod.mount !== 'function') {
          throw new Error('Клиентский модуль плагина не экспортирует функцию mount(container, ctx)');
        }
        const cleanup = mod.mount(el, {
          pluginId: plugin.id, role, version, readOnly, section, sectionParent, focusServerId: focused,
          apiBase: `/api/p/${id}`, apiFetch: pluginApiFetch,
          // SDK сохраняет снимок при открытии. Последующие данные доступны через getServers.
          servers: latest.current.props.servers,
          getServers: () => latest.current.props.servers,
          ...notifications,
          ...(!readOnly && role === 'admin' && {
            onMonitorSite(serverId: number, domain: string, port = 443) {
              if (disposed || !latest.current.props.servers.some(s => s.id === serverId && !s.remote_panel_id) ||
                typeof domain !== 'string' || domain.length > 253 || !/^[a-z0-9.-]+$/i.test(domain) ||
                !Number.isInteger(port) || port < 1 || port > 65535) return;
              // A suggestion only. MonitorEditor submits the existing validated API after user confirmation.
              setMonitor({ preset: { type: 'http', name: domain, server_id: serverId, check_ssl: true,
                target: 'https://' + domain + (port === 443 ? '' : ':' + port) + '/' } });
            },
          }),
          onOpenServer: (id: number) => latest.current.props.onOpenServer(id),
          onInstallServer: (server: Server) => latest.current.props.onInstallServer?.(server),
          onEditParams: (server: Server) => latest.current.props.onEditParams?.(server),
          onChanged: () => latest.current.props.onChanged(),
          onNavigateSection: (next: PluginSectionId) => latest.current.props.onNavigateSection(next),
        });
        if (typeof cleanup === 'function') unmount = cleanup;
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (disposed) return;
        setError(err instanceof Error ? err.message : 'Не удалось загрузить модуль плагина');
        setLoading(false);
      });

    return () => {
      disposed = true;
      try {
        unmount?.();
      } catch {
        // ошибка очистки не должна ронять интерфейс
      }
      el.replaceChildren();
    };
  }, [plugin.id, version, readOnly, role, section, sectionParent, focused, missing]);

  if (missing) return <p role="status" className="text-sm text-muted">
    Сервер №{focused} недоступен. <a className="underline" href={'#/plugins/' + plugin.id}>Все серверы плагина</a>
  </p>;
  return (
    <div className="space-y-3">
      {loading && (
        <div className="bg-card border border-line rounded-2xl p-8 text-center text-xs text-faint">
          Загрузка модуля плагина «{plugin.name}»…
        </div>
      )}
      {error && (
        <div className="bg-bad-soft border border-line rounded-2xl p-4 text-xs text-bad">
          Ошибка загрузки модуля плагина: {error}
        </div>
      )}
      {monitor && role === 'admin' && !readOnly && <MonitorEditor draft={monitor} onClose={() => setMonitor(null)}
        onSaved={() => setMonitor(null)} />}
      <div className="runtime-view" ref={hostRef} />
    </div>
  );
}
