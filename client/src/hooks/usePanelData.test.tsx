import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveUpdates } from '../live';
import { usePanelData } from './usePanelData';
import { api } from '../api';
import type { AdminUser, Server } from '../types';

vi.mock('../api', () => {
  const serverFixture = { id: 1, name: 'frankfurt' };
  return ({
  api: {
    getServers: vi.fn().mockResolvedValue([serverFixture]),
    getSubscribers: vi.fn().mockResolvedValue([{ id: 1, name: 'alice' }]),
    getBridges: vi.fn().mockResolvedValue([{ id: 1 }]),
    getSettings: vi.fn().mockResolvedValue({ public_url: 'https://panel.example.com', subscription_url: null }),
    getMigrationStatus: vi.fn().mockResolvedValue({ state: 'idle' }),
    getPanelIp: vi.fn().mockResolvedValue({ changed: false }),
    getPlugins: vi.fn().mockResolvedValue({ repos: [], installed_ids: ['privatebin'], catalog: [{ id: 'privatebin' }] }),
    getClients: vi.fn().mockResolvedValue([]),
  },
  });
});

vi.mock('../live', () => ({
  useLiveUpdates: vi.fn().mockReturnValue(false),
}));

const admin: AdminUser = { id: 1, username: 'admin', role: 'admin' } as AdminUser;
const otherAdmin: AdminUser = { id: 2, username: 'admin2', role: 'admin' } as AdminUser;

beforeEach(() => { vi.clearAllMocks(); });

