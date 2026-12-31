import { workerManagement } from '#profile/workers';
import { AgentResources } from './AgentResources';
import { useEffect, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { hostsApi, type AgentInvitation, type MonitoredHost } from '../api/hosts';
import type { Server } from '../types';
import { formatBytes } from '../utils';
import { Button, Field, IconButton, StatusBadge } from './ui/Controls';
import { useFeedback } from './ui/feedback-context';
import { AgentCommand } from './AgentCommand';
import { AgentManagementPanel } from './AgentManagementPanel';
import { ModalShell } from './ui/Modal';

export function InviteAgent({ onClose, onDone = onClose, onAddSsh }: { onAddSsh?: () => void;  onClose: () => void; onDone?: () => void }) {
  const [name, setName] = useState('');
  const [plugins, setPlugins] = useState<boolean>(workerManagement);
  const [platform, setPlatform] = useState<'linux' | 'windows'>('linux');
  const [url, setUrl] = useState(window.location.origin);
  const [invitation, setInvitation] = useState<AgentInvitation>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!invitation) return;
    const timeout = window.setTimeout(() => {
      setInvitation(undefined);
      setError('Срок действия приглашения истёк. Если сервер ещё не подключён, создайте новое.');
    }, Date.parse(invitation.expiresAt) - Date.now());
    return () => clearTimeout(timeout);
  }, [invitation]);

  async function invite() {
    setPending(true);
    setError('');
    try {
      setInvitation(await hostsApi.invite(name.trim(), url.trim(), platform, plugins));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось создать приглашение');
    } finally {
      setPending(false);
    }
  }

  return <ModalShell label="Добавить сервер" onClose={onClose}>
    <div className="w-full max-w-xl max-h-[90dvh] overflow-y-auto rounded-2xl bg-card border border-line p-5 space-y-4 text-sm">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">Добавить сервер</h2>
        <IconButton aria-label="Закрыть" onClick={onClose}><X size={18} /></IconButton>
      </div>
      {!invitation && onAddSsh && <div className="flex items-center justify-between flex-wrap gap-2 border-b border-line pb-3">
        <strong>Подключение через агент</strong>
        <Button disabled={pending} onClick={onAddSsh}>Подключить по SSH</Button>
      </div>}
      {invitation ? <>
        <p className="text-muted">{platform === 'windows' ? 'Выполните команду в PowerShell от имени администратора Windows.' : 'Выполните команду на целевом сервере Linux в Bash, Fish или Zsh. Для установки нужен Bash.'} Когда установщик запросит токен, вставьте его отдельно.</p>
        <AgentCommand label="Команда установки" value={invitation.command} />
        <AgentCommand label="Одноразовый токен" value={invitation.token} />
        <p className="text-warn">Токен виден только в этом окне и действует до {new Date(invitation.expiresAt).toLocaleString('ru-RU')}.</p>
        <p className="text-muted">После регистрации сервер появится в общем списке серверов.</p>
        <Button tone="primary" onClick={onDone}>Готово</Button>
      </> : window.location.protocol !== 'https:' ? (
        <p className="text-warn">Для выдачи одноразового токена откройте панель по HTTPS.</p>
      ) : <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void invite(); }}>
        <label className="block">Операционная система
          <select className="control-field block w-full mt-1" disabled={pending} value={platform}
            onChange={e => setPlatform(e.target.value === 'windows' ? 'windows' : 'linux')}>
            <option value="linux">Linux</option>
            <option value="windows">Windows</option>
          </select>
        </label>
        {workerManagement && <label className="flex items-center gap-2">
          <input type="checkbox" checked={plugins} disabled={pending} onChange={event => setPlugins(event.target.checked)} />
          {platform === 'windows' ? 'Поддержка Sirena' : 'Управление плагинами из панели'}
        </label>}
        <p className="text-muted">{!plugins ? 'Только мониторинг системных метрик по HTTPS.' : platform === 'windows'
          ? 'Windows x64 и ARM64. Служба получит доступ к журналам событий и заданиям Defender. Мониторинг и запуск проверок доступны в Sirena.'
          : 'Одна установка для всех официальных плагинов. Панель сможет устанавливать и обновлять их с правами root без SSH, включая установку Docker при необходимости. Нужны systemd, Python 3 и доступ к raw.githubusercontent.com.'}</p>
        <p className="text-xs text-muted">Установка также разрешает обновление агента из панели. Агент получает проверенную сборку из официального релиза GitHub.</p>
        <Field label="Название сервера" maxLength={100} required value={name} onChange={(e) => setName(e.target.value)} />
        <Field label="Адрес панели" type="url" required pattern="https://.+" value={url} onChange={(e) => setUrl(e.target.value)} />
        <p className="text-xs text-muted">Укажите доступный с сервера HTTPS-адрес панели с доверенным сертификатом, без пути и параметров.</p>
        {error && <p role="alert" className="text-bad">{error}</p>}
        <Button type="submit" tone="primary" disabled={pending || !name.trim()}>{pending ? 'Готовим скрипт…' : 'Получить скрипт установки'}</Button>
      </form>}
    </div>
  </ModalShell>;
}

