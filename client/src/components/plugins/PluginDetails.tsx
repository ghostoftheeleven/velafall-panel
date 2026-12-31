import React, { useEffect, useState } from 'react';
import { ArrowLeft, ArrowUpCircle, Check, Download, ExternalLink, Globe, History, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { CATEGORY_LABELS, dockerPorts, hasPermissionManifest, permissionLabels, pluginSdkVersion, sdkBadge } from '../../plugins/catalog';
import { getPluginIcon } from '../../plugins/menu';
import type { CatalogPluginItem } from '../../types';
import { useFeedback } from '../ui/feedback-context';
import type { usePluginActions } from './usePluginActions';

interface Props {
  selected: CatalogPluginItem;
  readOnly: boolean;
  onOpenPlugin?: (pluginId: string) => void;
  closeDetails: () => void;
  actions: Pick<ReturnType<typeof usePluginActions>, 'pluginBusy' | 'install' | 'uninstall' | 'rollback'>;
}

type HistoryEntries = Awaited<ReturnType<typeof api.getPluginHistory>>;

export function PluginDetails({ selected, readOnly, onOpenPlugin, closeDetails, actions }: Props) {
  const { toast } = useFeedback();
  const isBusy = actions.pluginBusy(selected.id);
  const permissions = permissionLabels(selected);
  const [history, setHistory] = useState<HistoryEntries | 'loading' | null>(null);

  // История принадлежит открытой карточке. Закрытие отменяет применение позднего ответа.
  useEffect(() => {
    if (history !== 'loading') return;
    let closed = false;
    api.getPluginHistory(selected.id).then(entries => {
      if (!closed) setHistory(entries);
    }).catch(error => {
      if (closed) return;
      setHistory(null);
      toast(error instanceof Error ? error.message : 'Не удалось загрузить историю плагина', 'error');
    });
    return () => { closed = true; };
  }, [history, selected.id, toast]);

  async function reloadHistory() {
    const entries = await api.getPluginHistory(selected.id).catch(() => null);
    if (entries) setHistory(entries);
  }

  return (
    <div className="space-y-5">
      <button
        type="button"
        data-guest-ok
        onClick={closeDetails}
        className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink transition"
      >
        <ArrowLeft className="w-3.5 h-3.5" />
        <span>Назад в каталог</span>
      </button>

      <div className="bg-card border border-line rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="plugin-glyph grid size-11 shrink-0 place-items-center rounded-xl" data-plugin={selected.id}>
                {React.createElement(getPluginIcon(selected), { size: 23 })}
              </span>
              <h2 className="text-xl font-semibold text-ink tracking-tight wrap-anywhere">{selected.name}</h2>
              <span className="text-xs font-mono px-2 py-0.5 rounded bg-soft text-muted">
                v{selected.version}
              </span>
              {selected.kind === 'runtime' && (
                <span className="text-xs font-mono px-2 py-0.5 rounded bg-info-soft text-info">
                  {sdkBadge(selected)}
                </span>
              )}
              <span className="text-xs px-2 py-0.5 rounded bg-soft text-muted">
                {CATEGORY_LABELS[selected.category]}
              </span>
              {selected.installed && (
                <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-ok-soft text-ok font-medium">
                  <Check className="w-3 h-3" />
                  Установлен{selected.installed_version && selected.installed_version !== selected.version ? ` (v${selected.installed_version})` : ''}
                </span>
              )}
            </div>
            <p className="text-sm text-muted">{selected.short_description}</p>
            {selected.module_unavailable && <p role="alert" className="text-sm text-warn">
              Не удалось загрузить файлы плагина. Проверьте доступ к каталогу и повторите установку. Сохранённые профили остаются в базе.
            </p>}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-faint pt-0.5">
              <span>Автор: <span className="text-muted">{selected.author}</span></span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                {selected.repo_builtin ? <ShieldCheck className="w-3.5 h-3.5 text-ok" /> : <Globe className="w-3.5 h-3.5 text-muted" />}
                {selected.repo_name}
              </span>
              <span>·</span>
              <span className="font-mono">{selected.id}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {selected.installed && !selected.module_unavailable && onOpenPlugin && (
              <button
                type="button"
                data-guest-ok
                onClick={() => onOpenPlugin(selected.id)}
                className="inline-flex items-center gap-1.5 bg-brand text-on-accent font-semibold text-xs px-4 py-2 rounded-lg btn-press"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Открыть меню</span>
              </button>
            )}
            {!readOnly && (
              !selected.installed ? (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => actions.install(selected)}
                  className="inline-flex items-center gap-1.5 bg-brand text-on-accent font-semibold text-xs px-4 py-2 rounded-lg btn-press disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isBusy ? 'Установка…' : 'Установить'}</span>
                </button>
              ) : (
                <>
                  {(selected.update_available || (selected.module_unavailable && selected.installed_version === selected.version)) && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => actions.install(selected)}
                      className="inline-flex items-center gap-1.5 bg-brand text-on-accent font-semibold text-xs px-4 py-2 rounded-lg btn-press disabled:opacity-50"
                    >
                      <ArrowUpCircle className="w-3.5 h-3.5" />
                      <span>{isBusy ? 'Обновление…' : selected.update_available ? `Обновить до v${selected.version}` : 'Восстановить файлы'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setHistory(history ? null : 'loading')}
                    className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs font-medium px-3.5 py-2 rounded-lg transition disabled:opacity-50"
                  >
                    <History className={`w-3.5 h-3.5 ${history === 'loading' ? 'animate-pulse' : ''}`} />
                    <span>{history ? 'Скрыть историю' : 'История'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => actions.uninstall(selected)}
                    className="inline-flex items-center gap-1.5 bg-soft hover:bg-bad-soft text-muted hover:text-bad border border-line text-xs font-medium px-3.5 py-2 rounded-lg transition disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Отключить</span>
                  </button>
                </>
              )
            )}
          </div>
        </div>

        <div className="pt-4 border-t border-line space-y-2">
          <h3 className="text-xs font-medium text-muted">Описание</h3>
          <p className="text-sm text-ink/90 leading-relaxed whitespace-pre-line">{selected.description}</p>
        </div>

        {hasPermissionManifest(selected) && (
          <div className="pt-4 border-t border-line space-y-3">
            <div className="space-y-1">
              <h3 className="text-xs font-medium text-muted">Разрешения Plugin SDK v{pluginSdkVersion(selected)}</h3>
              <p className="text-xs text-faint">
                Разрешения управляют доступом к API SDK. Код плагина выполняется в процессе панели без изоляции.
              </p>
            </div>
            {permissions.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {permissions.map((label) => (
                  <span key={label} className="px-2.5 py-1 rounded-full bg-info-soft text-info border border-line text-xs font-medium">
                    {label}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted bg-paper border border-line rounded-lg px-3 py-2">
                Плагин не запрашивает дополнительных разрешений SDK.
              </p>
            )}
          </div>
        )}

        {selected.kind === 'docker-service' && selected.docker && (
          <div className="pt-4 border-t border-line space-y-2">
            <h3 className="text-xs font-medium text-muted">Параметры Docker-сервиса</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div className="bg-paper border border-line rounded-lg px-3 py-2">
                <div className="text-faint">Образ</div>
                <div className="font-mono text-ink mt-0.5 break-all">{selected.docker.image}</div>
              </div>
              <div className="bg-paper border border-line rounded-lg px-3 py-2">
                <div className="text-faint">Порты</div>
                <div className="font-mono text-ink mt-0.5">
                  {dockerPorts(selected.docker)}
                </div>
              </div>
            </div>
          </div>
        )}

        {selected.installed && history && (
          <div className="pt-4 border-t border-line space-y-3">
            <div className="flex items-center gap-2 text-xs font-medium text-muted">
              <History className="w-3.5 h-3.5" />
              <span>История установки</span>
            </div>
            {history === 'loading' ? (
              <p className="text-xs text-faint">Загрузка истории…</p>
            ) : history.length === 0 ? (
              <p className="text-xs text-faint">Записей о прошлых версиях пока нет.</p>
            ) : (
              <div className="space-y-2">
                {history.map((entry) => {
                  const current = entry.version === (selected.installed_version ?? selected.version);
                  return (
                    <div key={entry.id} className="bg-paper border border-line rounded-xl px-3.5 py-3 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="font-mono text-xs font-semibold text-ink">v{entry.version}</span>
                        {entry.sdk_version !== null && (
                          <span className="text-xs font-mono px-2 py-0.5 rounded bg-info-soft text-info">SDK v{entry.sdk_version}</span>
                        )}
                        {current && (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-ok-soft text-ok font-medium">Текущая</span>
                        )}
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <time dateTime={entry.recorded_at} className="font-mono text-xs text-faint">{entry.recorded_at}</time>
                        {!current && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => actions.rollback(selected, entry.version, reloadHistory)}
                            className="inline-flex items-center gap-1 bg-soft hover:bg-warn-soft border border-line text-ink hover:text-warn text-xs font-medium px-2.5 py-1.5 rounded-lg transition disabled:opacity-50"
                          >
                            Откатить
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* История версий с изменениями */}
        <div className="pt-4 border-t border-line space-y-3">
          <div className="flex items-center gap-2 text-xs font-medium text-muted">
            <History className="w-3.5 h-3.5" />
            <span>История версий</span>
          </div>
          {selected.changelog.length === 0 ? (
            <p className="text-xs text-faint">Автор не указал историю изменений.</p>
          ) : (
            <div className="space-y-3">
              {selected.changelog.map((entry) => (
                <div key={entry.version} className="bg-paper border border-line rounded-xl p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono font-semibold text-ink">v{entry.version}</span>
                    {entry.date && <span className="font-mono text-faint">{entry.date}</span>}
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-xs text-muted">
                    {entry.changes.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