describe('usePanelData: очистка данных прежней сессии', () => {
  it('загружает данные авторизованного пользователя', async () => {
    const { result } = renderHook(() => usePanelData({ user: admin }));
    await waitFor(() => expect(result.current.servers.length).toBe(1));
    expect(result.current.subscribers.length).toBe(1);
    expect(result.current.plugins.installed_ids).toContain('privatebin');
    expect(result.current.publicUrl).toBe('https://panel.example.com');
  });

  it('сохраняет выбранную ноду, не загружая неиспользуемый список VPN-клиентов', async () => {
    const { result } = renderHook(() => usePanelData({ user: admin, initialSelectedServerId: 1 }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.selectedServerId).toBe(1);
    expect(api.getClients).not.toHaveBeenCalled();
  });

  it('не стирает ноду из deep link при первом разрешении сессии null → пользователь', async () => {
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user, initialSelectedServerId: 1 }), {
      initialProps: { user: null as AdminUser | null },
    });

    rerender({ user: admin });

    await waitFor(() => expect(result.current.servers.length).toBe(1));
    expect(result.current.selectedServerId).toBe(1);
    expect(api.getClients).not.toHaveBeenCalled();
  });

  it('при выходе (user=null) все авторизованные данные стираются', async () => {
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user }), {
      initialProps: { user: admin as AdminUser | null },
    });
    await waitFor(() => expect(result.current.servers.length).toBe(1));
    expect(result.current.publicUrl).not.toBeNull();

    rerender({ user: null });
    await waitFor(() => expect(result.current.servers.length).toBe(0));
    expect(result.current.subscribers.length).toBe(0);
    expect(result.current.bridges.length).toBe(0);
    expect(result.current.plugins.installed_ids.length).toBe(0);
    expect(result.current.plugins.catalog.length).toBe(0);
    expect(result.current.selectedServerId).toBeNull();
    expect(result.current.publicUrl).toBeNull();
  });

  it('отбрасывает поздний ответ прежней сессии после выхода', async () => {
    const staleServers = [{ id: 1, name: 'frankfurt' } as Server];
    let resolveServers!: (servers: Server[]) => void;
    vi.mocked(api.getServers).mockImplementationOnce(
      () => new Promise<Server[]>((resolve) => { resolveServers = resolve; })
    );
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user }), {
      initialProps: { user: admin as AdminUser | null },
    });
    await waitFor(() => expect(api.getServers).toHaveBeenCalledTimes(1));

    rerender({ user: null });
    await act(async () => {
      resolveServers(staleServers);
    });

    expect(result.current.servers).toEqual([]);
    expect(result.current.subscribers).toEqual([]);
  });

  it('поздний ответ не забирает очередь нового входа той же учётной записи', async () => {
    let finishOld!: (servers: Server[]) => void;
    let finishNew!: (servers: Server[]) => void;
    vi.mocked(api.getServers)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user }), {
      initialProps: { user: admin as AdminUser | null },
    });
    rerender({ user: null });
    rerender({ user: admin });
    act(() => result.current.refresh(['plugins']));
    await act(async () => { finishOld([{ id: 9 } as Server]); });
    expect(result.current.loading).toBe(true);
    expect(result.current.servers).toEqual([]);
    expect(api.getPlugins).toHaveBeenCalledTimes(2);
    await act(async () => { finishNew([{ id: 10 } as Server]); });
    expect(result.current.loading).toBe(false);
    expect(result.current.servers).toEqual([{ id: 10 }]);
    expect(api.getPlugins).toHaveBeenCalledTimes(3);
  });

  it('до ответа для новой роли того же пользователя очищает каталог, выбор, настройки и ошибки', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(api.getBridges).mockRejectedValueOnce(new Error('Нет мостов'));
      const { result, rerender } = renderHook(({ user }) => usePanelData({ user, initialSelectedServerId: 1 }), {
        initialProps: { user: admin },
      });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.resourceErrors.bridges).toBe('Нет мостов');
      expect(result.current.plugins.catalog).toHaveLength(1);
      rerender({ user: { ...admin, role: 'guest' } });
      expect(result.current.loading).toBe(true);
      expect(result.current.plugins).toEqual({ installed_ids: [], repos: [], catalog: [] });
      expect(result.current.selectedServerId).toBeNull();
      expect(result.current.publicUrl).toBeNull();
      expect(result.current.servers).toEqual([]);
      expect(result.current.resourceErrors).toEqual({});
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(api.getPanelIp).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  it('после размонтирования не запускает отложенный запрос', async () => {
    let finish!: (servers: Server[]) => void;
    vi.mocked(api.getServers).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result, unmount } = renderHook(() => usePanelData({ user: admin }));
    act(() => result.current.refresh(['plugins']));
    unmount();
    await act(async () => { finish([]); });
    expect(api.getPlugins).toHaveBeenCalledOnce();
  });

  it('при смене пользователя (другой id) данные прежней сессии не показываются', async () => {
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user }), {
      initialProps: { user: admin as AdminUser | null },
    });
    await waitFor(() => expect(result.current.servers.length).toBe(1));

    rerender({ user: otherAdmin });
    // Сразу после смены пользователя прежние данные уже стёрты — до ответа новых запросов
    expect(result.current.servers.length).toBe(0);
    expect(result.current.subscribers.length).toBe(0);
    expect(result.current.publicUrl).toBeNull();
    // Затем данные нового пользователя загружаются заново
    await waitFor(() => expect(result.current.servers.length).toBe(1));
  });

  it('повторный вход после выхода тоже считается сменой сессии и стирает прежние данные', async () => {
    const { result, rerender } = renderHook(({ user }) => usePanelData({ user }), {
      initialProps: { user: admin as AdminUser | null },
    });
    await waitFor(() => expect(result.current.servers.length).toBe(1));

    rerender({ user: null });
    await waitFor(() => expect(result.current.servers.length).toBe(0));
    rerender({ user: otherAdmin });

    expect(result.current.servers.length).toBe(0);
    expect(result.current.subscribers.length).toBe(0);
    expect(result.current.publicUrl).toBeNull();
    await waitFor(() => expect(result.current.servers.length).toBe(1));
  });
});

