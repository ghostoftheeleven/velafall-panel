import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Server } from '../types';
import { api } from '../api';
import { FeedbackProvider } from './ui/Feedback';
import { ServersView } from './ServersView';

vi.mock('../api', () => ({
  api: {
    bulkServersAction: vi.fn(),
    getPluginWidgets: vi.fn().mockResolvedValue({ widgets: [] }),
    getProbes: vi.fn().mockResolvedValue({
      settings: { enabled: false, countries: [], interval_minutes: 30, show_in_name: false, show_in_description: false },
      status: { running: false, last_run: null, error: null, next_run: null },
      max_countries: 5,
      servers: [],
      results: [],
    }),
    getProbeCountries: vi.fn().mockResolvedValue([]),
  },
}));

type BulkResponse = Awaited<ReturnType<typeof api.bulkServersAction>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const server = (id: number): Server =>
  ({
    id,
    name: `node-${id}`,
    host: `10.0.0.${id}`,
    ssh_port: 22,
    awg_port: 51820,
    subnet: '10.8.0.0/24',
    status: 'online',
    awg_version: 3,
    latest_awg_version: 3,
    remote_panel_id: null,
    remote_panel_name: null,
    needs_sync: false,
    needs_apply: false,
    last_error: null,
    client_count: 0,
    active_client_count: 0,
    probes: [],
    jc: 5,
    jmin: 50,
    jmax: 1000,
    s1: 1,
    s2: 2,
    s3: null,
    s4: null,
    h1: '1',
    h2: '2',
    h3: '3',
    h4: '4',
    header_protection_key: null,
    managed_by: 'demension',
    container_name: 'amnezia-awg',
    node_info_at: null,
  }) as unknown as Server;

function renderServers(count: number) {
  const servers = Array.from({ length: count }, (_, index) => server(index + 1));
  render(
    <FeedbackProvider>
      <ServersView
        servers={servers}
        bridges={[]}
        subscribers={[]}
        selectedServerId={null}
        onSelectServer={vi.fn()}
        onServerDeleted={vi.fn()}
        onEditServer={vi.fn()}
        onServerChanged={vi.fn()}
        onOpenBridges={vi.fn()}
      />
    </FeedbackProvider>,
  );
}

function selectAll(count: number) {
  const actions = within(screen.getByRole('group', { name: 'Действия со списком серверов' }));
  fireEvent.click(actions.getByRole('button', { name: 'Выбрать' }));
  const toolbar = within(screen.getByRole('group', { name: 'Групповые действия' }));
  fireEvent.click(toolbar.getByRole('button', { name: `Все (${count})` }));
  return toolbar;
}

