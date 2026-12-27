import { useState, type FormEvent } from 'react';
import { api } from '../../api';
import { useSessionActive } from '../../hooks/useSessionActive';
import { permissionReview } from '../../plugins/catalog';
import type { CatalogPluginItem, PluginRepoInfo } from '../../types';
import { useFeedback } from '../ui/feedback-context';

export type ReloadCatalog = (scope: 'plugins' | 'all') => Promise<void>;

/** Все записи обновляют тот же снимок каталога, из которого строится меню панели. */
export function usePluginActions(onChanged: ReloadCatalog) {
  const isActive = useSessionActive();
  const { toast, confirm } = useFeedback();
  const [busy, setBusy] = useState<string[]>([]);
  const [repoUrl, setRepoUrl] = useState('');
  const [updateProgress, setUpdateProgress] = useState<{ done: number; total: number } | null>(null);

  async function run(key: string, action: () => Promise<void>) {
    if (!isActive() || busy.includes(key)) return;
    setBusy(ids => [...ids, key]);
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Не удалось изменить каталог', 'error');
    } finally {
      setBusy(ids => ids.filter(id => id !== key));
    }
  }

  function changePlugin(id: string, action: () => Promise<unknown>, message: string, after?: () => Promise<void>) {
    return run('plugin:' + id, async () => {
      await action();
      toast(message, 'success');
      await onChanged('all');
      if (isActive()) await after?.();
    });
  }

  async function review(plugin: CatalogPluginItem) {
    const options = permissionReview(plugin);
    return options === null || confirm(options);
  }

  async function install(plugin: CatalogPluginItem) {
    if (!(await review(plugin))) return;
    const message = plugin.installed ? `Плагин «${plugin.name}» обновлён до ${plugin.version}` : `Плагин «${plugin.name}» установлен`;
    return changePlugin(plugin.id, () => api.installPlugin(plugin.id), message);
  }

  async function updateAll(plugins: CatalogPluginItem[]) {
    if (updateProgress || !plugins.length || busy.length) return;
    // Отмена любого подтверждения оставляет всю группу без изменений.
    for (const plugin of plugins) if (!isActive() || !(await review(plugin))) return;
    const total = plugins.length;
    let failed = 0;
    setUpdateProgress({ done: 0, total });
    try {
      for (const [index, plugin] of plugins.entries()) {
        if (!isActive()) return;
        try {
          await api.installPlugin(plugin.id);
        } catch {
          failed++;
        }
        setUpdateProgress({ done: index + 1, total });
      }
      if (!isActive()) return;
      await onChanged('all');
      const updated = total - failed;
      if (!failed) toast(`Обновлены все плагины (${updated})`, 'success');
      else toast(`Обновлено: ${updated}, не удалось: ${failed}`, updated ? 'info' : 'error');
    } finally {
      setUpdateProgress(null);
    }
  }

  async function uninstall(plugin: CatalogPluginItem) {
    const ok = await confirm({
      title: `Отключить плагин «${plugin.name}»?`,
      message: 'Плагин будет отключён в интерфейсе панели. Уже запущенные контейнеры и данные на ваших серверах не удаляются — вы сможете включить плагин обратно в любой момент.',
      danger: true,
      confirmLabel: 'Отключить',
    });
    if (ok) return changePlugin(plugin.id, () => api.uninstallPlugin(plugin.id), `Плагин «${plugin.name}» отключён`);
  }

  async function rollback(plugin: CatalogPluginItem, version: string, reloadHistory: () => Promise<void>) {
    const ok = await confirm({
      title: `Откатить плагин «${plugin.name}»?`,
      message: `Будет восстановлена версия v${version}, записанная в истории панели. Текущая установленная версия будет заменена.`,
      danger: true,
      confirmLabel: 'Откатить',
    });
    if (ok) return changePlugin(plugin.id, () => api.rollbackPlugin(plugin.id, version),
      `Плагин «${plugin.name}» откачен до v${version}`, reloadHistory);
  }

  function addRepo(event: FormEvent) {
    event.preventDefault();
    if (!repoUrl.trim()) return;
    return run('add', async () => {
      const repo = await api.addPluginRepo(repoUrl.trim());
      setRepoUrl('');
      toast(`Репозиторий «${repo.name}» добавлен (${repo.plugin_count} плагинов)`, 'success');
      await onChanged('plugins');
    });
  }

  function syncRepo(repo: PluginRepoInfo) {
    return run('repo:' + repo.id, async () => {
      try {
        const updated = await api.syncPluginRepo(repo.id);
        toast(`Репозиторий «${updated.name}» обновлён`, 'success');
      } finally {
        // При ошибке синхронизации сервер обновляет last_error.
        await onChanged('plugins');
      }
    });
  }

  async function deleteRepo(repo: PluginRepoInfo) {
    const ok = await confirm({
      title: `Удалить репозиторий «${repo.name}»?`,
      message: 'Новые плагины из этого репозитория перестанут отображаться в каталоге. Уже установленные плагины сохранятся.',
      danger: true,
      confirmLabel: 'Удалить',
    });
    if (ok) return run('repo:' + repo.id, async () => {
      await api.deletePluginRepo(repo.id);
      toast(`Репозиторий «${repo.name}» удалён`, 'success');
      await onChanged('plugins');
    });
  }

  return {
    install, uninstall, rollback, pluginBusy: (id: string) => !!updateProgress || busy.includes('plugin:' + id),
    updateAll, updateProgress, updating: !!updateProgress || busy.length > 0,
    repoUrl, setRepoUrl, addRepo, addingRepo: busy.includes('add'), syncRepo, deleteRepo,
    repoBusy: (id: string) => busy.includes('repo:' + id),
  };
}
