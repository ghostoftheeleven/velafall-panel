import { PluginWorkerSetup } from './PluginWorkerSetup';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { hostsApi, type AgentAction, type AgentJob, type AgentManagement, type AgentService, type MonitoredHost } from '../api/hosts';
import { Button, Field, IconButton, StatusBadge } from './ui/Controls';
import { useFeedback } from './ui/feedback-context';
import { AgentCommand } from './AgentCommand';

const actions: Record<AgentAction, string> = {
  status: 'Проверить', start: 'Запустить', stop: 'Остановить', restart: 'Перезапустить',
};
const jobLabels = { ...actions, inspect: 'Проверка ноды', install: 'Установка', apply: 'Применение настроек',
  sync: 'Синхронизация клиентов', poll: 'Сбор статистики', update: 'Обновление', remove: 'Удаление' };
const states = {
  queued: 'В очереди', running: 'Выполняется', succeeded: 'Выполнено', failed: 'Ошибка',
  unknown: 'Результат неизвестен', cancelled: 'Отменено', expired: 'Срок истёк',
};
const results = {
  ok: 'Готово',
  running: 'Служба работает', stopped: 'Служба остановлена', denied: 'Нет разрешения на сервере',
  failed: 'Сбой операции', unknown: 'Состояние не определено',
};
const safePlugin = /^[a-z0-9][a-z0-9-]{0,63}$/;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const pending = (job: AgentJob) => job.state === 'queued' || job.state === 'running';

function validTarget(pluginId: string, target: string) {
  if (!safePlugin.test(pluginId) || !safeName.test(target)) return false;
  return !target.endsWith('.service') || (target === 'velafall-' + pluginId + '.service' &&
    !['agent', 'agent-helper', 'panel'].includes(pluginId));
}

function LocalPermission({ plugins, workers }: Pick<AgentManagement, 'plugins' | 'workers'>) {
  const [id, setId] = useState('');
  const [target, setTarget] = useState('');
  const choices = plugins?.filter(p => safePlugin.test(p.pluginId)) ?? [];
  const plugin = choices.find(p => p.pluginId === id);
  const worker = workers?.some(w => w.pluginId === id);
  if (!choices.length) return <p>Установите и включите плагин в панели, чтобы выдать разрешение.</p>;
  return <div className="space-y-2">
    <p>Для управления уже установленной службой без SSH выберите плагин и сверьте имя службы на машине.</p>
    <div className="grid gap-3 md:grid-cols-2">
      <label className="min-w-0 text-muted">Плагин панели
        <select className="control-field mt-1.5 w-full" value={plugin?.pluginId ?? ''}
          onChange={event => { setId(event.target.value); setTarget(''); }}>
          <option value="">Выберите плагин</option>
          {choices.map(p => <option key={p.pluginId} value={p.pluginId}>{p.name}</option>)}
        </select>
      </label>
      <Field label="Имя контейнера или службы" disabled={!plugin} maxLength={128}
        value={target} onChange={event => setTarget(event.target.value)} />
    </div>
    {plugin && <>
      <p className="text-muted">{worker ? 'Для установки и обновления без SSH подключите исполнитель плагина ниже.'
        : 'Установка и настройка требуют SSH. Агент проверяет состояние, запускает, останавливает и перезапускает службу.'}</p>
      {target && (validTarget(id, target)
        ? <AgentCommand label={'Разрешить · ' + plugin.name} value={'sudo velafall-agent-helper allow ' + id + ' ' + target} />
        : <p className="text-warn">Проверьте имя контейнера или службы systemd (velafall-{id}.service).</p>)}
    </>}
  </div>;
}

