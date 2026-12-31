import React, { useEffect, useState } from 'react';
import { Copy, Key, Loader2, Plus, Trash2 } from 'lucide-react';
import { profile } from '#profile/index';
import type { ApiKeyInfo, ApiKeyScope } from '../types';
import { api } from '../api';
import { copyToClipboard } from '../utils';
import { useFeedback } from './ui/feedback-context';

const inputClass =
  'w-full bg-paper border border-line rounded-xl px-3.5 py-2 text-ink placeholder-faint focus:outline-none focus:border-brand transition text-sm';

const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'subscribers:read': 'Чтение подписчиков',
  'subscribers:token': 'Токены подписок',
  'subscribers:write': 'Управление подписчиками',
  'servers:read': 'Чтение серверов',
  'uptime:read': 'Чтение Uptime',
  'metrics:read': 'Метрики панели',
};

const ALL_SCOPES: ApiKeyScope[] = ['subscribers:read', 'subscribers:token', 'subscribers:write', 'servers:read', 'uptime:read', 'metrics:read'];

export const ApiKeysCard: React.FC = () => {
  const { toast, confirm } = useFeedback();
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [name, setName] = useState('');
  const available = ALL_SCOPES.filter(scope => !scope.startsWith('subscribers:') || !!profile.extensionFor);
  const [selection, setScopes] = useState<ApiKeyScope[]>(profile.extensionFor ? ['subscribers:read', 'subscribers:write'] : ['servers:read']);
  const scopes = selection.filter(scope => available.includes(scope));
  const [busy, setBusy] = useState(false);
  const [createdKey, setCreatedKey] = useState<{ name: string; key: string } | null>(null);

  const load = async () => {
    try {
      const data = await api.getApiKeys();
      setKeys(data.keys);
    } catch (err: any) {
      toast(err.message, 'error');
    }
  };

  useEffect(() => {
    let active = true;
    api.getApiKeys()
      .then((data) => { if (active) setKeys(data.keys); })
      .catch((err: any) => { if (active) toast(err.message, 'error'); });
    return () => { active = false; };
  }, [toast]);

  const toggleScope = (scope: ApiKeyScope) => {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || scopes.length === 0) return;
    setBusy(true);
    try {
      const res = await api.createApiKey({ name: name.trim(), scopes });
      setCreatedKey({ name: res.record.name, key: res.key });
      setName('');
      await load();
      toast(`API-ключ «${res.record.name}» создан`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (item: ApiKeyInfo) => {
    const ok = await confirm({
      title: `Отозвать ключ «${item.name}»?`,
      message: 'Боты и скрипты с этим ключом сразу потеряют доступ к API панели.',
      danger: true,
      confirmLabel: 'Отозвать',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.revokeApiKey(item.id);
      await load();
      toast(`Ключ «${item.name}» отозван`, 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const copyKey = async (value: string) => {
    // Общий помощник умеет и запасной путь execCommand: по http://IP Clipboard API недоступна
    if (await copyToClipboard(value)) {
      toast('Ключ скопирован', 'success');
    } else {
      toast('Не удалось скопировать — выделите ключ вручную', 'info');
    }
  };

  return (
    <section className="bg-card border border-line rounded-2xl p-6 space-y-4">
      <div className="flex items-center gap-2">
        <Key className="w-5 h-5 text-warn" />
        <div>
          <h3 className="text-base font-semibold text-ink">API-ключи для ботов</h3>
          <p className="text-xs text-muted">Ограниченные ключи для Telegram-ботов и автоматизации без выдачи прав администратора</p>
        </div>
      </div>

      {createdKey && (
        <div className="p-3.5 rounded-xl bg-ok-soft border border-line space-y-2">
          <p className="text-xs text-ok font-medium">
            Ключ «{createdKey.name}» создан. Сохраните его сейчас. Повторно ключ не показывается.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 break-all font-mono text-xs text-ink bg-paper border border-line rounded-lg px-3 py-2 select-all">
              {createdKey.key}
            </code>
            <button
              type="button"
              onClick={() => void copyKey(createdKey.key)}
              aria-label="Скопировать API-ключ"
              className="min-h-10 min-w-10 inline-flex items-center justify-center rounded-lg bg-brand text-on-accent btn-press"
            >
              <Copy className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      <form onSubmit={handleCreate} className="space-y-3">
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            placeholder="Название ключа (например, Telegram-бот)"
            className={inputClass}
          />
          <button
            type="submit"
            disabled={busy || !name.trim() || scopes.length === 0}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg btn-press bg-brand text-on-accent text-sm font-bold disabled:opacity-50 shrink-0"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            <span>Создать ключ</span>
          </button>
        </div>
        <div className="flex flex-wrap gap-3">
          {available.map((scope) => (
            <label key={scope} className="inline-flex items-center gap-2 text-xs text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={scopes.includes(scope)}
                onChange={() => toggleScope(scope)}
              />
              <span>{SCOPE_LABELS[scope]}</span>
            </label>
          ))}
        </div>
      </form>

      <div className="border-t border-line pt-4 space-y-2">
        {keys.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center gap-3 bg-paper border border-line rounded-xl px-3.5 py-2.5 text-xs">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-ink">{item.name}</span>
                <code className="font-mono text-faint">{item.key_prefix}…</code>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-1">
                {item.scopes.map((s) => (
                  <span key={s} className="px-2 py-0.5 rounded bg-soft text-muted">
                    {SCOPE_LABELS[s] ?? s}
                  </span>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleRevoke(item)}
              aria-label={`Отозвать ключ ${item.name}`}
              className="min-h-10 min-w-10 inline-flex items-center justify-center rounded-lg text-bad hover:bg-bad-soft transition"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ))}
        {keys.length === 0 && <p className="text-xs text-faint">Активных API-ключей пока нет.</p>}
      </div>
    </section>
  );
};
