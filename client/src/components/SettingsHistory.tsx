import { useState } from 'react';
import { API_BASE, json, request } from '../api/client';

interface Revision { id: number; actor: string; fields: string[]; comment: string; created_at: string }
const labels: Record<string, string> = {
  public_url: 'Публичный адрес', title: 'Название', description: 'Описание',
  update_interval: 'Частота обновления', remind_days: 'Дни до окончания', remind_usage: 'Расход трафика',
  announce: 'Объявление', announce_url: 'Ссылка объявления', support_url: 'Поддержка', support_email: 'Почта',
  web_page_url: 'Сайт', sort_order: 'Сортировка', hide_url: 'Скрытие ссылки', clash_auto: 'Автовыбор',
};
const display = (value: unknown) => value === true ? 'Да' : value === false ? 'Нет' : String(value ?? '') || '—';
const button = 'rounded-lg btn-press border border-line px-3 py-2 text-sm disabled:opacity-50';

export function SettingsHistory({ scope, current, onDraft, fields }: {
  fields?: Record<string,string>;
  scope: 'panel' | 'appearance' | 'budgets';
  current: object;
  onDraft: (values: Record<string, unknown>) => void;
}) {
  const allowed = (key: string) => !fields || Object.hasOwn(fields,key);
  const label = (key: string) => fields?.[key] ?? labels[key] ?? key;
  const base = `${API_BASE}/settings/history/${scope}`;
  const [rows, setRows] = useState<Revision[]>([]);
  const [preview, setPreview] = useState<{ row: Revision; values: Record<string, unknown> } | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await fn(); }
    catch (err) { setError(err instanceof Error ? err.message : 'История недоступна'); }
    finally { setBusy(false); }
  };
  const load = () => run(async () => {
    setPreview(null);
    const items = await request<Revision[]>(base, {}, 'Не удалось получить историю');
    setRows(items.map(row => ({...row,fields:row.fields.filter(allowed)})).filter(row => row.fields.length));
  });
  const select = (row: Revision) => run(async () => {
    setPreview(null);
    const values = await request<Record<string, unknown>>(`${base}/${row.id}`, {}, 'Не удалось открыть версию');
    setPreview({ row, values: Object.fromEntries(Object.entries(values).filter(([key]) => allowed(key))) });
    setComment(row.comment);
  });
  const saveComment = () => run(async () => {
    if (!preview) return;
    await request(`${base}/${preview.row.id}/comment`, { method: 'PUT', ...json({ comment }) }, 'Не удалось записать комментарий');
    const row = { ...preview.row, comment: comment.trim() };
    setRows(rows.map(item => item.id === row.id ? row : item));
    setPreview({ ...preview, row });
    setComment(row.comment);
  });
  const draft = current as Record<string, unknown>;
  const diff = preview ? Object.entries(preview.values).filter(([key, value]) => display(draft[key]) !== display(value)) : [];
  return <details className="text-sm space-y-3" onToggle={e => { if (e.currentTarget.open) void load(); }}>
    <summary className="cursor-pointer py-2 text-muted">История настроек за 30 дней</summary>
    {error && <p role="alert" className="text-bad">{error}</p>}
    {busy && <p role="status" className="text-muted">Загрузка…</p>}
    {!busy && !error && !rows.length && <p className="text-muted">Изменений пока нет</p>}
    <div className="max-h-52 overflow-y-auto divide-y divide-line">
      {rows.map(row => <button key={row.id} type="button" disabled={busy} onClick={() => void select(row)}
        className="block w-full text-left py-2 hover:bg-soft break-words" aria-pressed={preview?.row.id === row.id}>
        <span className="text-xs font-mono text-muted">{new Date(row.created_at).toLocaleString('ru-RU')} · {row.actor}</span>
        <span className="block">{row.fields.map(label).join(', ')}</span>
        {row.comment && <span className="block text-xs text-muted">{row.comment}</span>}
      </button>)}
    </div>
    {preview && <div className="space-y-3 rounded-lg border border-line p-3">
      <p>До изменения от {new Date(preview.row.created_at).toLocaleString('ru-RU')}</p>
      {diff.length ? diff.map(([key, value]) => <div key={key} className="break-all text-xs">
        <p className="font-medium">{label(key)}</p>
        <span className="text-muted">{display(draft[key])}</span> → {display(value)}
      </div>) : <p className="text-muted">Версия совпадает с формой</p>}
      <label className="block text-xs text-muted">Комментарий к изменению
        <textarea maxLength={300} value={comment} onChange={e => setComment(e.target.value)}
          className="block mt-1 p-2 text-sm text-ink border border-line rounded-lg w-full bg-paper" />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy || comment.trim() === preview.row.comment} onClick={() => void saveComment()}>Записать комментарий</button>
        <button type="button" className={button} disabled={busy || !diff.length} onClick={() => onDraft(preview.values)}>Подставить в форму</button>
      </div>
      <p className="text-xs text-muted">Подстановка заменит несохранённые поля. Для применения нажмите «Сохранить».</p>
    </div>}
  </details>;
}
