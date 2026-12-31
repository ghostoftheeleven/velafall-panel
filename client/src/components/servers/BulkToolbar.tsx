import { RefreshCw } from 'lucide-react';
import type { Server } from '../../types';
import { BULK_ACTION_LABEL, type useBulkServers } from '../useBulkServers';
import type { ServerCard } from './serverList';

interface BulkToolbarProps {
  network?: boolean;
  bulk: ReturnType<typeof useBulkServers>;
  servers: Server[];
  cards: ServerCard[];
}

export function BulkToolbar({ bulk, servers, cards, network = true }: BulkToolbarProps) {
  const { selectedIds, setSelectedIds, bulkTag, setBulkTag, bulkBusy, bulkReport, runBulk, retryBulkFailures } = bulk;
  const visibleIds = cards.filter(card => !('hostname' in card)).map(server => server.id);
  const names = bulkReport?.failures.length ? new Map(servers.map(s => [s.id, s.name])) : null;
  return (
    <div role="group" aria-label="Групповые действия" className="bg-card border border-line rounded-2xl p-3.5 flex flex-wrap items-center gap-2.5">
      <span className="text-xs text-muted font-medium">Выбрано: <span className="font-mono text-ink">{selectedIds.size}</span></span>
      <button
        type="button"
        disabled={bulkBusy}
        onClick={() => setSelectedIds(new Set(visibleIds))}
        className="px-2.5 py-1.5 rounded-lg bg-paper border border-line text-xs text-muted hover:text-ink disabled:opacity-40"
      >
        Все ({visibleIds.length})
      </button>
      <button
        type="button"
        disabled={bulkBusy}
        onClick={() => setSelectedIds(new Set())}
        className="px-2.5 py-1.5 rounded-lg bg-paper border border-line text-xs text-muted hover:text-ink disabled:opacity-40"
      >
        Сбросить
      </button>
      <div className="flex items-center gap-1.5 flex-1 min-w-44">
        <input
          value={bulkTag}
          onChange={(e) => setBulkTag(e.target.value)}
          disabled={bulkBusy}
          maxLength={32}
          placeholder="Тег (например, EU)"
          className="flex-1 min-w-0 bg-paper border border-line rounded-lg px-2.5 py-1.5 text-xs text-ink placeholder-faint focus:outline-none focus:border-brand disabled:opacity-40"
        />
        {(['add_tag', 'remove_tag'] as const).map(action => (
          <button key={action} type="button"
            disabled={bulkBusy || selectedIds.size === 0 || !bulkTag.trim()}
            onClick={() => void runBulk(action)}
            className={`px-3 py-1.5 rounded-lg bg-paper border border-line text-xs hover:bg-soft disabled:opacity-40 ${
              action === 'add_tag' ? 'text-ink' : 'text-muted hover:text-ink'
            }`}
          >
            {action === 'add_tag' ? '+ Тег' : '− Тег'}
          </button>
        ))}
      </div>
      {network && <button
        type="button"
        disabled={bulkBusy || selectedIds.size === 0}
        onClick={() => void runBulk('sync')}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-brand text-on-accent text-xs font-semibold btn-press disabled:opacity-40"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${bulkBusy ? 'animate-spin' : ''}`} />
        <span>Синхронизировать</span>
      </button>}

      {bulkReport && (
        <div className="basis-full space-y-2 pt-1" aria-live="polite" data-testid="bulk-report">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
            <span className="text-muted font-medium">{BULK_ACTION_LABEL[bulkReport.action]}</span>
            <span className="font-mono text-ink">{bulkReport.processed}/{bulkReport.total}</span>
            <span className="text-faint">успешно: <span className="font-mono text-ok">{bulkReport.okCount}</span></span>
            {bulkReport.failures.length > 0 && (
              <span className="text-bad">ошибок: <span className="font-mono">{bulkReport.failures.length}</span></span>
            )}
            {!bulkBusy && bulkReport.processed === bulkReport.total && bulkReport.failures.length === 0 && (
              <span className="text-ok">Готово</span>
            )}
            {!bulkBusy && bulkReport.failures.length > 0 && (
              <button
                type="button"
                onClick={retryBulkFailures}
                className="px-2.5 py-1 rounded-lg bg-soft hover:bg-soft-2 border border-line text-xs font-medium text-ink transition"
              >
                Повторить неудачные ({bulkReport.failures.length})
              </button>
            )}
          </div>
          {(bulkBusy || bulkReport.processed < bulkReport.total) && (
            <div
              role="progressbar"
              aria-label="Прогресс групповой операции"
              aria-valuemin={0}
              aria-valuemax={bulkReport.total}
              aria-valuenow={bulkReport.processed}
              className="h-1.5 w-full rounded-full bg-soft overflow-hidden"
            >
              <div
                className="h-full rounded-full bg-brand origin-left transition-transform"
                style={{ transform: `scaleX(${bulkReport.processed / Math.max(1, bulkReport.total)})` }}
              />
            </div>
          )}
          {bulkReport.failures.length > 0 && (
            <ul className="max-h-28 overflow-y-auto space-y-1 pr-1" aria-label="Ошибки групповой операции">
              {bulkReport.failures.map(failure => (
                <li key={failure.id} className="text-xs text-bad break-words">
                  <span className="font-mono">{names?.get(failure.id) ?? `Сервер #${failure.id}`}</span>: {failure.error}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