describe('групповые операции серверов', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.bulkServersAction).mockReset();
  });

  it('делит больше 100 серверов на последовательные пакеты и показывает прогресс', { timeout: 45_000 }, async () => {
    const total = 150;
    renderServers(total);
    const toolbar = selectAll(total);

    const first = deferred<BulkResponse>();
    const second = deferred<BulkResponse>();
    vi.mocked(api.bulkServersAction)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    fireEvent.click(toolbar.getByRole('button', { name: 'Синхронизировать' }));

    await waitFor(() => expect(api.bulkServersAction).toHaveBeenCalledTimes(1));
    const firstInput = vi.mocked(api.bulkServersAction).mock.calls[0][0];
    expect(firstInput.server_ids).toHaveLength(100);
    expect(await toolbar.findByRole('progressbar', { name: 'Прогресс групповой операции' })).toHaveAttribute('aria-valuenow', '0');
    expect(toolbar.getByTestId('bulk-report')).toHaveTextContent('0/150');

    first.resolve({
      success: true,
      action: 'sync',
      results: (firstInput.server_ids ?? []).map((id) => ({ server_id: id, ok: true })),
    });

    await waitFor(() => expect(api.bulkServersAction).toHaveBeenCalledTimes(2));
    expect(toolbar.getByRole('progressbar', { name: 'Прогресс групповой операции' })).toHaveAttribute('aria-valuenow', '100');
    const secondInput = vi.mocked(api.bulkServersAction).mock.calls[1][0];
    expect(secondInput.server_ids).toHaveLength(50);

    second.resolve({
      success: true,
      action: 'sync',
      results: (secondInput.server_ids ?? []).map((id) => ({ server_id: id, ok: true })),
    });

    await waitFor(() => expect(toolbar.getByTestId('bulk-report')).toHaveTextContent('150/150'));
    expect(toolbar.queryByRole('progressbar', { name: 'Прогресс групповой операции' })).toBeNull();
    const sentIds = vi.mocked(api.bulkServersAction).mock.calls.flatMap(([input]) => input.server_ids ?? []);
    expect(sentIds).toHaveLength(total);
    expect(new Set(sentIds).size).toBe(total);
  });

  it('считает отсутствие ID в updated_ids ошибкой и повторяет только неудачные серверы с исходным тегом', async () => {
    renderServers(2);
    selectAll(2);
    fireEvent.change(screen.getByPlaceholderText('Тег (например, EU)'), { target: { value: 'EU' } });
    vi.mocked(api.bulkServersAction).mockResolvedValueOnce({ success: true, action: 'add_tag', updated_ids: [1] });

    fireEvent.click(screen.getByRole('button', { name: '+ Тег' }));

    const report = await screen.findByTestId('bulk-report');
    await waitFor(() => expect(within(report).getAllByRole('listitem')).toHaveLength(1));
    expect(within(report).getByText('node-2')).toBeInTheDocument();
    expect(within(report).getByText(/Сервер не найден или не обновлён/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Тег (например, EU)'), { target: { value: 'Другой' } });
    vi.mocked(api.bulkServersAction).mockResolvedValueOnce({ success: true, action: 'add_tag', updated_ids: [2] });
    fireEvent.click(screen.getByRole('button', { name: 'Повторить неудачные (1)' }));

    await waitFor(() => expect(api.bulkServersAction).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.bulkServersAction).mock.calls[1][0]).toEqual({
      action: 'add_tag',
      server_ids: [2],
      tag: 'EU',
    });
    await waitFor(() => expect(screen.getByTestId('bulk-report')).toHaveTextContent('1/1'));
    expect(screen.queryByLabelText('Ошибки групповой операции')).toBeNull();
  });

  it('показывает индивидуальные ошибки синхронизации и не повторяет успешные серверы', async () => {
    renderServers(3);
    selectAll(3);
    vi.mocked(api.bulkServersAction).mockResolvedValueOnce({
      success: false,
      action: 'sync',
      results: [
        { server_id: 1, ok: true },
        { server_id: 2, ok: false, error: 'VPN не установлен на сервере' },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Синхронизировать' }));

    const report = await screen.findByTestId('bulk-report');
    await waitFor(() => expect(within(report).getAllByRole('listitem')).toHaveLength(2));
    expect(within(report).getByText('node-2')).toBeInTheDocument();
    expect(within(report).getByText(/VPN не установлен/)).toBeInTheDocument();
    expect(within(report).getByText('node-3')).toBeInTheDocument();
    expect(within(report).getByText(/Нет результата синхронизации/)).toBeInTheDocument();

    vi.mocked(api.bulkServersAction).mockResolvedValueOnce({
      success: true,
      action: 'sync',
      results: [
        { server_id: 2, ok: true },
        { server_id: 3, ok: true },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Повторить неудачные (2)' }));

    await waitFor(() => expect(api.bulkServersAction).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.bulkServersAction).mock.calls[1][0]).toEqual({
      action: 'sync',
      server_ids: [2, 3],
    });
    await waitFor(() => expect(screen.getByTestId('bulk-report')).toHaveTextContent('2/2'));
    expect(screen.queryByLabelText('Ошибки групповой операции')).toBeNull();
  });
});
