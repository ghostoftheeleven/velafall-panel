import { useServerReboot } from '../hooks/useServerReboot';
import { ConvertToAgent } from './ConvertToAgent';
import { profile } from '#profile/index';
import React, { useState } from 'react';
import {
  Server as ServerIcon,
  Trash2,
  KeyRound,
  Pencil,
  AlertTriangle,
  Copy,
  Power,
  RefreshCw,
  Tag,
  X,
} from 'lucide-react';
import type { Server } from '../types';
import { api } from '../api';
import { ProbeBadges } from './ProbeBadges';
import { NodeResources } from './NodeResources';
import { useFeedback } from './ui/feedback-context';
import { SERVER_INDICATOR_BADGE, SERVER_INDICATOR_LABEL, serverIndicator } from '../serverHealth';
import { copyToClipboard } from '../utils';

interface NodeDetailsProps {
  server: Server;
  /** Показывать блок ресурсов внутри карточки (false — когда NodeResources вынесен в отдельный блок) */
  showResources?: boolean;
  /** Показывать плитку «Установленные сервисы» (false — когда они уже показаны в боковой колонке) */
  showServices?: boolean;
  /** Локальные админ-действия над сервером (настройки, SSH-тест, удаление, перезагрузка) */
  canManageServer?: boolean;
  /** Перезагрузка ОС доступна только администратору; оператору сервер отвечает 403 */
  canReboot?: boolean;
  /** POST /api/servers/:id/sync — разрешённая оператору синхронизация отдельной ноды */
  canSyncServer?: boolean;
  /** PUT /api/servers/:id/tags — разрешённое оператору редактирование тегов отдельной ноды */
  canEditTags?: boolean;
  onServerDeleted: (id: number) => void;
  onEditServer: (server: Server) => void;
  onServerChanged: () => void;
}

const actionButton =
  'flex items-center gap-1.5 bg-soft hover:bg-soft-2 text-ink text-xs font-medium px-3 py-2 rounded-lg border border-line transition disabled:opacity-50';

/**
 * Карточка выбранного сервера (только функционал ядра панели: состояние, SSH, настройки и ресурсы).
 * Всё управление VPN и сервисами плагинов находится в рабочих областях соответствующих плагинов.
 */