function Setup({ id, data }: { id: number; data: AgentManagement }) {
  const { services } = data;
  const [url, setUrl] = useState(window.location.origin);
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function prepare() {
    setBusy(true);
    setError('');
    try {
      setCommand((await hostsApi.helper(id, url.trim())).command);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось подготовить команду');
    } finally {
      setBusy(false);
    }
  }
  return <details className="text-sm">
    <summary className="cursor-pointer text-brand">Настроить управление на сервере</summary>
    <div className="mt-2 space-y-3">
      <p>Обновите агент один раз для всех официальных плагинов. Установщик разрешит панели управлять ими с правами root. Нужны Python 3 и доступ к raw.githubusercontent.com.</p>
      {window.location.protocol !== 'https:' ? <p className="text-warn">Откройте панель по HTTPS для получения команды.</p>
        : command ? <AgentCommand label="Обновление агента и установка службы" value={command} />
        : <form className="flex flex-wrap gap-2 items-end" onSubmit={event => { event.preventDefault(); void prepare(); }}>
          <Field label="HTTPS-адрес панели для агента" type="url" pattern="https://.+" value={url}
            required disabled={busy} onChange={event => setUrl(event.target.value)} />
          <Button disabled={busy} type="submit">{busy ? 'Подготовка…' : 'Получить команду'}</Button>
        </form>}
      {error && <p role="alert" className="text-bad">{error}</p>}
      <details><summary className="cursor-pointer">Отдельные разрешения для существующих служб</summary>
      <LocalPermission plugins={data.plugins} workers={data.workers} />
      {services.length > 0 && <p>Сверьте имена на машине. Разрешите управление только нужными службами. После пересоздания контейнера разрешение придётся выдать заново.</p>}
      {services.map(service => validTarget(service.pluginId, service.container) &&
        <div key={service.serverId + '/' + service.pluginId + '/' + service.container}>
          <AgentCommand label={'Разрешить · ' + service.name} value={'sudo velafall-agent-helper allow ' + service.pluginId + ' ' + service.container} />
          <details className="text-muted mt-2">
            <summary className="cursor-pointer">Как отозвать разрешение</summary>
            <AgentCommand label={'Отозвать · ' + service.name} value={'sudo velafall-agent-helper revoke ' + service.pluginId + ' ' + service.container} />
          </details>
        </div>)}
      </details>
    </div>
  </details>;
}

function RecentJobs({ jobs }: { jobs: AgentJob[] }) {
  return <div>
    <h4 className="font-semibold">Последние задания</h4>
    {!jobs.length && <p className="text-muted text-xs">Заданий пока нет.</p>}
    <ul className="divide-y divide-line max-h-72 overflow-auto">
      {jobs.map(job => <li key={job.id} className="flex flex-wrap items-center gap-2 py-2 text-xs">
        <time className="font-mono text-muted">{new Date(job.createdAt).toLocaleString('ru-RU')}</time>
        <span className="break-all">{job.pluginId} · {job.target === 'plugin' ? '№' + job.serverId : job.target} · {jobLabels[job.action]}</span>
        <StatusBadge tone={pending(job) ? 'info' : job.state === 'succeeded' ? 'ok' : job.state === 'failed' ? 'bad' : 'warn'}>
          {states[job.state]}
        </StatusBadge>
        {job.result && results[job.result]}
        {job.state === 'queued' && <span>До {new Date(job.expiresAt).toLocaleString('ru-RU')}</span>}
        {job.state === 'unknown' && <span className="text-warn">Проверьте состояние службы перед повтором.</span>}
      </li>)}
    </ul>
  </div>;
}

type Props = {
  host: Extract<MonitoredHost, { kind: 'agent' }>;
  names: Map<number, string>;
  busy: boolean;
};

