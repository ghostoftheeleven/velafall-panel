import { useCallback, useState } from 'react';
import { api } from '../api';
import { useFeedback } from '../components/ui/feedback-context';
import type { Server } from '../types';

/** Карточки и инспектор показывают одинаковое подтверждение до единственного запроса. */
export function useServerReboot() {
  const { confirm, toast } = useFeedback();
  const [rebooting, setRebooting] = useState<number[]>([]);

  const reboot = useCallback(async (server: Server, success = 'Команда перезагрузки отправлена на ноду') => {
    if (rebooting.includes(server.id)) return;
    const ok = await confirm({
      title: 'Перезагрузить сервер?',
      message: `Отправить команду перезагрузки ОС на «${server.name}»?\n\nСервисы будут недоступны 1–2 минуты, пока сервер запускается.`,
      danger: true,
      confirmLabel: 'Перезагрузить',
    });
    if (!ok) return;
    setRebooting(ids => [...ids, server.id]);
    try {
      const result = await api.rebootServer(server.id);
      toast(result.message ?? success, 'success');
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : 'Ошибка перезагрузки сервера', 'error');
    } finally {
      setRebooting(ids => ids.filter(id => id !== server.id));
    }
  }, [confirm, toast, rebooting]);
  return { rebooting, reboot };
}
