import { workerManagement } from '#profile/workers';
import { useEffect, useState } from 'react';
import { RadioTower } from 'lucide-react';
import { hostsApi, type AgentConversion } from '../api/hosts';
import type { Server } from '../types';
import { Button, Field } from './ui/Controls';
import { useFeedback } from './ui/feedback-context';
import { ModalShell } from './ui/Modal';

type Props = { server: Server; onChanged: () => void; disabled?: boolean };

export function ConvertToAgent({ server, onChanged, disabled }: Props) {
  const [open, setOpen] = useState(false);
  if (server.remote_panel_id !== null || server.status === 'installing' || server.installing ||
      (server.agent_managed && !open) || (!server.has_ssh_key && !server.has_ssh_password)) return null;

  return <>
    <button type="button" disabled={disabled} onClick={() => setOpen(true)}
      className="flex items-center gap-1.5 min-h-10 px-3 py-2 text-xs font-medium text-brand bg-brand-soft rounded-lg hover:underline disabled:opacity-50">
      <RadioTower size={15} /> Перевести на агент
    </button>
    {open && <ConversionDialog key={server.id} server={server} onChanged={onChanged} onClose={() => setOpen(false)} />}
  </>;
}

function ConversionDialog({ server, onChanged, onClose }: Props & { onClose: () => void }) {
  const { toast } = useFeedback();
  const [url, setUrl] = useState(window.location.origin);
  const [automatic, setAutomatic] = useState<boolean>(workerManagement);
  const [state, setState] = useState<AgentConversion['state'] | 'checking' | 'starting' | 'unknown'>('checking');
  const [message, setMessage] = useState('');
  const secure = window.location.protocol === 'https:';
  const busy = state === 'starting' || state === 'running' || state === 'checking' || state === 'succeeded';
  const id = server.id;

  function failed(e: unknown) {
    setState('unknown');
    setMessage(e instanceof Error ? e.message : 'Не удалось проверить состояние установки');
  }

  useEffect(() => {
    if (!secure || (state !== 'checking' && state !== 'running')) return;
    let cancelled = false;
    let timer: number;
    async function check() {
      try {
        const response = await hostsApi.conversion(id);
        if (cancelled) return;
        setState(response.state);
        setMessage(state === 'running' && response.state === 'idle'
          ? 'Статус установки сброшен. Проверьте сервер перед повтором.' : response.message);
        if (state === 'running' && response.state === 'running') timer = window.setTimeout(check, 2000);
      } catch (e) {
        if (!cancelled) failed(e);
      }
    }
    void check();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [id, secure, state]);

  useEffect(() => {
    if (state === 'succeeded') {
      toast(message || 'Сервер переведён на агент', 'success');
      onClose();
      onChanged();
    }
  }, [state, message, toast, onClose, onChanged]);

  async function submit() {
    if (busy || !secure) return;
    if (state === 'unknown') {
      setMessage('');
      setState('checking');
      return;
    }
    setState('starting');
    setMessage('');
    try {
      const response = await hostsApi.convert(id, url.trim(), automatic);
      setState(response.state);
      setMessage(response.message);
    } catch (e) {
      failed(e);
    }
  }

  return <ModalShell label="Перевести на агент" onClose={onClose}>
    <form className="bg-card border border-line rounded-2xl p-5 space-y-4 w-full max-w-lg text-sm text-ink max-h-[90vh] overflow-y-auto"
      onSubmit={e => { e.preventDefault(); void submit(); }}>
      <h2 className="font-semibold text-lg">Перевести на агент</h2>
      <p className="break-all font-medium">{server.name} · {server.host}</p>
      <p>Панель подключится по SSH и установит агент со службой управления от root. Для установленного профиля она также подключит исполнитель плагина. Доступ по SSH сохранится.</p>
      {secure ? <>
        <Field label="HTTPS-адрес панели для сервера" type="url" required pattern="https://.+" value={url}
          disabled={busy} onChange={event => setUrl(event.target.value)} />
        <p className="text-xs text-muted">Укажите доступный с ноды адрес этой панели без пути. Требуется доверенный сертификат.</p>
        {workerManagement && <label className="flex items-center gap-2">
          <input type="checkbox" checked={automatic} disabled={busy} onChange={event => setAutomatic(event.target.checked)} />
          Управлять официальными плагинами из панели
        </label>}
        {workerManagement &&         <p className="text-xs text-muted">Панель сможет устанавливать, обновлять и настраивать официальные плагины на этом сервере с правами root. Без этого каждую службу придётся разрешать отдельной командой.</p>}
        {busy && <p role="status">{message || (state === 'checking' ? 'Проверяем состояние…' : 'Подключаем агент…')}</p>}
        {!busy && message && <p role="alert" className="text-bad break-words">{message}</p>}
      </> : <p role="alert">Откройте панель по HTTPS для установки агента.</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>{state === 'running' || state === 'starting' ? 'Свернуть' : 'Закрыть'}</Button>
        {secure && <Button tone="primary" type="submit" disabled={busy}>{state === 'unknown' ? 'Проверить состояние' : 'Установить агент'}</Button>}
      </div>
    </form>
  </ModalShell>;
}