it('при частичной ошибке сохраняет успешные ответы и снимает предупреждение после восстановления', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.mocked(api.getSubscribers).mockRejectedValueOnce(new Error('Нет подписок'));
    const { result } = renderHook(() => usePanelData({ user: admin }));
    await waitFor(() => expect(result.current.resourceErrors.subscribers).toBe('Нет подписок'));
    expect(result.current.offline).toBe(false);
    expect(result.current.servers.length).toBe(1);
    await act(async () => { await result.current.loadData(); });
    expect(result.current.resourceErrors.subscribers).toBeUndefined();
  } finally {
    log.mockRestore();
  }
});

describe('обновление ресурсов панели', () => {
  it.each([
    ['guest', false],
    ['operator', true],
  ] as const)('роль %s пропускает административные запросы даже при явном сигнале', async (role, socket) => {
    const user = { ...admin, role };
    const { result } = renderHook(() => usePanelData({ user }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.loadData(new Set(['migration', 'security'])); });
    expect(api.getSettings).toHaveBeenCalledTimes(2);
    expect(api.getPanelIp).not.toHaveBeenCalled();
    expect(api.getMigrationStatus).not.toHaveBeenCalled();
    expect(useLiveUpdates).toHaveBeenCalledWith(socket, expect.any(Function));
  });

  it.each([
    [false, 15_000],
    [true, 60_000],
  ] as const)('обновляет открытую ноду и подписки по таймеру без лишнего GET (сокет %s)', async (live, interval) => {
    vi.useFakeTimers();
    vi.mocked(useLiveUpdates).mockReturnValue(live);
    try {
      const { result } = renderHook(() => usePanelData({ user: admin, initialSelectedServerId: 1 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(interval - 1); });
      expect(api.getServers).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(api.getServers).toHaveBeenCalledTimes(2);
      expect(api.getSubscribers).toHaveBeenCalledTimes(2);
      expect(api.getClients).not.toHaveBeenCalled();
      expect(result.current.selectedServerId).toBe(1);
    } finally {
      vi.useRealTimers();
      vi.mocked(useLiveUpdates).mockReturnValue(false);
    }
  });

  it('объединяет сигналы за время чтения и догружает только затронутые области', async () => {
    let finish!: (servers: Server[]) => void;
    vi.mocked(api.getServers).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => usePanelData({ user: admin, initialSelectedServerId: 1 }));
    act(() => {
      result.current.refresh(['clients']);
      result.current.refresh(['plugins', 'clients']);
    });
    expect(api.getServers).toHaveBeenCalledTimes(1);
    await act(async () => { finish([{ id: 1 } as Server]); });
    expect(api.getServers).toHaveBeenCalledTimes(2);
    expect(api.getSubscribers).toHaveBeenCalledTimes(2);
    expect(api.getPlugins).toHaveBeenCalledTimes(2);
    expect(api.getBridges).toHaveBeenCalledTimes(1);
    expect(api.getPanelIp).toHaveBeenCalledTimes(1);
    expect(api.getClients).not.toHaveBeenCalled();
  });

  it('полный запрос сохраняет приоритет над последующими частичными запросами', async () => {
    let finish!: (servers: Server[]) => void;
    vi.mocked(api.getServers).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => usePanelData({ user: admin }));
    act(() => {
      result.current.refresh(['servers']);
      result.current.refresh();
      result.current.refresh(['plugins']);
    });
    await act(async () => { finish([]); });
    expect(api.getSettings).toHaveBeenCalledTimes(2);
    expect(api.getPlugins).toHaveBeenCalledTimes(2);
    expect(api.getPanelIp).toHaveBeenCalledTimes(2);
  });

  it('не теряет запрос повтора при ошибке текущего чтения и сбрасывает предупреждение', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let reject!: (error: Error) => void;
      vi.mocked(api.getPlugins).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
      const { result } = renderHook(() => usePanelData({ user: admin }));
      const retry = result.current.loadData(new Set(['plugins']));
      await act(async () => { reject(new Error('Каталог недоступен')); await retry; });
      expect(api.getPlugins).toHaveBeenCalledTimes(2);
      expect(api.getServers).toHaveBeenCalledOnce();
      expect(result.current.plugins.installed_ids).toEqual(['privatebin']);
      expect(result.current.resourceErrors).toEqual({});
      expect(result.current.offline).toBe(false);
      await act(async () => { await result.current.loadData(new Set(['other'])); });
      expect(api.getPlugins).toHaveBeenCalledTimes(3);
      expect(api.getServers).toHaveBeenCalledTimes(2);
      expect(api.getMigrationStatus).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  it('завершает ожидающее обновление каталога только после чтения новых данных', async () => {
    let finish!: (servers: Server[]) => void;
    let getCatalog!: () => void;
    vi.mocked(api.getServers).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.mocked(api.getPlugins)
      .mockResolvedValueOnce({ installed_ids: [], catalog: [], repos: [] })
      .mockImplementationOnce(() => new Promise(resolve => {
        getCatalog = () => resolve({ installed_ids: ['new'], catalog: [], repos: [] });
      }));
    const { result } = renderHook(() => usePanelData({ user: admin }));
    const completed = vi.fn();
    const action = result.current.loadData(new Set(['plugins'])).then(completed);
    await act(async () => { finish([]); });
    expect(completed).not.toHaveBeenCalled();
    await act(async () => { getCatalog(); await action; });
    expect(completed).toHaveBeenCalledOnce();
    expect(result.current.plugins.installed_ids).toEqual(['new']);
  });

  it('показывает потерю связи при полном отказе и восстанавливает данные после события online', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const method of [api.getPlugins, api.getServers, api.getSubscribers, api.getBridges, api.getSettings,
        api.getMigrationStatus, api.getPanelIp]) vi.mocked(method).mockRejectedValueOnce(new Error('Нет связи'));
      const { result } = renderHook(() => usePanelData({ user: admin }));
      await waitFor(() => expect(result.current.offline).toBe(true));
      expect(Object.keys(result.current.resourceErrors)).toHaveLength(7);
      await act(async () => { window.dispatchEvent(new Event('online')); });
      expect(result.current.offline).toBe(false);
      expect(result.current.resourceErrors).toEqual({});
      expect(result.current.servers).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  it('хранит данные и ошибку затронутой области до её успешной загрузки', async () => {
    const { result } = renderHook(() => usePanelData({ user: admin, initialSelectedServerId: 1 }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(api.getServers).mockRejectedValueOnce(new Error('Нет серверов'));
      await act(async () => { await result.current.loadData(new Set(['bridges'])); });
      expect(result.current.offline).toBe(false);
      expect(result.current.servers).toHaveLength(1);
      expect(result.current.selectedServerId).toBe(1);
      await act(async () => { await result.current.loadData(new Set(['plugins'])); });
      expect(result.current.resourceErrors).toEqual({ servers: 'Нет серверов' });
      vi.mocked(api.getServers).mockResolvedValueOnce([]);
      await act(async () => { await result.current.loadData(new Set(['servers'])); });
      expect(result.current.resourceErrors).toEqual({});
      expect(result.current.selectedServerId).toBeNull();
    } finally {
      log.mockRestore();
    }
  });
});

it('не запрашивает сетевые списки до входа на карту и очищает при выходе', async () => {
  const {result,rerender}=renderHook(({withNetwork})=>usePanelData({user:admin,withNetwork}),{initialProps:{withNetwork:false}});
  await waitFor(()=>expect(result.current.loading).toBe(false));
  expect(api.getSubscribers).not.toHaveBeenCalled();
  expect(api.getBridges).not.toHaveBeenCalled();
  rerender({withNetwork:true});
  await waitFor(()=>expect(result.current.bridges).toHaveLength(1));
  expect(result.current.subscribers).toHaveLength(1);
  rerender({withNetwork:false});
  expect(result.current.subscribers).toHaveLength(0);
  expect(result.current.bridges).toHaveLength(0);
});
