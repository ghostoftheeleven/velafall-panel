import { useCallback, useRef, useState } from 'react';
import { api } from '../api';
import { useSessionActive } from '../hooks/useSessionActive';
import { useFeedback } from './ui/feedback-context';

type BulkAction = 'sync' | 'add_tag' | 'remove_tag';
type BulkFailure = { id: number; error: string };
type BulkReport = {
  action: BulkAction;
  tag?: string;
  total: number;
  processed: number;
  okCount: number;
  failures: BulkFailure[];
};

const BULK_BATCH_SIZE = 100;
export const BULK_ACTION_LABEL: Record<BulkAction, string> = {
  sync: 'Синхронизация',
  add_tag: 'Добавление тега',
  remove_tag: 'Удаление тега',
};

function batchFailures(
  action: BulkAction,
  ids: number[],
  response: Awaited<ReturnType<typeof api.bulkServersAction>>,
): BulkFailure[] {
  if (action !== 'sync') {
    const updated = new Set(response.updated_ids);
    return ids.filter(id => !updated.has(id)).map(id => ({ id, error: 'Сервер не найден или не обновлён' }));
  }
  const results = new Map(response.results?.map(result => [result.server_id, result]));
  const failures: BulkFailure[] = [];
  for (const id of ids) {
    const result = results.get(id);
    if (!result?.ok) failures.push({ id, error: result?.error || 'Нет результата синхронизации' });
  }
  return failures;
}

export function useBulkServers(onServerChanged: () => void) {
  const isActive = useSessionActive();
  const { toast } = useFeedback();
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set<number>());
  const [bulkTag, setBulkTag] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkReport, setBulkReport] = useState<BulkReport | null>(null);
  const bulkRunningRef = useRef(false);

  const toggleMode = () => {
    setBulkMode(mode => !mode);
    setSelectedIds(new Set());
    setBulkReport(null);
  };

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const runBulk = async (action: BulkAction, idsOverride?: number[], tagOverride?: string) => {
    const ids = [...new Set(idsOverride ?? selectedIds)].filter((id) => Number.isInteger(id) && id > 0);
    const tag = (tagOverride ?? bulkTag).trim();
    if (ids.length === 0 || bulkRunningRef.current) return;
    if ((action === 'add_tag' || action === 'remove_tag') && !tag) return;

    bulkRunningRef.current = true;
    setBulkBusy(true);
    let processed = 0;
    let failures: BulkFailure[] = [];
    const reportBase = { action, ...(action === 'sync' ? {} : { tag }), total: ids.length };
    setBulkReport({ ...reportBase, processed, okCount: 0, failures });

    try {
      for (let start = 0; start < ids.length; start += BULK_BATCH_SIZE) {
        if (!isActive()) return;
        const batch = ids.slice(start, start + BULK_BATCH_SIZE);
        try {
          const res = await api.bulkServersAction({
            action,
            server_ids: batch,
            ...(action !== 'sync' ? { tag } : {}),
          });
          failures = [...failures, ...batchFailures(action, batch, res)];
        } catch (err: any) {
          failures = [
            ...failures,
            ...batch.map((id) => ({ id, error: err?.message || 'Ошибка групповой операции' })),
          ];
        }
        processed += batch.length;
        setBulkReport({ ...reportBase, processed, okCount: processed - failures.length, failures });
      }

      if (!isActive()) return;
      const okCount = processed - failures.length;
      const kind = failures.length === 0 ? 'success' : okCount > 0 ? 'info' : 'error';
      if (action === 'sync') {
        toast(`Синхронизация: ${okCount} из ${ids.length}`, kind);
      } else {
        toast(`${action === 'add_tag' ? 'Тег добавлен' : 'Тег удалён'}: ${okCount} из ${ids.length}`, kind);
        if (failures.length === 0) setBulkTag('');
      }
      onServerChanged();
    } finally {
      bulkRunningRef.current = false;
      setBulkBusy(false);
    }
  };

  const retryBulkFailures = () => {
    if (!bulkReport || bulkReport.failures.length === 0) return;
    void runBulk(
      bulkReport.action,
      bulkReport.failures.map((failure) => failure.id),
      bulkReport.tag,
    );
  };

  return { bulkMode, toggleMode, selectedIds, setSelectedIds, bulkTag, setBulkTag, bulkBusy, bulkReport, toggleSelect, runBulk, retryBulkFailures };
}