type InventoryServer = Pick<Server, 'id' | 'name' | 'host' | 'remote_panel_id'>;

export function ServerAgent({ host, refresh, pendingUpdates, requestUpdate, available, names, expanded = false, linked = false, serverName, onChanged }: {
  expanded?: boolean;
  linked?: boolean;
  serverName?: string;
  onChanged?: () => void;
  host: MonitoredHost;
  refresh: () => void;
  pendingUpdates: number[];
  requestUpdate: (id: number) => Promise<void>;
  available: InventoryServer[];
  names: Map<number, string>;
}) {
  const [open, setOpen] = useState(expanded);
  const { confirm, toast } = useFeedback();
  const [pending, setPending] = useState(false);
  const [sshSelection, setSshSelection] = useState('');
  const sshUpgrade = host.kind === 'agent' ? host.sshUpgrade : undefined;
  const busy = pending || pendingUpdates.includes(host.id) || sshUpgrade?.state === 'running';
  const sshIds = host.kind === 'agent' ? sshUpgrade?.serverIds.filter(id => host.serverIds.includes(id)) ?? [] : [];
  const sshId = sshIds.length === 1 ? sshIds[0] : sshIds.find(id => id === Number(sshSelection));
  const [upgrade, setUpgrade] = useState('');
  const [panelUrl,setPanelUrl] = useState(window.location.origin);
  const update = host.kind === 'agent' ? host.update : undefined;
  const updating = update?.state === 'queued' || update?.state === 'running';
  const [selected, setSelected] = useState('');
  const m = host.metrics;
  const windows = m?.platform === 'windows';
  const candidate = available.find(server => server.id === Number(selected));
  async function link(id: number, linked: boolean) {
    setPending(true);
    try {
      await hostsApi.link(host.id, id, linked);
      setSelected('');
      onChanged?.();
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось изменить привязку сервера', 'error');
    } finally {
      setPending(false);
    }
  }
  async function changeInterval(seconds: number) {
    setPending(true);
    try {
      await hostsApi.setInterval(host.id, seconds);
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось изменить интервал отправки метрик', 'error');
    } finally {
      setPending(false);
    }
  }
  async function installUpdate() {
    if (!host.online || !update?.available || updating || busy) return;
    if (!await confirm({
      title: 'Обновить агент?',
      message: host.name + ' · ' + update.release + ' → ' + update.latest + '. Служба перезапустится. Если новая версия не подтвердит связь с панелью, установщик попробует вернуть прежнюю сборку.',
      confirmLabel: 'Обновить агент',
    })) return;
    try {
      await requestUpdate(host.id);
      toast('Задание создано. Агент получит его при следующем подключении.');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось обновить агент', 'error');
    }
  }
  async function installBySsh() {
    if (!host.online || !sshId || busy || update) return;
    if (!await confirm({
      title: 'Обновить агент по SSH?',
      message: 'Хост «' + host.name + '» · ' + (names.get(sshId) ?? 'сервер') + ' №' + sshId +
        '. Панель использует сохранённый доступ SSH, проверит регистрацию и перезапустит службу агента. Следующие обновления будут доступны без SSH.',
      confirmLabel: 'Обновить по SSH',
    })) return;
    setPending(true);
    try {
      await hostsApi.sshUpgrade(host.id, sshId, panelUrl.trim());
      toast('Обновление по SSH запрошено', 'success');
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось запустить обновление по SSH', 'error');
    } finally { setPending(false); }
  }
  async function enableSirena() {
    if (busy || !await confirm({
      title: 'Включить Сирену на «' + host.name + '»?',
      message: 'Windows-агент будет передавать показатели защиты и счётчики событий. Параметры мониторинга сохранятся.',
      confirmLabel: 'Включить',
    })) return;
    setPending(true);
    try {
      await hostsApi.enableWindowsSirena(host.id);
      toast('Сирена включена. Данные появятся после следующего замера.', 'success');
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось включить Сирену', 'error');
    } finally { setPending(false); }
  }
  async function prepareUpdate(onlyUpdates: boolean) {
    setPending(true);
    try { setUpgrade((await hostsApi.helper(host.id, panelUrl.trim(), windows ? 'windows' : 'linux',onlyUpdates)).command); }
    catch (e) { toast(e instanceof Error ? e.message : 'Не удалось получить команду', 'error'); }
    finally { setPending(false); }
  }
  async function revoke() {
    if (!await confirm({
      title: 'Отозвать доступ агента?',
      message: 'Агент «' + host.name + '» отключится от панели. Привязанные серверы сохранятся. Служба останется на сервере. Для повторного подключения понадобится новое приглашение.',
      danger: true, confirmLabel: 'Отозвать доступ',
    })) return;
    setPending(true);
    try {
      await hostsApi.revoke(host.id);
      onChanged?.();
      toast('Доступ агента отозван', 'success');
      refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось отозвать доступ агента', 'error');
    } finally {
      setPending(false);
    }
  }
  return <div className="flex flex-wrap items-center gap-3 py-3 text-sm min-w-0">
    <div className="flex-1 min-w-0 basis-56 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {!linked && <strong className="break-all">{host.name}</strong>}
        {!linked && <StatusBadge>{host.kind === 'local' ? 'Панель · Локальный' : windows ? 'Агент Windows' : 'Агент'}</StatusBadge>}
        <StatusBadge tone={host.online ? 'ok' : 'warn'}>{linked && 'Агент · '}{host.online ? 'На связи' : 'Нет связи'}</StatusBadge>
      </div>
      <p className="font-mono break-all text-xs text-muted">{linked && host.name !== serverName && host.name + ' · '}{host.hostname} {m && '· ' + m.arch + ' · ' + m.version}</p>
      {host.kind === 'agent' && host.connected !== undefined && <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span>HTTPS · {host.online ? 'метрики поступают' : 'нет свежих данных'}</span>
        <span>WSS · {host.connected ? windows ? 'сигналы' : 'на связи' : 'нет связи'}</span>
        {m?.cpuPercent != null && !linked && <span>ЦП · {m.cpuPercent}%</span>}
      </div>}
      <p className="text-xs text-muted">Последняя связь · {new Date(host.lastSeen).toLocaleString('ru-RU')}</p>
      {update && <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="text-xs text-muted">Сборка агента · {update.release}</span>
        {updating ? <span role="status"><StatusBadge tone="warn">
          {update.state === 'queued' ? 'В очереди' : 'Обновление агента'}{update.requested && ' · ' + update.requested}
        </StatusBadge></span>
          : update.available ? <Button tone="primary" disabled={busy || !host.online} onClick={installUpdate}>Обновить агент до {update.latest}</Button>
          : <StatusBadge tone="ok">Агент актуален</StatusBadge>}
        {update.available && !updating && ['failed','denied','expired','cancelled','unknown'].includes(update.state) &&
          <p role="status" className="basis-full text-xs text-warn">{update.state === 'unknown'
            ? 'Нет подтверждения. Сверьте сборку перед повтором.' : 'Обновление не завершено. Проверьте связь с GitHub и журнал службы.'}</p>}
      </div>}
    </div>
    {!linked && (m ? <dl className="grid grid-cols-2 min-w-0 sm:grid-cols-4 gap-3 text-xs wrap-anywhere">
      {[
        windows ? ['Режим', host.kind === 'agent' && host.sirenaAvailable ? 'Мониторинг и Sirena' : 'Мониторинг'] : ['Нагрузка за 1 мин', m.load1?.toFixed(2) ?? '—'],
        ['Доступно ОЗУ', formatBytes(m.memoryAvailableBytes) + ' / ' + formatBytes(m.memoryTotalBytes)],
        ['Свободно на диске', m.diskTotalBytes ? formatBytes(m.diskFreeBytes) + ' / ' + formatBytes(m.diskTotalBytes) : '—'],
        ['Время работы', Math.floor(m.uptimeSeconds / 3600) + ' ч ' + Math.floor(m.uptimeSeconds % 3600 / 60) + ' мин'],
      ].map(([label, value]) => <div key={label}><dt className="text-muted">{label}</dt><dd className="mt-1 font-mono">{value}</dd></div>)}
    </dl> : <span className="text-muted">Метрик пока нет</span>)}
    {host.kind === 'agent' && <Button aria-expanded={open} onClick={() => setOpen(!open)}>
      Управление агентом <ChevronDown size={16} className={open ? 'rotate-180' : ''} />
    </Button>}
    {open && host.kind === 'agent' && <div className="flex flex-wrap basis-full min-w-0 gap-4 border-t border-line pt-3">
    <div className="flex items-center flex-wrap gap-3">
      <label className="text-xs text-muted">Отправка метрик
        <select className="control-field block mt-1 text-ink" aria-label={'Отправка метрик · ' + host.name}
          value={host.intervalSeconds} disabled={busy} onChange={(e) => void changeInterval(Number(e.target.value))}>
          {[10, 20, 60].map(sec => <option key={sec} value={sec}>Каждые {sec} с</option>)}
        </select>
      </label>
      {host.desiredRevision !== host.appliedRevision && <StatusBadge tone="warn">Ждём подтверждения агента</StatusBadge>}
      <Button tone="danger" disabled={busy} onClick={revoke}>Отозвать доступ</Button>
    </div>
    {host.limits && <AgentResources host={host} refresh={refresh} />}
    {(available.length > 0 || host.serverIds.length > 0) && (
      <div className="basis-full min-w-0 flex flex-wrap items-center gap-2">
        <p className="basis-full text-xs text-muted">Привяжите только записи этой машины. {windows ? 'Привязка доступна для учёта серверов.' : 'Их плагины появятся в разделе заданий.'} Доступ по SSH сохранится.</p>
        {host.serverIds.map(id => {
          const label = names.get(id) ?? 'Сервер №' + id;
          return <span key={id} className="inline-flex items-center gap-1 pl-3 bg-soft rounded-lg max-w-full">
            <span className="break-all">{label}</span>
            <IconButton aria-label={'Отвязать · ' + label} disabled={busy} onClick={() => link(id, false)}><X size={15} /></IconButton>
          </span>;
        })}
        {!!available.length && <>
          <div className="w-full sm:w-72 min-w-0">
            <select className="control-field" aria-label={'SSH-сервер · ' + host.name} value={candidate ? selected : ''}
              disabled={busy} onChange={(e) => setSelected(e.target.value)}>
              <option value="">Выберите SSH-сервер</option>
              {available.map(server => <option key={server.id} value={server.id}>{server.name} · {server.host} · №{server.id}</option>)}
            </select>
          </div>
          <Button disabled={busy || !candidate} onClick={() => candidate && link(candidate.id, true)}>Привязать</Button>
        </>}
      </div>
    )}
    {sshUpgrade && sshUpgrade.state !== 'idle' &&
      <p className="basis-full" role="status"><StatusBadge tone={sshUpgrade.state === 'failed' ? 'bad' : sshUpgrade.state === 'running' ? 'warn' : 'ok'}>
        {sshUpgrade.message}
      </StatusBadge></p>}
    {!update && sshIds.length > 0 && sshUpgrade && sshUpgrade.state !== 'running' && sshUpgrade.state !== 'succeeded' &&
      <form className="basis-full min-w-0 flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); void installBySsh(); }}>
        <label className="min-w-0 flex-1 basis-52 text-muted">Сохранённый доступ SSH
          <select className="control-field mt-1.5 w-full text-ink" value={sshId ?? ''} disabled={busy}
            onChange={e => setSshSelection(e.target.value)}>
            {sshIds.length > 1 && <option value="">Выберите сервер</option>}
            {sshIds.map(id => <option key={id} value={id}>{names.get(id) ?? 'Сервер'} · №{id}</option>)}
          </select>
        </label>
        <div className="min-w-0 flex-1 basis-60">
          <Field label="Адрес панели при регистрации" type="url" required pattern="https://.+" disabled={busy}
            value={panelUrl} onChange={e => { setPanelUrl(e.target.value); setUpgrade(''); }} />
        </div>
        <Button type="submit" tone="primary" disabled={!host.online || !sshId || busy}>Обновить агент по SSH</Button>
        <p className="basis-full text-xs text-muted">{!host.online && 'Дождитесь подключения агента. '}{windows ? 'Нужен доступ по SSH с правами администратора Windows и PowerShell.' : 'Нужен доступ по SSH от root или sudo без пароля.'} Права плагинов сохранятся.</p>
      </form>}
    {host.kind === 'agent' && m && (!update || (workerManagement && windows && (!host.sirenaAvailable || host.sirenaResponse === false))) &&
      <details className="basis-full text-sm space-y-2">
        <summary className="text-brand cursor-pointer">{!update ? sshIds.length ? 'Обновить вручную' : 'Подключить обновления из панели' : host.sirenaAvailable ? 'Настроить проверки Defender' : 'Подключить Sirena для Windows'}</summary>
        <p className="text-xs text-muted">Выполните один раз на этой машине {windows ? 'в PowerShell администратора' : 'в терминале Linux'}. Регистрация сохранится. Для следующих обновлений достаточно кнопки в панели.</p>
        <Field label="Адрес панели для обновления" type="url" disabled={busy} value={panelUrl} onChange={e => { setPanelUrl(e.target.value); setUpgrade(''); }} />
        <div className="flex flex-wrap gap-2">
          {!update && <Button disabled={busy} onClick={() => prepareUpdate(true)}>Только обновления агента</Button>}
          {workerManagement && windows && <Button disabled={busy} onClick={() => prepareUpdate(false)}>Обновления, аудит и проверки Defender</Button>}
        </div>
        {upgrade && <AgentCommand label="Команда обновления" value={upgrade} />}
      </details>}
    {workerManagement && host.kind === 'agent' && windows && host.sirenaAvailable &&
      <div className="basis-full flex items-center gap-3 text-sm">
        <span>Сирена</span>
        {host.sirenaEnabled === undefined ? <span className="text-muted">Установите плагин в каталоге панели</span>
          : host.sirenaEnabled ? <StatusBadge tone="ok">Мониторинг включён</StatusBadge>
          : <Button disabled={busy || !host.online} onClick={enableSirena}>Включить</Button>}
      </div>}
    {host.kind === 'agent' && !windows && <AgentManagementPanel host={host} names={names} busy={busy} />}
    </div>}
  </div>;
}
