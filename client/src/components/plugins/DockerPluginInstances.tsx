import { useCallback, useState } from 'react';
import { Copy, Download, Play, RefreshCw, RotateCcw, ScrollText, Trash2, type LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { usePeriodicRead } from '../../hooks/usePeriodicRead';
import { dockerPorts } from '../../plugins/catalog';
import type { CatalogPluginItem, Server, ServerPluginInstanceInfo } from '../../types';
import { copyToClipboard } from '../../utils';
import { useFeedback } from '../ui/feedback-context';
import { ModalShell } from '../ui/Modal';

const DOCKER_STATUS: Record<ServerPluginInstanceInfo['status'], { text: string; cls: string }> = {
  not_installed: { text: 'Не установлен', cls: 'text-faint bg-soft' },
  running: { text: 'Работает', cls: 'text-ok bg-ok-soft' },
  stopped: { text: 'Остановлен', cls: 'text-warn bg-warn-soft' },
  missing: { text: 'Контейнер не найден', cls: 'text-warn bg-warn-soft' },
  error: { text: 'Ошибка', cls: 'text-bad bg-bad-soft' },
};

function InstanceAction({ title, icon: Icon, busy, danger, onClick }: {
  title: string; icon: LucideIcon; busy: boolean; danger?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" title={title} disabled={busy} onClick={onClick}
      className={`min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-1.5 bg-soft border border-line rounded-lg text-muted transition disabled:opacity-50 ${
        danger ? 'ml-1 hover:bg-bad-soft hover:text-bad' : 'hover:bg-soft-2 hover:text-ink'
      }`}>
      <Icon className={`w-3.5 h-3.5 ${busy && Icon === RefreshCw ? 'animate-spin' : ''}`} />
    </button>
  );
}

interface Props {
  plugin: CatalogPluginItem;
  servers: Server[];
  readOnly: boolean;
  onOpenServer: (id: number) => void;
}

interface InstanceProps extends Omit<Props, 'servers'> {
  server: Server;
  onLogs: () => void;
}

/** Каждая карточка независимо читает состояние сервиса. Обновление метрик не запускает новый запрос. */
function DockerInstance({ plugin, server, readOnly, onOpenServer, onLogs }: InstanceProps) {
  const { toast, confirm } = useFeedback();
  const [isBusy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Record<string, string | boolean>>({});
  const read = useCallback(async () => {
    const list = await api.getServerPlugins(server.id);
    return list.find(entry => entry.plugin_id === plugin.id) ?? null;
  }, [server.id, plugin.id]);
  const { data: item, setData: setInstance, loading, error, reload } = usePeriodicRead(read, null);

  // Новая версия сервера может вернуть ещё неизвестный статус. Действия доступны только при известном состоянии.
  if (loading || error || item === undefined || (item && !Object.hasOwn(DOCKER_STATUS, item.status))) {
    return (
      <div className="bg-card border border-line rounded-2xl p-4 space-y-3 text-xs">
        <div className="text-sm font-semibold text-ink truncate">{server.name}</div>
        <div className="font-mono text-faint truncate">{server.host}</div>
        {loading ? <p role="status" className="text-faint">Загрузка состояния на сервере…</p> : (
          <>
            <p role="alert" className="text-bad break-words">Не удалось загрузить состояние сервиса. {error || 'Неизвестный статус.'}</p>
            <button type="button" data-guest-ok onClick={reload}
              className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line rounded-lg px-3 min-h-10 text-ink">
              <RefreshCw className="w-3.5 h-3.5" /> Повторить
            </button>
          </>
        )}
      </div>
    );
  }

  const status = DOCKER_STATUS[item?.status ?? 'not_installed'];
  const installable = !item || item.status === 'not_installed';
  const dockerInputs = plugin.docker?.inputs ?? [];
  const defaults = Object.fromEntries(dockerInputs.map(input => [
    input.key,
    input.type === 'boolean' ? ['1', 'true', 'yes', 'on'].includes((input.default ?? '').toLowerCase()) : (input.default ?? ''),
  ]));
  const values: Record<string, string | boolean> = {
    ...defaults,
    ...(item?.published_port ? { HOST_PORT: String(item.published_port) } : {}),
    ...draft,
  };
  const setInputValue = (key: string, value: string | boolean) => setDraft(prev => ({ ...prev, [key]: value }));

  async function runAction(action: () => Promise<ServerPluginInstanceInfo>, success?: string) {
    if (readOnly || isBusy) return;
    setBusy(true);
    try {
      setInstance(await action());
      if (success) toast(success, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Не удалось выполнить действие с плагином', 'error');
    } finally {
      setBusy(false);
    }
  }

  const handleInstall = () => {
    const inputs = dockerInputs.length || item?.published_port ? values : undefined;
    return runAction(() => api.installServerPlugin(server.id, plugin.id, inputs),
      `«${plugin.name}» запущен на «${server.name}»`);
  };

  const handleRestart = () => runAction(() => api.restartServerPlugin(server.id, plugin.id),
    `«${plugin.name}» перезапущен на «${server.name}»`);

  const handleUpdate = async () => {
    const ok = await confirm({
      title: `Обновить образ «${plugin.name}» на «${server.name}»?`,
      message: 'Панель скачает свежий Docker-образ и пересоздаст контейнер с сохранением параметров и секретов.',
      confirmLabel: 'Обновить',
    });
    if (ok) return runAction(() => api.updateServerPlugin(server.id, plugin.id),
      `Образ «${plugin.name}» обновлён на «${server.name}»`);
  };

  const handleRemove = async (item: ServerPluginInstanceInfo) => {
    const ok = await confirm({
      title: `Удалить «${plugin.name}» с «${server.name}»?`,
      message: `Контейнер ${item.container_name} будет остановлен и удалён с ноды.`,
      danger: true,
      confirmLabel: 'Удалить',
    });
    if (ok) return runAction(async () => {
      await api.removeServerPlugin(server.id, plugin.id);
      return { ...item, status: 'not_installed', last_error: null, outputs: [] };
    }, `«${plugin.name}» удалён с «${server.name}»`);
  };

  const copy = async (value: string, label: string) => {
    if (await copyToClipboard(value)) toast(`Скопировано: ${label}`, 'success');
    else toast('Не удалось скопировать', 'error');
  };

  return (
    <div className="bg-card border border-line rounded-2xl p-4 space-y-3 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-guest-ok
              onClick={() => onOpenServer(server.id)}
              className="text-sm font-semibold text-ink hover:underline truncate"
            >
              {server.name}
            </button>
            <span className={`px-2 py-0.5 rounded-full text-xs ${status.cls}`}>{status.text}</span>
          </div>
          <div className="font-mono text-faint mt-0.5 truncate">{server.host}</div>
        </div>
        {!readOnly && (
          <div className="flex items-center gap-1.5 shrink-0">
            {installable ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={handleInstall}
                className="inline-flex items-center gap-1 bg-brand text-on-accent font-semibold px-3 py-1.5 rounded-lg btn-press disabled:opacity-50"
              >
                <Play className="w-3 h-3 fill-current" />
                <span>{isBusy ? 'Запуск…' : 'Установить'}</span>
              </button>
            ) : (
              <>
                <InstanceAction busy={isBusy} icon={ScrollText} title="Логи контейнера" onClick={onLogs} />
                <InstanceAction busy={isBusy} icon={RotateCcw} title="Перезапустить контейнер" onClick={handleRestart} />
                <InstanceAction busy={isBusy} icon={Download} title="Обновить образ и пересоздать контейнер" onClick={handleUpdate} />
                <InstanceAction busy={isBusy} icon={RefreshCw} title="Проверить статус"
                  onClick={() => runAction(() => api.checkServerPlugin(server.id, plugin.id))} />
                <InstanceAction busy={isBusy} danger icon={Trash2} title="Удалить с сервера" onClick={() => handleRemove(item)} />
              </>
            )}
          </div>
        )}
      </div>

      {item?.published_port && !readOnly && (
        <div className="flex items-end gap-2 flex-wrap">
          <label className="text-muted">Порт на сервере
            <input type="number" min={1024} max={65535} disabled={isBusy}
              value={String(values.HOST_PORT)}
              onChange={e => setInputValue('HOST_PORT', e.target.value)}
              className="control-field block mt-1 w-32" />
          </label>
          {item.status !== 'not_installed' &&
            <button type="button" className="btn-press rounded-lg bg-soft px-3 py-2 disabled:opacity-50"
              disabled={isBusy || Number(values.HOST_PORT) === item.published_port}
              onClick={handleInstall}>Применить порт</button>}
        </div>
      )}
      {installable && dockerInputs.length > 0 && !readOnly && (
        <div className="space-y-2.5 pt-3 border-t border-line/70">
          <div className="text-faint">Параметры установки</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {dockerInputs.map((input) => {
              if (input.type === 'boolean') {
                return (
                  <label key={input.key} className="flex items-center gap-2 bg-paper border border-line rounded-lg px-3 py-2 text-muted">
                    <input
                      type="checkbox"
                      checked={values[input.key] === true}
                      disabled={isBusy}
                      onChange={(event) => setInputValue(input.key, event.target.checked)}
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
                    onChange={(event) => setInputValue(input.key, event.target.value)}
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
}

export default function DockerPluginInstances({ plugin, servers, readOnly, onOpenServer }: Props) {
  const { toast } = useFeedback();
  const localServers = servers.filter(server => server.remote_panel_id === null);
  const [logsModal, setLogsModal] = useState<{ server: Server; logs: string; loading: boolean } | null>(null);

  const refreshLogs = async (server: Server) => {
    try {
      const result = await api.getServerPluginLogs(server.id, plugin.id, 200);
      setLogsModal((prev) => prev && prev.server.id === server.id ? { ...prev, logs: result.logs, loading: false } : prev);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Не удалось получить логи плагина', 'error');
      setLogsModal((prev) => prev && prev.server.id === server.id ? { ...prev, loading: false } : prev);
    }
  };

  const openLogs = (server: Server) => {
    setLogsModal({ server, logs: '', loading: true });
    void refreshLogs(server);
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
              {dockerPorts(plugin.docker)}
            </div>
          </div>
        </div>
      )}

      {localServers.length === 0 ? (
        <div className="bg-card border border-line rounded-2xl p-8 text-center text-xs text-muted">
          Нет подключённых серверов. Добавьте сервер в разделе «Серверы», чтобы развернуть на нём «{plugin.name}».
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {localServers.map(server => (
            <DockerInstance key={server.id} plugin={plugin} server={server} readOnly={readOnly}
              onOpenServer={onOpenServer} onLogs={() => openLogs(server)} />
          ))}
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
}
