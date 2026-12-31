import { useRef, useState } from 'react';
import { hostsApi, type PluginWorker } from '../api/hosts';
import { installRuntime } from '../api/agent-runtime-install';
import { installStandard } from '../api/agent-standard-install';
import { Button, Field, StatusBadge } from './ui/Controls';
import { useFeedback } from './ui/feedback-context';

import { workerProfile } from '#profile/workers';

const messages = {
  offline: 'Нет связи по WSS',
  not_allowed: 'Исполнитель не разрешён на машине',
  unverified: 'Версия проверяется при запуске',
  ready: 'Файл исполнителя проверен',
  download: 'Агент загрузит файл при первом задании',
  outdated: 'Обновите локальный исполнитель',
  incompatible: 'Установите совместимую версию плагина',
};

export function PluginWorkerSetup({ hostId, hostName, worker, installed, ssh, disabled, refresh }: {
  hostId: number;
  hostName: string;
  worker: PluginWorker;
  installed: boolean;
  ssh?: boolean;
  disabled: boolean;
  refresh: () => void;
}) {
  const { confirm, toast } = useFeedback();
  const [address, setAddress] = useState('');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const { pluginId, ready, servers } = worker;
  const assigned = servers.find(s => s.enabled);
  const options = servers.filter(server => assigned ? server.enabled && server.hasSsh : installed || server.hasSsh);
  const profile = workerProfile(pluginId);
  const needsAddress = !assigned && profile?.input === 'address';
  const mail = profile?.input === 'domain';
  const unavailable = disabled || busy || !ready || !profile;
  const canInstall = !installed && !unavailable && (!needsAddress || !!address.trim()) && (!mail || !!domain.trim());

  async function install() {
    if (!canInstall || lock.current) return;
    lock.current = true;
    setError('');
    try {
      if (!await confirm({
        title: 'Установить «' + worker.name + '»?',
        message: 'Хост «' + hostName + '». Агент установит сервис с правами root. ' +
          (needsAddress ? 'Адрес для клиентов — ' + address.trim() + '.' : mail ? 'Почтовый домен — ' + domain.trim() + '.' :
            profile?.installer === 'collector' ? 'Будут включены все стандартные модули сбора событий.' :
            'Будут использованы стандартные настройки плагина.'),
        confirmLabel: 'Установить',
      })) return;
      setBusy(true);
      const endpoint = needsAddress ? address.trim() : undefined;
      const { serverId } = await hostsApi.pluginNode(hostId, pluginId, endpoint);
      const run = profile?.installer === 'docker' || profile?.installer === 'protocol' ? installStandard : installRuntime;
      const message = await run(pluginId, serverId, { address: endpoint ?? '', mail_domain: domain.trim() });
      toast(message, 'success');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось установить плагин');
    } finally {
      lock.current = false;
      setBusy(false);
      refresh();
    }
  }

  async function change(server: PluginWorker['servers'][number]) {
    const enable = !server.enabled;
    setBusy(true);
    setError('');
    try {
      if (!await confirm({
        title: enable ? 'Передать управление агенту?' : 'Вернуть управление по SSH?',
        message: worker.name + ' · ' + server.name + '. ' + (enable
          ? 'Агент получит конфигурацию и ключи при синхронизации. При потере связи автоматического переключения на SSH не будет.'
          : 'Панель снова будет использовать сохранённые данные подключения.'),
        confirmLabel: enable ? 'Использовать агент' : 'Вернуть SSH',
      })) return;
      await hostsApi.worker(hostId, server.id, pluginId, enable);
      toast('Настройки управления сохранены', 'success');
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить настройки');
    } finally { setBusy(false); }
  }

  return <section aria-label={worker.name} className="text-sm space-y-2 border-t border-line pt-3">
    <form className="flex flex-wrap gap-3 items-center" onSubmit={e => { e.preventDefault(); void install(); }}>
      <span className="font-semibold mr-auto">{worker.name}</span>
      {busy ? <StatusBadge tone="info">Выполняется…</StatusBadge>
        : installed ? <StatusBadge tone="ok">{assigned ? 'Установлен · агент' : ssh ? 'Установлен · SSH' : 'Установлен'}</StatusBadge>
        : !ready ? <StatusBadge tone="warn">Исполнитель недоступен</StatusBadge>
        : <>
          {needsAddress && <Field label={profile?.installer === 'runtime' ? 'IP или домен для клиентов' : 'Публичный IP или домен'}
            required maxLength={253} value={address} disabled={disabled} onChange={e => setAddress(e.target.value)} />}
          {mail && <Field label="Почтовый домен" required maxLength={253} placeholder="example.org"
            value={domain} disabled={disabled} onChange={e => setDomain(e.target.value)} />}
          <Button type="submit" disabled={!canInstall}>Установить</Button>
        </>}
    </form>
    {worker.readiness && <p className={ready ? 'text-xs text-muted' : 'text-xs text-warn'}>{messages[worker.readiness]}</p>}
    {error && <p role="alert" className="text-bad break-words">{error}</p>}
    {!!options.length && <details>
      <summary className="cursor-pointer text-xs text-muted">Настройки подключения</summary>
      {options.map(server => <div key={server.id} className="flex flex-wrap gap-2 items-center pt-2">
        <span>{server.name} · №{server.id}</span>
        <Button disabled={busy || disabled || (!server.enabled && (!ready || !!assigned))} onClick={() => change(server)}>
          {server.enabled ? 'Вернуть SSH' : 'Перевести на агент'}
        </Button>
      </div>)}
    </details>}
  </section>;
}
