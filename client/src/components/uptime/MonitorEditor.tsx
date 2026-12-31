import { useState, type ComponentProps, type FormEvent } from 'react';
import { api } from '../../api';
import type { UptimeMonitor, UptimeMonitorInput, UptimeMonitorType } from '../../types';
import { ModalShell } from '../ui/Modal';
import { useFeedback } from '../ui/feedback-context';

export type MonitorDraft = { monitor: UptimeMonitor } | { preset?: Partial<UptimeMonitorInput> };
interface Props {
  draft: MonitorDraft;
  onClose: () => void;
  onSaved: (monitor: UptimeMonitor) => void;
}

const inputClass = 'w-full bg-paper border border-line rounded-lg px-3 py-2 text-xs text-ink';

function Field({ id, label, mono, ...props }: ComponentProps<'input'> & { label: string; mono?: boolean }) {
  return (
    <div>
      <label htmlFor={id} className="block text-xs text-muted mb-1">{label}</label>
      <input id={id} type="text" {...props} className={mono ? inputClass + ' font-mono' : inputClass} />
    </div>
  );
}

function initialForm(draft: MonitorDraft): UptimeMonitorInput {
  if (!('monitor' in draft)) return {
    name: '', component_group: null, type: 'http', target: 'https://', port: null, interval_sec: 60,
    timeout_ms: 10000, expected_status: 200, keyword: '', check_ssl: true, server_id: null,
    notify_telegram: true, enabled: true, ...draft.preset,
  };
  const m = draft.monitor;
  // Результаты замеров и состояние обслуживания не входят в запрос редактирования.
  return {
    name: m.name, component_group: m.component_group ?? null, type: m.type, target: m.target, port: m.port,
    interval_sec: m.interval_sec, timeout_ms: m.timeout_ms, expected_status: m.expected_status,
    keyword: m.keyword ?? '', check_ssl: Boolean(m.check_ssl), server_id: m.server_id,
    notify_telegram: Boolean(m.notify_telegram), enabled: Boolean(m.enabled),
  };
}

export function MonitorEditor({ draft, onClose, onSaved }: Props) {
  const { toast } = useFeedback();
  const [form, setForm] = useState(() => initialForm(draft));
  const [saving, setSaving] = useState(false);
  const editing = 'monitor' in draft ? draft.monitor : null;
  const title = editing ? 'Редактировать проверку' : 'Новая проверка доступности';
  const http = form.type === 'http';
  const tcp = form.type === 'tcp';

  function changeType(type: UptimeMonitorType) {
    setForm({
      ...form, type,
      target: type === 'http' && !form.target.startsWith('http') ? 'https://' : form.target,
      port: type === 'tcp' ? (form.port ?? 443) : null,
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const payload: UptimeMonitorInput = {
        ...form,
        port: tcp ? Number(form.port) : null,
        keyword: http ? form.keyword?.trim() || null : null,
        component_group: form.component_group?.trim() || null,
      };
      const result = editing
        ? await api.updateUptimeMonitor(editing.id, payload)
        : await api.createUptimeMonitor(payload);
      toast(editing ? 'Проверка обновлена' : 'Проверка добавлена', 'success');
      onSaved(result);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Не удалось сохранить проверку', 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell onClose={onClose} label={title}>
      <div className="bg-card border border-line rounded-2xl shadow-pop w-full max-w-lg p-5 space-y-4">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        <form onSubmit={save} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field id="uptime-name" label="Название" required maxLength={80} value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Мой сайт или сервис" />
            <div>
              <label htmlFor="uptime-type" className="block text-xs text-muted mb-1">Тип проверки</label>
              <select id="uptime-type" value={form.type} className={inputClass}
                onChange={e => changeType(e.target.value as UptimeMonitorType)}>
                <option value="http">HTTP / HTTPS</option>
                <option value="tcp">TCP-порт</option>
                <option value="dns">DNS-запись</option>
              </select>
            </div>
          </div>
          <Field id="uptime-component-group" label="Группа на статус-странице" maxLength={64}
            value={form.component_group ?? ''} onChange={e => setForm({ ...form, component_group: e.target.value })}
            placeholder="Например, сайты клиентов" />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className={tcp ? 'sm:col-span-2' : 'sm:col-span-3'}>
              <Field id="uptime-target" label={http ? 'URL' : tcp ? 'Хост или IP' : 'Домен'} mono required
                value={form.target} onChange={e => setForm({ ...form, target: e.target.value })}
                placeholder={http ? 'https://example.com' : '1.2.3.4'} />
            </div>
            {tcp && <Field id="uptime-port" label="Порт" type="number" mono required min={1} max={65535}
              value={form.port ?? ''} onChange={e => setForm({ ...form, port: Number(e.target.value) })} />}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <Field id="uptime-interval" label="Интервал (сек)" type="number" mono min={15} max={3600}
              value={form.interval_sec ?? 60} onChange={e => setForm({ ...form, interval_sec: Number(e.target.value) })} />
            <Field id="uptime-timeout" label="Таймаут (мс)" type="number" mono min={1000} max={30000} step={500}
              value={form.timeout_ms ?? 10000} onChange={e => setForm({ ...form, timeout_ms: Number(e.target.value) })} />
            {http && <Field id="uptime-expected-status" label="Ожидаемый код" type="number" mono min={100} max={599}
              value={form.expected_status ?? 200} onChange={e => setForm({ ...form, expected_status: Number(e.target.value) })} />}
          </div>
          {http && <Field id="uptime-keyword" label="Ключевое слово в ответе (необязательно)" mono maxLength={200}
            value={form.keyword ?? ''} onChange={e => setForm({ ...form, keyword: e.target.value })} placeholder="Например: ok" />}
          <div className="flex flex-wrap gap-4 pt-1">
            {http && <label className="inline-flex items-center gap-2 text-xs text-ink cursor-pointer">
              <input type="checkbox" checked={Boolean(form.check_ssl)}
                onChange={e => setForm({ ...form, check_ssl: e.target.checked })} />
              <span>Проверять срок SSL</span>
            </label>}
            <label className="inline-flex items-center gap-2 text-xs text-ink cursor-pointer">
              <input type="checkbox" checked={Boolean(form.notify_telegram)}
                onChange={e => setForm({ ...form, notify_telegram: e.target.checked })} />
              <span>Уведомлять в Telegram</span>
            </label>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose}
              className="px-3.5 py-2 rounded-lg text-xs font-medium bg-soft border border-line text-ink btn-press">
              Отмена
            </button>
            <button type="submit" disabled={saving}
              className="px-4 py-2 rounded-lg text-xs font-semibold bg-brand text-on-accent btn-press">
              {saving ? 'Сохранение…' : editing ? 'Сохранить' : 'Добавить'}
            </button>
          </div>
        </form>
      </div>
    </ModalShell>
  );
}
