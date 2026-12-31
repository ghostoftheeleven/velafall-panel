import { useState } from 'react';
import { hostsApi, type AgentOperation, type AgentRollout, type MonitoredHost } from '../api/hosts';
import { usePeriodicRead } from '../hooks/usePeriodicRead';
import { Button, Field, StatusBadge } from './ui/Controls';
import { useFeedback } from './ui/feedback-context';

type Agent = Extract<MonitoredHost, { kind: 'agent' }>;
const states: Record<string, string> = {
  queued: 'В очереди', running: 'Выполняется', succeeded: 'Готово', failed: 'Ошибка', denied: 'Отказано',
  unknown: 'Результат неизвестен', cancelled: 'Отменено', expired: 'Срок истёк',
};
const actions: Record<string, string> = {
  status: 'Проверка', start: 'Запуск', stop: 'Остановка', restart: 'Перезапуск', inspect: 'Диагностика',
  install: 'Установка', apply: 'Настройка', sync: 'Синхронизация', poll: 'Сбор статистики', update: 'Обновление',
  remove: 'Удаление', audit: 'Аудит', signatures: 'Обновление баз', quick: 'Быстрая проверка', full: 'Полная проверка',
};

const pending = (job: AgentOperation) => ['queued','running'].includes(job.state);
const platform = (host: Agent) => host.metrics?.platform === 'windows' ? 'Windows' : 'Linux';
const version = (host: Agent) => host.update?.release ?? host.metrics?.version ?? '—';