function Management({ host, names, busy }: Props) {
  const { confirm, toast } = useFeedback();
  const [data, setData] = useState<AgentManagement>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const lock = useRef(false);
  const [awaitingQueue, setAwaitingQueue] = useState(false);
  const links = host.serverIds.join(',');
  useEffect(() => {
    let cancelled = false;
    let timer: number;
    let pendingChecks = 0;
    async function load() {
      let delay = 10_000;
      try {
        const response = await hostsApi.management(host.id);
        if (cancelled) return;
        setData(response);
        setError('');
        if (response.jobs.some(pending)) delay = pendingChecks++ < 4 ? 250 : 2_000;
        else pendingChecks = 0;
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Ошибка обновления очереди');
      } finally {
        if (!cancelled) {
          setAwaitingQueue(false);
          timer = window.setTimeout(load, delay);
        }
      }
    }
    void load();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [host.id, links, refresh]);

  async function submit(service: AgentService, action: AgentAction) {
    if (lock.current || awaitingQueue || !data) return;
    lock.current = true;
    setSubmitting(true);
    if (action !== 'status' && !await confirm({
      title: actions[action] + ' службу?',
      message: [
        'Агент «' + host.name + '» · ' + service.name + ' · ' + service.container + '.',
        action === 'start' ? '' : 'Подключения к сервису могут прерваться.',
        data.connected ? '' : 'Задание останется в очереди до подключения агента или истечения срока.',
      ].filter(Boolean).join(' '),
      confirmLabel: actions[action], danger: action !== 'start',
    })) {
      lock.current = false;
      setSubmitting(false);
      return;
    }
    try {
      await hostsApi.enqueue(host.id, service, action);
      toast('Задание принято', 'success');
    } catch (e) {
      toast((e instanceof Error ? e.message : 'Ошибка отправки') + '. Проверьте очередь перед повтором.', 'error');
    } finally {
      lock.current = false;
      setSubmitting(false);
      setAwaitingQueue(true);
      setRefresh(n => n + 1);
    }
  }

  return <div className="space-y-3 mt-2">
    <div className="flex flex-wrap gap-2 items-center">
      {data && !error && <>
        <StatusBadge tone={data.connected ? 'ok' : 'warn'}>{data.connected ? 'WSS подключён' : 'Нет связи по WSS'}</StatusBadge>
        {data.helper && !data.autoPlugins && <StatusBadge tone="warn">Ручной режим</StatusBadge>}
        {!data.helper && <span className="text-muted">Управление не включено на сервере</span>}
      </>}
      <IconButton aria-label="Обновить задания" disabled={submitting} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={16} /></IconButton>
    </div>
    {error ? <p role="alert" className="text-bad">{error}</p> : !data ? <p>Загрузка заданий…</p> : <>
      {data.helper && !data.autoPlugins && <p className="text-muted">Агент управляет только службами с отдельным разрешением. Чтобы переводить плагины на агент без отдельных команд, включите автоматический режим в разделе «Настроить управление на сервере».</p>}
      {data.autoPlugins
        ? <p className="text-muted">Управление плагинами включено. {data.workers?.length
          ? 'Выберите плагин для установки на этот хост.'
          : 'Установите нужный плагин из каталога панели.'}</p>
        : <Setup id={host.id} data={data} />}
      {data.workers?.map(worker => <PluginWorkerSetup key={worker.pluginId} worker={worker}
        hostId={host.id} hostName={host.name}
        installed={data.services.some(service => service.pluginId === worker.pluginId)}
        ssh={data.services.some(service => service.pluginId === worker.pluginId &&
          worker.servers.some(server => server.id === service.serverId && server.hasSsh && !server.enabled))}
        disabled={busy || submitting || !host.online || !data.connected || data.jobs.some(pending)}
        refresh={() => setRefresh(n => n + 1)} />)}
      {!data.services.length ? data.autoPlugins ? null : <p className="text-muted">Разрешите управление службой на машине или привяжите запись сервера.</p>
        : <div className="divide-y divide-line">
          {!data.connected && data.helper && <p className="text-warn">Агент получит задание после подключения, если срок ещё не истёк.</p>}
          {data.services.filter(service => !data.autoPlugins || service.approved).map(service => {
            const denied = data.helper && service.approved === false;
            const disabled = busy || awaitingQueue || submitting || !data.helper || denied ||
              (service.serverId !== 0 && !host.serverIds.includes(service.serverId)) ||
              data.jobs.some(job => pending(job) && job.target === service.container);
            const permitted = validTarget(service.pluginId, service.container);
            return <div className="flex flex-wrap items-center gap-2 py-2" key={service.serverId + '/' + service.pluginId + '/' + service.container}>
              <div className="flex-1 min-w-0 basis-44 break-all">
                <strong>{service.name}</strong> · {service.serverId === 0 ? 'Локальное разрешение' : names.get(service.serverId) ?? '№' + service.serverId}
                <p className="font-mono text-xs text-muted">{service.container}</p>
              </div>
              {(Object.keys(actions) as AgentAction[]).map(action => <Button key={action} disabled={disabled}
                tone={action === 'stop' ? 'danger' : 'secondary'} onClick={() => submit(service, action)}>{actions[action]}</Button>)}
              {denied && <div className="basis-full min-w-0">
                <p className="text-xs text-warn">{permitted
                  ? 'Нет разрешения на сервере. Выполните команду:'
                  : 'Нет разрешения на сервере. Проверьте имя контейнера или службы.'}</p>
                {permitted && <AgentCommand label={'Разрешить · ' + service.name + ' · ' + service.container}
                  value={'sudo velafall-agent-helper allow ' + service.pluginId + ' ' + service.container} />}
              </div>}
            </div>;
          })}
        </div>}
      <RecentJobs jobs={data.jobs} />
    </>}
  </div>;
}

export function AgentManagementPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return <div className="basis-full min-w-0">
    <Button tone="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
      Плагины и задания <ChevronDown size={16} className={open ? 'rotate-180' : ''} />
    </Button>
    {open && <Management {...props} />}
  </div>;
}
