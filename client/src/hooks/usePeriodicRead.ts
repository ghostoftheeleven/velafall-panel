import { useEffect, useState } from 'react';

// null — загрузка при открытии и по кнопке без фонового опроса.
export function usePeriodicRead<T>(read: () => Promise<T>, interval: number | null = 60_000) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await read();
        if (!stopped) { setData(result); setError(''); }
      } catch (err) {
        if (!stopped) setError(err instanceof Error && err.message ? err.message : 'Ошибка обновления');
      } finally {
        if (!stopped) {
          setLoading(false);
          if (interval !== null) timer = setTimeout(load, interval);
        }
      }
    }
    void load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [read, interval, revision]);
  const reload = () => {
    setLoading(true);
    setRevision(n => n + 1);
  };
  return { data, setData, error, loading, reload };
}
