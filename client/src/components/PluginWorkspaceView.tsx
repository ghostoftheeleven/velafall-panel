import { extensionFor } from '../extensions/vpn/providers';
import React, { useEffect, useState } from 'react';
import { Copy, Download, Play, Info, RefreshCw, RotateCcw, ScrollText, Trash2 } from 'lucide-react';
import type { Bridge, CatalogPluginItem, Server, ServerPluginInstanceInfo, Subscriber } from '../types';
import { getPluginIcon, getPluginMenu, pluginSectionCount, pluginSectionParent, type PluginSectionId } from '../plugins/menu';
import { api } from '../api';
import { useFeedback } from './ui/feedback-context';
import { Workspace } from '../extensions/vpn/Workspace';
import { pluginApiFetch } from './plugin-runtime-client';
import { copyToClipboard } from '../utils';
import { Button } from './ui/Controls';
import { ModalShell } from './ui/Modal';


export interface PluginWorkspaceViewProps {
  role?: 'admin' | 'guest' | 'operator';
  plugin: CatalogPluginItem;
  activeSection: PluginSectionId;
  readOnly?: boolean;
  servers: Server[];
  bridges: Bridge[];
  subscribers: Subscriber[];
  publicUrl: string | null;
  subscriptionBase: string | null;
  onSelectSection: (section: PluginSectionId) => void;
  onOpenCatalog: () => void;
  onOpenServer: (serverId: number) => void;
  onInstallServer?: (server: Server) => void;
  onEditParams?: (server: Server) => void;
  onSubscriptionUrlChange: (url: string | null) => void;
  onChanged: () => void;
  onAddSubscriber: () => void;
  onEditSubscriber: (sub: Subscriber) => void;
  onShowSubscription: (sub: Subscriber) => void;
  onSubscriberUpdated: (sub: Subscriber) => void;
  onSubscriberDeleted: (id: number) => void;
}

const DOCKER_STATUS: Record<ServerPluginInstanceInfo['status'], { text: string; cls: string }> = {
  not_installed: { text: 'Не установлен', cls: 'text-faint bg-soft' },
  running: { text: 'Работает', cls: 'text-ok bg-ok-soft' },
  stopped: { text: 'Остановлен', cls: 'text-warn bg-warn-soft' },
  missing: { text: 'Контейнер не найден', cls: 'text-warn bg-warn-soft' },
  error: { text: 'Ошибка', cls: 'text-bad bg-bad-soft' },
};