function JobList({ jobs }: { jobs: AgentOperation[] }) {
  const [query, setQuery] = useState('');
  const [state, setState] = useState('');
  const visible = jobs.filter(j => (!state || j.state === state) &&
    [j.host, j.pluginId ?? 'агент', j.serverId, actions[j.action]].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="space-y-3">
    <div className="flex flex-wrap gap-2">
      <Field aria-label="Поиск заданий агентов" type="search" value={query} onChange={event => setQuery(event.target.value)}
        placeholder="Машина, номер сервера, плагин" className="control-field flex-1 min-w-0" />
      <select aria-label="Состояние задания" className="control-field" value={state} onChange={event => setState(event.target.value)}>
        <option value="">Все состояния</option>
        {Object.entries(states).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    {!visible.length && <p className="text-muted text-xs">Нет подходящих заданий.</p>}
    <ul className="divide-y divide-line max-h-80 overflow-y-auto">
      {visible.map(job => <li key={job.source + job.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
        <time className="text-xs font-mono text-muted">{new Date(job.createdAt).toLocaleString('ru-RU')}</time>
        {job.serverId ? <a href={'#/servers/' + job.serverId} className="hover:underline text-info wrap-anywhere">{job.host} · №{job.serverId}</a>
          : <span className="wrap-anywhere">{job.host}</span>}
        <span className="flex-1 min-w-36 wrap-anywhere">{job.pluginId ?? 'Агент'} · {actions[job.action] ?? job.action}</span>
        <StatusBadge tone={pending(job) ? 'info' : job.state === 'succeeded' ? 'ok' : 'warn'}>{states[job.state]}</StatusBadge>
        {job.state === 'unknown' && <p className="basis-full text-xs text-warn">Проверьте фактическое состояние машины перед повтором.</p>}
      </li>)}
    </ul>
  </div>;
}

function Fleet({ agents, plan, reload }: { agents: Agent[]; plan: AgentRollout | null; reload: () => void }) {
  const { confirm, toast } = useFeedback();
  const [os, setOs] = useState('');
  const [release, setRelease] = useState('');
  const [query, setQuery] = useState('');
  const [interval, setIntervalValue] = useState(20);
  const [choice, setChoice] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const visible = agents.filter(host => (!os || os === platform(host)) && (!release || version(host) === release) &&
    [host.name,host.hostname,host.online ? 'на связи' : 'нет связи',host.connected ? 'wss' : ''].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const selected = visible.filter(h => choice.includes(h.id));
  const eligible = selected.filter(h => h.online && h.update?.available && !['queued','running'].includes(h.update.state));
  const updating = plan && ['waiting','ready'].includes(plan.state);
  async function submit(action: 'interval' | 'update' | 'next' | 'stop') {
    if (busy) return;
    const ids = selected.map(h => h.id);
    const group = action === 'next' ? agents.filter(h => plan?.next.includes(h.id)) : selected;
    const names = group.map(h => h.name + ' №' + h.id).join(', ');
    const title = action === 'interval' ? 'Изменить интервал опроса?' : action === 'stop' ? 'Отменить следующие группы?' :
      action === 'update' ? 'Начать поэтапное обновление?' : 'Обновить следующую группу?';
    const message = action === 'stop' ? 'Уже выданные задания продолжат выполняться.' :
      action === 'interval' ? 'Интервал ' + interval + ' с · ' + names :
      (action === 'update' ? 'Сначала обновится одна машина каждой ОС. Для следующих групп понадобится подтверждение. ' : '') +
        'Службы агентов перезапустятся. Сборка ' + (action === 'next' ? plan?.release : eligible[0]?.update?.latest) + ' · ' + names;
    if (!await confirm({ title, message, confirmLabel: 'Подтвердить' })) return;
    setBusy(true);
    try {
      if (action === 'interval') await hostsApi.setGroupInterval(ids, interval);
      else if (action === 'update') await hostsApi.beginRollout(ids);
      else if (plan) await hostsApi.changeRollout(plan, action);
      toast(action === 'interval' ? 'Интервал сохранён' : 'Состояние группы обновлено', 'success');
      setChoice([]);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Проверьте состояние группы', 'error');
    } finally { reload(); setBusy(false); }
  }
  return <div className="space-y-3">
    {plan && <div className="rounded-lg border border-line p-3 flex flex-wrap gap-2 items-center">
      <strong>Агент {plan.release} · {plan.succeeded} из {plan.total}</strong>
      <span className="mr-auto text-xs text-muted">{{ waiting: 'Ожидание подтверждения', ready: 'Можно продолжить', stopped: 'Остановлено. Проверьте задания', done: 'Обновление завершено' }[plan.state]}</span>
      {plan.state === 'ready' && <Button disabled={busy} onClick={() => submit('next')}>Следующая группа · {plan.next.length}</Button>}
      {updating && <Button tone="quiet" disabled={busy} onClick={() => submit('stop')}>Остановить после группы</Button>}
    </div>}
    <details className="rounded-lg bg-paper p-3">
      <summary className="cursor-pointer">Управление группой · {agents.length}</summary>
      <div className="space-y-3 pt-3">
        <div className="flex flex-wrap gap-2">
          <Field aria-label="Поиск агентов" placeholder="Имя, хост или состояние" className="control-field min-w-0 flex-1"
            type="search" value={query} onChange={e => setQuery(e.target.value)} />
          <select aria-label="ОС агента" className="control-field" value={os} onChange={e => setOs(e.target.value)}>
            <option value="">Все ОС</option><option>Linux</option><option>Windows</option>
          </select>
          <select aria-label="Версия агента" className="control-field" value={release} onChange={e => setRelease(e.target.value)}>
            <option value="">Все версии</option>{[...new Set(agents.map(version))].map(v => <option key={v}>{v}</option>)}
          </select>
        </div>
        <div className="max-h-60 overflow-y-auto divide-y divide-line">
          {visible.map(h => <label key={h.id} className="flex items-center flex-wrap gap-2 min-h-10 py-2 cursor-pointer text-xs">
            <input type="checkbox" checked={choice.includes(h.id)} disabled={busy}
              onChange={e => setChoice(e.target.checked ? [...choice, h.id] : choice.filter(id => id !== h.id))} />
            <strong className="mr-auto wrap-anywhere">{h.name}</strong>
            <span className="text-muted">{platform(h)} · {version(h)} · {h.intervalSeconds} с</span>
            <span className={h.online ? 'text-ok' : 'text-warn'}>{h.online ? 'На связи' : 'Нет связи'}</span>
            {h.update?.available && <span className="text-info">Доступна {h.update.latest}</span>}
          </label>)}
          {!visible.length && <p className="text-xs text-muted">Машин с такими параметрами нет.</p>}
        </div>
        <div className="flex items-center flex-wrap gap-2">
          <Button tone="quiet" disabled={busy} onClick={() => setChoice(selected.length ? [] : visible.slice(0,100).map(h=>h.id))}>
            {selected.length ? 'Снять выбор · ' + selected.length : 'Выбрать до 100'}</Button>
          <select aria-label="Общий интервал" className="control-field" value={interval} onChange={e => setIntervalValue(Number(e.target.value))}>
            {[10,20,60].map(s => <option key={s} value={s}>{s} с</option>)}
          </select>
          <Button disabled={busy || !selected.length || selected.length > 100} onClick={() => submit('interval')}>Изменить интервал</Button>
          <Button disabled={busy || !!updating || !eligible.length || eligible.length > 100 || eligible.length !== selected.length}
            onClick={() => submit('update')}>Обновить поэтапно · {eligible.length}</Button>
        </div>
        <p className="text-xs text-muted">Действия относятся к отмеченным машинам, видимым после фильтрации. Для обновления выберите только доступные машины с новой версией.</p>
      </div>
    </details>
  </div>;
}

export function AgentOperations() {
  const { data: snapshot, error, reload } = usePeriodicRead(hostsApi.operations, 15000);
  const { data, error: agentsError, reload: reloadHosts } = usePeriodicRead(hostsApi.list, 30000);
  const agents = data?.filter((h): h is Agent => h.kind === 'agent') ?? [];
  const refresh = () => { reload(); reloadHosts(); };
  if (!agents.length && !snapshot?.items.length && !error && !agentsError) return null;
  return <section className="rounded-xl border border-line bg-card p-4 space-y-3">
    <div className="flex items-center justify-between flex-wrap gap-2">
      <h2 className="font-semibold text-lg">Задания агентов</h2>
      <Button tone="quiet" onClick={refresh}>Обновить список</Button>
    </div>
    {(error || agentsError) && <p role="alert" className="text-warn">{error || agentsError}</p>}
    {snapshot && !error && !agentsError && agents.length > 0 && <Fleet agents={agents} plan={snapshot.rollout} reload={refresh} />}
    {snapshot && <JobList jobs={snapshot.items} />}
  </section>;
}
