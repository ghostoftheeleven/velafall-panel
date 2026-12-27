import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useSessionActive } from '../../hooks/useSessionActive';
import type { UptimeMonitor, UptimeSettings } from '../../types';
import { useFeedback } from '../ui/feedback-context';

type Overview = Awaited<ReturnType<typeof api.getUptime>>;
type Change = (current: Overview) => Overview;
const initial: Overview = {
  monitors: [],
  settings: { status_page_enabled: false, status_page_title: 'Статус сервисов' },
};

export function useUptime() {
  const isActive = useSessionActive();
  const { toast } = useFeedback();
  const [overview, setOverview] = useState<Overview | null>(null);
  const activeRead = useRef<Change[] | null>(null);

  const reload = useCallback(async () => {
    // У каждого GET свой список подтверждённых за время запроса изменений.
    const changes: Change[] = [];
    activeRead.current = changes;
    try {
      const next = await api.getUptime();
      if (changes === activeRead.current) setOverview(changes.reduce((data, apply) => apply(data), next));
    } catch (error) {
      if (changes !== activeRead.current) return;
      setOverview(current => current ?? initial);
      toast(error instanceof Error ? error.message : 'Не удалось загрузить мониторинг', 'error');
    } finally {
      if (changes === activeRead.current) activeRead.current = null;
    }
  }, [toast]);

  useEffect(() => {
    let stopped = false;
    let pending = false;
    function poll() {
      if (stopped || pending) return;
      pending = true;
      void reload().finally(() => { pending = false; });
    }
    void Promise.resolve().then(poll);
    const timer = window.setInterval(poll, 15_000);
    return () => {
      stopped = true;
      activeRead.current = null;
      window.clearInterval(timer);
    };
  }, [reload]);

  function update(change: Change) {
    activeRead.current?.push(change);
    setOverview(current => change(current ?? initial));
  }

  function save(monitor: UptimeMonitor, insert: boolean) {
    update(current => {
      const index = current.monitors.findIndex(item => item.id === monitor.id);
      if (index < 0 && !insert) return current;
      const monitors = current.monitors.slice();
      monitors[index < 0 ? monitors.length : index] = monitor;
      return { ...current, monitors };
    });
  }

  // Запоздалый результат проверки не должен воссоздавать уже удалённый монитор.
  const replace = (monitor: UptimeMonitor) => save(monitor, false);

  function add(monitor: UptimeMonitor) {
    if (!isActive()) return;
    save(monitor, true);
    void api.checkUptimeMonitor(monitor.id).then(replace).catch(() => {});
  }

  function remove(id: number) {
    update(current => ({ ...current, monitors: current.monitors.filter(item => item.id !== id) }));
  }

  const setSettings = (settings: UptimeSettings) => update(current => ({ ...current, settings }));
  return { ...(overview ?? initial), loading: overview === null, reload, replace, add, remove, setSettings };
}