const DockerPluginInstances: React.FC<{
  plugin: CatalogPluginItem;
  servers: Server[];
  readOnly: boolean;
  onOpenServer: (id: number) => void;
}> = ({ plugin, servers, readOnly, onOpenServer }) => {
  const { toast, confirm } = useFeedback();
  const localServers = servers.filter((s) => s.remote_panel_id === null);
  const [instances, setInstances] = useState<Record<number, ServerPluginInstanceInfo>>({});
  const [loading, setLoading] = useState(true);
  const [busyServerId, setBusyServerId] = useState<number | null>(null);
  const [inputDrafts, setInputDrafts] = useState<Record<number, Record<string, string | boolean>>>({});
  const [logsModal, setLogsModal] = useState<{ server: Server; logs: string; loading: boolean } | null>(null);
  const dockerInputs = plugin.docker?.inputs ?? [];

  const defaultInputValues = (): Record<string, string | boolean> => Object.fromEntries(dockerInputs.map((input) => [
    input.key,
    input.type === 'boolean' ? ['1', 'true', 'yes', 'on'].includes((input.default ?? '').toLowerCase()) : (input.default ?? ''),
  ]));
  const inputValuesFor = (serverId: number): Record<string, string | boolean> => ({
    ...defaultInputValues(),
    ...(instances[serverId]?.published_port ? { HOST_PORT: String(instances[serverId].published_port) } : {}),
    ...(inputDrafts[serverId] ?? {}),
  });
  const setInputValue = (serverId: number, key: string, value: string | boolean) => {
    setInputDrafts((prev) => ({
      ...prev,
      [serverId]: { ...defaultInputValues(), ...(prev[serverId] ?? {}), [key]: value },
    }));
  };

  useEffect(() => {
    let cancelled = false;
    if (localServers.length === 0) {
      setLoading(false);
      return;
    }
    setLoading(true);
    Promise.all(
      localServers.map(async (s) => {
        try {
          const list = await api.getServerPlugins(s.id);
          const match = list.find((item) => item.plugin_id === plugin.id);
          return match ? ([s.id, match] as const) : null;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<number, ServerPluginInstanceInfo> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setInstances(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin.id, localServers.map((s) => s.id).join(',')]);

  const handleInstall = async (server: Server) => {
    setBusyServerId(server.id);
    try {
      const updated = await api.installServerPlugin(
        server.id,
        plugin.id,
        dockerInputs.length > 0 || instances[server.id]?.published_port ? inputValuesFor(server.id) : undefined,
      );
      setInstances((prev) => ({ ...prev, [server.id]: updated }));
      toast(`«${plugin.name}» запущен на «${server.name}»`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyServerId(null);
    }
  };

  const handleCheck = async (server: Server) => {
    setBusyServerId(server.id);
    try {
      const updated = await api.checkServerPlugin(server.id, plugin.id);
      setInstances((prev) => ({ ...prev, [server.id]: updated }));
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyServerId(null);
    }
  };

  const handleRestart = async (server: Server) => {
    setBusyServerId(server.id);
    try {
      const updated = await api.restartServerPlugin(server.id, plugin.id);
      setInstances((prev) => ({ ...prev, [server.id]: updated }));
      toast(`«${plugin.name}» перезапущен на «${server.name}»`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyServerId(null);
    }
  };

  const handleUpdate = async (server: Server) => {
    const ok = await confirm({
      title: `Обновить образ «${plugin.name}» на «${server.name}»?`,
      message: 'Панель скачает свежий Docker-образ и пересоздаст контейнер с сохранением параметров и секретов.',
      confirmLabel: 'Обновить',
    });
    if (!ok) return;
    setBusyServerId(server.id);
    try {
      const updated = await api.updateServerPlugin(server.id, plugin.id);
      setInstances((prev) => ({ ...prev, [server.id]: updated }));
      toast(`Образ «${plugin.name}» обновлён на «${server.name}»`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyServerId(null);
    }
  };

  const refreshLogs = async (server: Server) => {
    try {
      const result = await api.getServerPluginLogs(server.id, plugin.id, 200);
      setLogsModal((prev) => prev && prev.server.id === server.id ? { ...prev, logs: result.logs, loading: false } : prev);
    } catch (err: any) {
      toast(err.message, 'error');
      setLogsModal((prev) => prev && prev.server.id === server.id ? { ...prev, loading: false } : prev);
    }
  };

  const openLogs = (server: Server) => {
    setLogsModal({ server, logs: '', loading: true });
    void refreshLogs(server);
  };

  const handleRemove = async (server: Server, item: ServerPluginInstanceInfo) => {
    const ok = await confirm({
      title: `Удалить «${plugin.name}» с «${server.name}»?`,
      message: `Контейнер ${item.container_name} будет остановлен и удалён с ноды.`,
      danger: true,
      confirmLabel: 'Удалить',
    });
    if (!ok) return;
    setBusyServerId(server.id);
    try {
      await api.removeServerPlugin(server.id, plugin.id);
      setInstances((prev) => ({
        ...prev,
        [server.id]: { ...item, status: 'not_installed', last_error: null, outputs: [] },
      }));
      toast(`«${plugin.name}» удалён с «${server.name}»`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyServerId(null);
    }
  };

  const copy = async (value: string, label: string) => {
    if (await copyToClipboard(value)) toast(`Скопировано: ${label}`, 'success');
    else toast('Не удалось скопировать', 'error');
  };

  return (
    <div className="space-y-4">
      {plugin.docker && (
        <div className="bg-card border border-line rounded-2xl p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="bg-paper border border-line rounded-xl px-3 py-2">
            <div className="text-faint">Docker-образ</div>
            <div className="font-mono text-ink mt-0.5 break-all">{plugin.docker.image}</div>
          </div>
          <div className="bg-paper border border-line rounded-xl px-3 py-2">
            <div className="text-faint">Порты</div>
            <div className="font-mono text-ink mt-0.5">
              {plugin.docker.ports?.length
                ? plugin.docker.ports.map((p) => `${p.host}/${p.protocol ?? 'tcp'}`).join(', ')
                : plugin.docker.network_mode === 'host'
                  ? 'host network'
                  : '—'}
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <div className="bg-card border border-line rounded-2xl p-8 text-center text-xs text-faint">
          Загрузка состояния на серверах…
        </div>
      ) : localServers.length === 0 ? (
        <div className="bg-card border border-line rounded-2xl p-8 text-center text-xs text-muted">
          Нет подключённых серверов. Добавьте сервер в разделе «Серверы», чтобы развернуть на нём «{plugin.name}».
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {localServers.map((s) => {
            const item = instances[s.id];
            const status = item ? DOCKER_STATUS[item.status] : DOCKER_STATUS.not_installed;
            const isBusy = busyServerId === s.id;
            return (
              <div key={s.id} className="bg-card border border-line rounded-2xl p-4 space-y-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        data-guest-ok
                        onClick={() => onOpenServer(s.id)}
                        className="text-sm font-semibold text-ink hover:underline truncate"
                      >
                        {s.name}
                      </button>
                      <span className={`px-2 py-0.5 rounded-full text-xs ${status.cls}`}>{status.text}</span>
                    </div>
                    <div className="font-mono text-faint mt-0.5 truncate">{s.host}</div>
                  </div>
                  {!readOnly && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      {!item || item.status === 'not_installed' ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleInstall(s)}
                          className="inline-flex items-center gap-1 bg-brand text-on-accent font-semibold px-3 py-1.5 rounded-lg btn-press disabled:opacity-50"
                        >
                          <Play className="w-3 h-3 fill-current" />
                          <span>{isBusy ? 'Запуск…' : 'Установить'}</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openLogs(s)}
                            title="Логи контейнера"
                            className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition disabled:opacity-50"
                          >
                            <ScrollText className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleRestart(s)}
                            title="Перезапустить контейнер"
                            className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition disabled:opacity-50"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleUpdate(s)}
                            title="Обновить образ и пересоздать контейнер"
                            className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition disabled:opacity-50"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleCheck(s)}
                            title="Проверить статус"
                            className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleRemove(s, item)}
                            title="Удалить с сервера"
                            className="ml-1 min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft hover:bg-bad-soft border border-line rounded-lg text-muted hover:text-bad transition disabled:opacity-50"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {item?.published_port && !readOnly && (
                  <div className="flex items-end gap-2 flex-wrap">
                    <label className="text-muted">Порт на сервере
                      <input type="number" min={1024} max={65535} disabled={isBusy}
                        value={String(inputValuesFor(s.id).HOST_PORT)}
                        onChange={e => setInputValue(s.id, 'HOST_PORT', e.target.value)}
                        className="control-field block mt-1 w-32" />
                    </label>
                    {item.status !== 'not_installed' &&
                      <button type="button" className="btn-press rounded-lg bg-soft px-3 py-2 disabled:opacity-50"
                        disabled={isBusy || Number(inputValuesFor(s.id).HOST_PORT) === item.published_port}
                        onClick={() => handleInstall(s)}>Применить порт</button>}
                  </div>
                )}
                {(!item || item.status === 'not_installed') && dockerInputs.length > 0 && !readOnly && (
                  <div className="space-y-2.5 pt-3 border-t border-line/70">
                    <div className="text-faint">Параметры установки</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {dockerInputs.map((input) => {
                        const values = inputValuesFor(s.id);
                        if (input.type === 'boolean') {
                          return (
                            <label key={input.key} className="flex items-center gap-2 bg-paper border border-line rounded-lg px-3 py-2 text-muted">
                              <input
                                type="checkbox"
                                checked={values[input.key] === true}
                                disabled={isBusy}
                                onChange={(event) => setInputValue(s.id, input.key, event.target.checked)}
                              />
                              <span>{input.label}{input.required ? ' *' : ''}</span>
                            </label>
                          );
                        }
                        return (
                          <label key={input.key} className="block text-faint">
                            <span>{input.label}{input.required ? ' *' : ''}</span>
                            <input
                              type={input.type === 'password' ? 'password' : input.type === 'number' ? 'number' : 'text'}
                              value={String(values[input.key] ?? '')}
                              min={input.min}
                              max={input.max}
                              placeholder={input.placeholder}
                              required={input.required}
                              disabled={isBusy}
                              autoComplete={input.type === 'password' ? 'new-password' : 'off'}
                              onChange={(event) => setInputValue(s.id, input.key, event.target.value)}
                              className="mt-1 w-full bg-paper border border-line rounded-lg px-3 py-2 text-xs text-ink focus:border-brand focus:outline-none disabled:opacity-50"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {item?.last_error && <p className="text-bad break-all">{item.last_error}</p>}

                {item && item.outputs.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-line/70">
                    {item.outputs.map((out) => (
                      <div key={out.label} className="flex items-center justify-between gap-2 bg-paper border border-line rounded-lg px-2.5 py-1.5">
                        <div className="min-w-0">
                          <span className="text-faint mr-2">{out.label}:</span>
                          <span className="font-mono text-ink break-all">{out.value}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => copy(out.value, out.label)}
                          aria-label={`Скопировать ${out.label}`}
                          className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1 text-muted hover:text-ink shrink-0"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {logsModal && (
        <ModalShell label={`Логи плагина «${plugin.name}»`} onClose={() => setLogsModal(null)}>
          <div className="w-full max-w-3xl max-h-[85vh] flex flex-col bg-card border border-line rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-line">
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-ink">Логи «{plugin.name}»</h3>
                <p className="text-xs text-muted font-mono truncate">{logsModal.server.name}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={logsModal.loading}
                  onClick={() => {
                    setLogsModal((prev) => prev ? { ...prev, loading: true } : prev);
                    void refreshLogs(logsModal.server);
                  }}
                  className="p-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition disabled:opacity-50"
                  title="Обновить логи"
                  data-autofocus
                >
                  <RefreshCw className={`w-4 h-4 ${logsModal.loading ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setLogsModal(null)}
                  className="px-3 py-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg text-muted hover:text-ink transition"
                >
                  Закрыть
                </button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-muted whitespace-pre-wrap break-all">{logsModal.logs || (logsModal.loading ? 'Загрузка логов…' : 'Логи пусты')}</pre>
          </div>
        </ModalShell>
      )}
    </div>
  );
};

/**
 * Монтирует внешний клиентский ESM-бандл плагина (`/plugin-assets/<id>/client.mjs`),
 * скачанный панелью из официального репозитория и проверенный по SHA-256.
 */
const ExternalPluginMount: React.FC<{
  role?: PluginWorkspaceViewProps['role'];
  plugin: CatalogPluginItem;
  servers: Server[];
  readOnly: boolean;
  onOpenServer: (id: number) => void;
  onInstallServer?: (server: Server) => void;
  onEditParams?: (server: Server) => void;
  onChanged: () => void;
  section: PluginSectionId;
  sectionParent: PluginSectionId;
  onNavigateSection: (section: PluginSectionId) => void;
}> = ({ plugin, role, servers, readOnly, onOpenServer, onInstallServer, onEditParams, onChanged, section, sectionParent, onNavigateSection }) => {
  const hostRef = React.useRef<HTMLDivElement>(null);
  const { toast, confirm, alert } = useFeedback();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Свежие значения — через ref: обновление данных панели (servers, колбэки) не должно перемонтировать плагин
  const serversRef = React.useRef(servers);
  const toastRef = React.useRef(toast);
  const confirmRef = React.useRef(confirm);
  const alertRef = React.useRef(alert);
  const onOpenServerRef = React.useRef(onOpenServer);
  const onInstallServerRef = React.useRef(onInstallServer);
  const onEditParamsRef = React.useRef(onEditParams);
  const onChangedRef = React.useRef(onChanged);
  const onNavigateSectionRef = React.useRef(onNavigateSection);
  useEffect(() => {
    serversRef.current = servers;
    toastRef.current = toast;
    confirmRef.current = confirm;
    alertRef.current = alert;
    onOpenServerRef.current = onOpenServer;
    onInstallServerRef.current = onInstallServer;
    onEditParamsRef.current = onEditParams;
    onChangedRef.current = onChanged;
    onNavigateSectionRef.current = onNavigateSection;
  });

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let disposed = false;
    let unmount: (() => void) | undefined;
    setLoading(true);
    setError(null);

    const version = encodeURIComponent(plugin.installed_version || plugin.version);
    const url = `/plugin-assets/${encodeURIComponent(plugin.id)}/client.mjs?v=${version}`;

    import(/* @vite-ignore */ url)
      .then((mod: { mount?: (container: HTMLElement, ctx: Record<string, unknown>) => (() => void) | void }) => {
        if (disposed || !hostRef.current) return;
        if (typeof mod.mount !== 'function') {
          throw new Error('Клиентский модуль плагина не экспортирует функцию mount(container, ctx)');
        }
        const cleanup = mod.mount(hostRef.current, {
          pluginId: plugin.id,
          role,
          version: plugin.installed_version || plugin.version,
          apiBase: `/api/p/${encodeURIComponent(plugin.id)}`,
          apiFetch: pluginApiFetch,
          servers: serversRef.current,
          getServers: () => serversRef.current,
          readOnly,
          toast: (...args: unknown[]) => (toastRef.current as (...a: unknown[]) => void)(...args),
          confirm: (...args: unknown[]) => (confirmRef.current as (...a: unknown[]) => unknown)(...args),
          alert: (...args: unknown[]) => (alertRef.current as (...a: unknown[]) => unknown)(...args),
          onOpenServer: (id: number) => onOpenServerRef.current(id),
          onInstallServer: (server: Server) => onInstallServerRef.current?.(server),
          onEditParams: (server: Server) => onEditParamsRef.current?.(server),
          onChanged: () => onChangedRef.current(),
          section,
          sectionParent,
          onNavigateSection: (nextSection: string) => onNavigateSectionRef.current(nextSection),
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
      if (el) el.innerHTML = '';
    };
  }, [plugin.id, plugin.installed_version, plugin.version, readOnly, role, section, sectionParent]);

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
      <div className="runtime-view" ref={hostRef} />
    </div>
  );
};

export const PluginWorkspaceView: React.FC<PluginWorkspaceViewProps> = (props) => {
  const { plugin, activeSection, readOnly = false, servers, bridges, subscribers,
    onSelectSection, onOpenCatalog, onOpenServer, onInstallServer, onEditParams, onChanged } = props;
  const operator = props.role === 'operator';
  const menu = getPluginMenu(plugin, readOnly, operator);
  const parent = pluginSectionParent(plugin, activeSection, readOnly, operator);
  const currentSection = menu.some((m) => m.id === parent) ? parent : (menu[0]?.id ?? 'instances');
  const hasExtension = !!extensionFor(plugin.id);
  const externalNodesSection = currentSection === 'nodes' && hasExtension;
  const customRuntimeWorkspace = plugin.kind === 'runtime' && !hasExtension;
  const externalWorkspace = menu.length > 0 && plugin.has_client_bundle &&
    (plugin.kind === 'docker-service' || currentSection === 'main' || externalNodesSection || customRuntimeWorkspace);

  const runtime = externalWorkspace ? (
    <ExternalPluginMount
      plugin={plugin}
      role={props.role}
      servers={servers}
      readOnly={readOnly}
      onOpenServer={onOpenServer}
      onInstallServer={onInstallServer}
      onEditParams={onEditParams}
      onChanged={onChanged}
      section={parent === currentSection ? activeSection : currentSection}
      sectionParent={currentSection}
      onNavigateSection={onSelectSection}
    />
  ) : null;

  return (
    <div className="module-workspace">
      <header className="module-heading min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <div data-plugin={plugin.id} className="plugin-glyph size-10 rounded-xl flex items-center justify-center shrink-0">
            {React.createElement(getPluginIcon(plugin), { className: 'size-5' })}
          </div>
          <div className="min-w-0 flex flex-wrap items-baseline gap-x-3">
            <h2 className="font-semibold text-xl wrap-anywhere text-ink">{plugin.name}</h2>
            <span className="text-xs font-mono text-faint">v{plugin.installed_version || plugin.version}</span>
          </div>
          <Button tone="quiet" className="ml-auto shrink-0" data-guest-ok aria-label="О плагине"
            title="О плагине" onClick={onOpenCatalog}>
            <Info className="size-4" /><span className="hidden sm:inline">О плагине</span>
          </Button>
        </div>
        {menu.length > 1 && (
          <nav aria-label={`Меню плагина ${plugin.name}`} data-guest-ok className="module-sections mt-3">
            <select className="control-field w-full lg:hidden" aria-label="Раздел плагина" value={currentSection}
              data-guest-ok onChange={event => onSelectSection(event.target.value)}>
              {menu.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            <div className="hidden lg:flex flex-wrap gap-x-4">
              {menu.map(({ id, label, icon: Icon }) => {
                const badge = pluginSectionCount(id, plugin.id, servers, subscribers.length, bridges.length);
                return (
                  <button key={id} type="button" data-guest-ok onClick={() => onSelectSection(id)}
                    aria-current={currentSection === id ? 'page' : undefined}
                    className="inline-flex items-center gap-2 min-h-10 text-sm text-muted hover:text-ink wrap-anywhere">
                    <Icon className="size-4 shrink-0" />
                    <span>{label}</span>
                    {badge !== null && <span className="font-mono text-xs">{badge}</span>}
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </header>

      <div className="module-content min-w-0 flex-1 space-y-4">
        {/* Содержимое выбранной функции плагина */}
        <React.Suspense fallback={<div className="py-16 text-center text-xs text-faint">Загрузка раздела…</div>}>
          {hasExtension ? (
            <Workspace {...props} activeSection={currentSection}>{runtime}</Workspace>
          ) : runtime ?? (plugin.kind === 'docker-service' ? (
            <DockerPluginInstances key={plugin.id} plugin={plugin} servers={servers} readOnly={readOnly} onOpenServer={onOpenServer} />
          ) : (
            <div className="bg-card border border-line rounded-2xl p-6 text-xs text-muted">
              У этого плагина нет дополнительных разделов интерфейса.
            </div>
          ))}
        </React.Suspense>
      </div>
    </div>
  );
};