export const NodeDetails: React.FC<NodeDetailsProps> = ({
  server,
  showResources = true,
  showServices = true,
  canManageServer = true,
  canReboot = true,
  canSyncServer = false,
  canEditTags = false,
  onServerDeleted,
  onEditServer,
  onServerChanged,
}) => {
  const { toast, confirm } = useFeedback();
  const [busySsh, setBusySsh] = useState(false);
  const { reboot, rebooting } = useServerReboot();
  const busyReboot = rebooting.includes(server.id);
  const [busySync, setBusySync] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [tagDraft, setTagDraft] = useState<string[]>(server.tags ?? []);
  const [busyTags, setBusyTags] = useState(false);


  const handleTestSsh = async () => {
    setBusySsh(true);
    try {
      const res = await api.testSsh(server.id);
      toast(res.message ?? 'SSH-подключение работает', 'success');
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusySsh(false);
    }
  };

  const handleSync = async () => {
    setBusySync(true);
    try {
      if (!api.syncServer) return;
      const result = await api.syncServer(server.id);
      if (!result.success) {
        toast(result.error ?? 'Не удалось синхронизировать ноду', 'error');
        return;
      }
      toast('Нода синхронизирована', 'success');
      onServerChanged();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusySync(false);
    }
  };

  const openTagEditor = () => {
    if (!tagsOpen) {
      setTagDraft(server.tags ?? []);
      setTagInput('');
    }
    setTagsOpen((open) => !open);
  };

  const addDraftTags = () => {
    const parts = tagInput.split(',').map((tag) => tag.trim()).filter(Boolean);
    if (parts.length === 0) return;
    const next = [...tagDraft];
    for (const tag of parts) {
      if (tag.length > 32) {
        toast('Длина тега не должна превышать 32 символа', 'error');
        return;
      }
      if (next.some((existing) => existing.toLowerCase() === tag.toLowerCase())) continue;
      if (next.length >= 16) {
        toast('Не более 16 тегов на сервер', 'error');
        return;
      }
      next.push(tag);
    }
    setTagDraft(next);
    setTagInput('');
  };

  const saveTags = async () => {
    setBusyTags(true);
    try {
      await api.updateServerTags(server.id, tagDraft);
      toast('Теги ноды сохранены', 'success');
      setTagsOpen(false);
      onServerChanged();
    } catch (err: any) {
      toast(err.message, 'error');
    } finally {
      setBusyTags(false);
    }
  };

  const hasSsh = !!(server.has_ssh_key || server.has_ssh_password);
  const canCopySsh = hasSsh && server.remote_panel_id === null && typeof server.ssh_user === 'string' && typeof server.ssh_port === 'number';
  const handleCopySsh = async () => {
    if (!canCopySsh) return;
    const user = server.ssh_user || 'root';
    const command = server.ssh_port === 22 ? `ssh ${user}@${server.host}` : `ssh -p ${server.ssh_port} ${user}@${server.host}`;
    if (await copyToClipboard(command)) toast('Команда SSH скопирована', 'success');
    else toast('Не удалось скопировать команду SSH', 'error');
  };

  const handleDelete = async () => {
    if (!(await confirm({ title: 'Удалить сервер?', message: `Удалить сервер "${server.name}" из панели вместе со всеми его клиентами?`, danger: true, confirmLabel: 'Удалить' }))) return;
    const protocolName = server.protocol && profile.providerFor?.(server.protocol)?.name;
    const badges = server.plugin_badges ?? [];
    const managedServices = [
      ...(protocolName && server.status !== 'uninstalled' && !badges.includes(protocolName) ? [protocolName] : []),
      ...badges,
    ];
    const teardown = managedServices.length > 0 && (await confirm({
      title: 'Остановить службы на ноде?',
      message:
        `Остановить и удалить ${managedServices.join(' и ')} на самой ноде?\n\n` +
        '«Остановить» — выбранные службы будут отключены.\n' +
        '«Только из панели» — удалить ноду из панели, установленные службы продолжат работать.',
      danger: true,
      confirmLabel: 'Остановить',
      cancelLabel: 'Только из панели',
    }));
    try {
      await api.deleteServer(server.id, { teardown });
      onServerDeleted(server.id);
    } catch (err: any) {
      if (teardown && (await confirm({ message: `${err.message}\n\nУдалить сервер из панели принудительно?`, danger: true, confirmLabel: 'Удалить принудительно' }))) {
        try {
          await api.deleteServer(server.id, { force: true });
          onServerDeleted(server.id);
        } catch (e: any) {
          toast(e.message, 'error');
        }
      } else {
        toast(err.message, 'error');
      }
    }
  };

  const partner = server.remote_panel_id !== null;
  const badges = server.plugin_badges ?? [];
  const showSshPort = hasSsh && server.ssh_port != null;
  const indicator = serverIndicator(server);
  const initialTags = server.tags ?? [];
  const tagsDirty = tagDraft.length !== initialTags.length || tagDraft.some((tag, index) => tag !== initialTags[index]);
  const showSync = !!profile.protocolUpdate && !partner && canSyncServer && server.status !== 'uninstalled' && server.status !== 'installing';
  const showTags = !partner && canEditTags;

  return (
    <div className="space-y-4">
      {/* Заголовок */}
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-soft border border-line flex items-center justify-center flex-shrink-0">
          <ServerIcon className="w-4 h-4 text-muted" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-semibold text-ink tracking-tight break-all">{server.name}</h2>
            {!partner && <span className="text-xs font-medium text-brand">{server.agent_managed ? 'Агент' : hasSsh ? 'SSH' : ''}</span>}
            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ${SERVER_INDICATOR_BADGE[indicator]}`}>
              <span className="w-1.5 h-1.5 rounded-full bg-current" />
              {SERVER_INDICATOR_LABEL[indicator]}
            </span>
          </div>
          <div className="flex items-center gap-2 mt-0.5 min-w-0">
            <div className="text-xs text-muted font-mono break-all min-w-0">{server.host}</div>
            {canCopySsh && (
              <button
                type="button"
                onClick={handleCopySsh}
                aria-label="Скопировать команду SSH"
                title="Скопировать команду SSH"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-paper hover:bg-soft border border-line text-xs text-muted hover:text-ink transition shrink-0"
              >
                <Copy className="w-3 h-3" />
                <span>SSH</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Ошибка связи с хостом и ошибка установленного сервиса — это независимые состояния */}
      {server.monitor_error && indicator === 'bad' && (
        <div className="bg-bad-soft border border-line rounded-xl p-3 flex items-start gap-2 text-xs text-bad">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <p className="break-all">Ошибка связи: {server.monitor_error}</p>
        </div>
      )}
      {server.last_error && server.status !== 'uninstalled' && server.last_error !== server.monitor_error && (
        <div className="bg-warn-soft border border-line rounded-xl p-3 flex items-start gap-2 text-xs text-warn">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <p className="break-all">Последняя ошибка сервиса: {server.last_error}</p>
        </div>
      )}

      {/* Основные действия ядра и отдельные операции, разрешённые оператору серверной RBAC-моделью */}
      {(canManageServer || showSync || showTags) && (
      <div className="flex flex-wrap items-center gap-2">
        {canManageServer && (partner ? (
          <span className="text-xs text-warn bg-warn-soft border border-line px-3 py-1.5 rounded-lg">Нода партнёра · {server.remote_panel_name}</span>
        ) : (
          <>
            {hasSsh && <button type="button" disabled={busySsh} onClick={handleTestSsh} className={actionButton}>
              <KeyRound className="w-3.5 h-3.5 text-muted" />
              <span>{busySsh ? 'Проверка SSH…' : 'Тест SSH'}</span>
            </button>}
            {canReboot && <ConvertToAgent server={server} onChanged={onServerChanged} disabled={busyReboot} />}
            <button type="button" onClick={() => onEditServer(server)} className={actionButton}>
              <Pencil className="w-3.5 h-3.5 text-muted" />
              <span>Настройки сервера</span>
            </button>
          </>
        ))}
        {showSync && (
          <button type="button" disabled={busySync} onClick={handleSync} className={actionButton}>
            <RefreshCw className={`w-3.5 h-3.5 text-muted ${busySync ? 'animate-spin' : ''}`} />
            <span>{busySync ? 'Синхронизация...' : 'Синхронизировать'}</span>
          </button>
        )}
        {showTags && (
          <button type="button" aria-expanded={tagsOpen} onClick={openTagEditor} className={actionButton}>
            <Tag className="w-3.5 h-3.5 text-muted" />
            <span>Теги{initialTags.length > 0 ? ` (${initialTags.length})` : ''}</span>
          </button>
        )}
      </div>
      )}

      {canManageServer && !partner && (
        <div className="flex items-center flex-wrap gap-2 border-t border-line pt-3" role="group" aria-label="Опасные действия">
          {canReboot && (
            <button
              type="button"
              disabled={busyReboot || server.status === 'installing'}
              onClick={() => void reboot(server)}
              className="flex items-center gap-1.5 bg-soft hover:bg-warn-soft text-warn text-xs font-medium px-3 py-2 rounded-lg border border-line transition disabled:opacity-50"
            >
              <Power className={`w-3.5 h-3.5 ${busyReboot ? 'animate-spin' : ''}`} />
              <span>{busyReboot ? 'Перезагрузка…' : 'Перезагрузить ОС'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleDelete}
            className="flex items-center gap-1.5 bg-soft hover:bg-bad-soft text-bad text-xs font-medium px-3 py-2 rounded-lg border border-line transition"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Удалить сервер из панели</span>
          </button>
        </div>
      )}

      {showTags && tagsOpen && (
        <div className="bg-paper border border-line rounded-xl p-3 space-y-3">
          <div className="flex flex-wrap items-center gap-1.5" aria-label="Теги ноды">
            {tagDraft.length === 0 ? (
              <span className="text-xs text-faint">Тегов нет</span>
            ) : tagDraft.map((tag, index) => (
              <span key={`${tag}-${index}`} className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-soft border border-line text-xs text-ink">
                {tag}
                <button
                  type="button"
                  aria-label={`Убрать тег ${tag}`}
                  onClick={() => setTagDraft((draft) => draft.filter((_, itemIndex) => itemIndex !== index))}
                  className="text-muted hover:text-ink transition"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              value={tagInput}
              onChange={(event) => setTagInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  addDraftTags();
                }
              }}
              maxLength={32}
              aria-label="Новый тег"
              placeholder="Новый тег (можно несколько через запятую)"
              className="flex-1 min-w-0 bg-card border border-line rounded-lg px-2.5 py-2 text-xs text-ink placeholder-faint focus:outline-none focus:border-brand"
            />
            <button
              type="button"
              onClick={addDraftTags}
              disabled={!tagInput.trim()}
              className="px-3 py-2 rounded-lg bg-soft hover:bg-soft-2 border border-line text-xs font-medium text-ink transition disabled:opacity-40"
            >
              Добавить тег
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busyTags || !tagsDirty}
              onClick={saveTags}
              className="px-3 py-2 rounded-lg bg-brand text-on-accent text-xs font-semibold btn-press disabled:opacity-40"
            >
              {busyTags ? 'Сохранение...' : 'Сохранить теги'}
            </button>
            <button
              type="button"
              disabled={busyTags}
              onClick={() => {
                setTagDraft(server.tags ?? []);
                setTagInput('');
                setTagsOpen(false);
              }}
              className="px-3 py-2 rounded-lg bg-soft hover:bg-soft-2 border border-line text-xs font-medium text-muted hover:text-ink transition disabled:opacity-40"
            >
              Отмена
            </button>
          </div>
        </div>
      )}

      {/* Базовые реквизиты сервера */}
      {(showSshPort || showServices) && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          {showSshPort && (
            <div className="bg-paper border border-line rounded-lg px-3 py-2">
              <dt className="text-faint">SSH-порт</dt>
              <dd className="font-mono text-ink mt-0.5">{server.ssh_port}</dd>
            </div>
          )}
          {showServices && (
            <div className="bg-paper border border-line rounded-lg px-3 py-2">
              <dt className="text-faint">Установленные сервисы</dt>
              <dd className="text-ink mt-0.5">
                {badges.length > 0 ? badges.join(', ') : <span className="text-faint">нет</span>}
              </dd>
            </div>
          )}
        </dl>
      )}

      {server.probes && server.probes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span>Из стран:</span>
          <ProbeBadges probes={server.probes} showRtt />
        </div>
      )}

      {/* Системные ресурсы и графики истории */}
      {showResources && <NodeResources server={server} />}

      {partner && (
        <div className="bg-paper border border-line rounded-xl p-3 text-xs text-muted">
          Нода предоставлена панелью партнёра «{server.remote_panel_name}». Управление параметрами и обновлениями выполняет владелец.
          {server.status === 'uninstalled' && server.last_error && <span className="block text-warn mt-1">{server.last_error}</span>}
        </div>
      )}

    </div>
  );
};
