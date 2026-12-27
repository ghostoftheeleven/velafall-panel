import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { api } from '../api';
import { usePluginActions } from '../components/plugins/usePluginActions';
import { useBulkServers } from '../components/useBulkServers';
import { useUptime } from '../components/uptime/useUptime';
import type { CatalogPluginItem, UptimeMonitor } from '../types';
import { SessionActiveContext } from './useSessionActive';

vi.mock('../api', () => ({ api: {
  bulkServersAction: vi.fn(), installPlugin: vi.fn(), checkUptimeMonitor: vi.fn(),
  getUptime: vi.fn().mockResolvedValue({ monitors: [], settings: {} }),
} }));

function session() {
  let active = true;
  return {
    exit() { active = false; },
    wrapper: ({ children }: { children: ReactNode }) =>
      <SessionActiveContext.Provider value={() => active}>{children}</SessionActiveContext.Provider>,
  };
}

it('после выхода не отправляет следующий пакет даже при ошибке первого', async () => {
  const { exit, wrapper } = session();
  const refresh = vi.fn();
  vi.mocked(api.bulkServersAction).mockImplementationOnce(async () => {
    exit();
    throw new Error('Ошибка');
  });
  const { result } = renderHook(() => useBulkServers(refresh), { wrapper });
  await act(() => result.current.runBulk('sync', Array.from({ length: 101 }, (_, i) => i + 1)));
  expect(api.bulkServersAction).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it('после выхода не переходит к следующему плагину', async () => {
  const { exit, wrapper } = session();
  const refresh = vi.fn();
  const plugins = ['one', 'two'].map(id => ({ id, kind: 'builtin' }) as CatalogPluginItem);
  vi.mocked(api.installPlugin).mockImplementationOnce(async () => {
    exit();
    return plugins[0];
  });
  const { result } = renderHook(() => usePluginActions(refresh), { wrapper });
  await act(() => result.current.updateAll(plugins));
  expect(api.installPlugin).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it('после выхода не запускает первую проверку только что созданного монитора', async () => {
  const { exit, wrapper } = session();
  const { result } = renderHook(useUptime, { wrapper });
  await act(async () => { exit(); });
  act(() => result.current.add({ id: 2 } as UptimeMonitor));
  expect(api.checkUptimeMonitor).not.toHaveBeenCalled();
});
