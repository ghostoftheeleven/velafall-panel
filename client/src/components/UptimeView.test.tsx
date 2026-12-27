import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { UptimeMaintenanceStatus } from './UptimeMaintenanceStatus';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UptimeView } from './UptimeView';
import { useUptime } from './uptime/useUptime';
import { api } from '../api';
import type { StatusAnnouncement, UptimeMonitor, UptimeSettings } from '../types';
import { FeedbackContext } from './ui/feedback-context';

vi.mock('../api', () => ({
  api: {
    getUptime: vi.fn(),
    createUptimeMonitor: vi.fn(),
    updateUptimeMonitor: vi.fn(),
    deleteUptimeMonitor: vi.fn(),
    checkUptimeMonitor: vi.fn(),
    saveUptimeSettings: vi.fn(),
    scheduleUptimeMaintenance: vi.fn(),
    cancelUptimeMaintenance: vi.fn(),
    getUptimeIncidents: vi.fn(),
    getUptimeIncidentTimeline: vi.fn(),
    getMonitorRevisions: vi.fn(),
    restoreMonitor: vi.fn(),
    getStatusAnnouncements: vi.fn(),
    createStatusAnnouncement: vi.fn(),
    updateStatusAnnouncement: vi.fn(),
    deleteStatusAnnouncement: vi.fn(),
  },
}));

const sampleMonitor = (patch: Partial<UptimeMonitor> = {}): UptimeMonitor => ({
  id: 1,
  name: 'Главный сайт',
  component_group: null,
  type: 'http',
  target: 'https://example.com',
  port: null,
  interval_sec: 60,
  timeout_ms: 10000,
  expected_status: 200,
  keyword: null,
  check_ssl: 1,
  server_id: null,
  notify_telegram: 1,
  enabled: 1,
  status: 'up',
  last_checked_at: '2026-12-12T10:00:00.000Z',
  last_latency_ms: 42,
  last_error: null,
  ssl_expires_at: null,
  ssl_days_remaining: null,
  fail_count: 0,
  uptime_24h: 100,
  uptime_7d: 100,
  uptime_30d: 100,
  avg_latency_24h: 42,
  maintenance_start: null,
  maintenance_end: null,
  recent_checks: [],
  ...patch,
});

const sampleAnnouncement = (patch: Partial<StatusAnnouncement> = {}): StatusAnnouncement => ({
  id: 1,
  kind: 'maintenance',
  severity: 'warn',
  title: 'Работы в центре обработки данных',
  body: 'Возможны кратковременные перерывы.',
  starts_at: '2027-01-10T02:00:00.000Z',
  ends_at: '2027-01-10T04:00:00.000Z',
  active: 1,
  created_at: '2026-12-12T10:00:00.000Z',
  ...patch,
});

const sampleData = (
  monitors: UptimeMonitor[] = [sampleMonitor()],
  settings: Partial<UptimeSettings> = {},
): { monitors: UptimeMonitor[]; settings: UptimeSettings } => ({
  monitors,
  settings: {
    status_page_enabled: false,
    status_page_title: 'Статус сервисов',
    ...settings,
  },
});

describe('UptimeView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getUptimeIncidents).mockResolvedValue({ items: [], total: 0 });
    vi.mocked(api.getStatusAnnouncements).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('останавливает отсчёт после окончания работ', () => {
    vi.useFakeTimers();
    const now = Date.now();
    render(<UptimeMaintenanceStatus start={new Date(now + 1000).toISOString()} end={new Date(now + 3000).toISOString()} />);
    expect(screen.getByText('Обслуживание запланировано')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText('Идёт обслуживание')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByText('Обслуживание завершено')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('загружает и отображает список мониторов, поддерживает ручную проверку', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData());
    vi.mocked(api.checkUptimeMonitor).mockResolvedValue(sampleMonitor({ last_latency_ms: 19 }));

    render(<UptimeView servers={[]} />);
    expect(await screen.findByText('Главный сайт')).toBeInTheDocument();
    expect(screen.getByText('Доступен')).toBeInTheDocument();

    const checkBtn = screen.getByTitle('Проверить сейчас');
    fireEvent.click(checkBtn);
    await waitFor(() => expect(api.checkUptimeMonitor).toHaveBeenCalledWith(1));
  });

  it('создаёт новый HTTP-монитор с группой статус-страницы и очищает таймер при размонтировании', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([]));
    vi.mocked(api.createUptimeMonitor).mockResolvedValue(sampleMonitor({ id: 2, name: 'API' }));
    vi.mocked(api.checkUptimeMonitor).mockResolvedValue(sampleMonitor({ id: 2, name: 'API' }));

    const { unmount } = render(<UptimeView servers={[]} />);
    const addBtn = await screen.findByRole('button', { name: /Добавить проверку/i });
    fireEvent.click(addBtn);

    const dialog = screen.getByRole('dialog', { name: 'Новая проверка доступности' });
    fireEvent.change(within(dialog).getByLabelText(/^Название$/i), { target: { value: 'API' } });
    fireEvent.change(within(dialog).getByLabelText(/^URL$/i), { target: { value: 'https://api.example.com/health' } });
    fireEvent.change(within(dialog).getByLabelText(/Группа на статус-странице/i), { target: { value: 'VPN-ноды' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Добавить$/i }));

    await waitFor(() => expect(api.createUptimeMonitor).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.createUptimeMonitor).mock.calls[0][0]).toMatchObject({
      name: 'API',
      type: 'http',
      target: 'https://api.example.com/health',
      port: null,
      component_group: 'VPN-ноды',
    });

    const callsBeforeUnmount = vi.mocked(api.getUptime).mock.calls.length;
    unmount();
    expect(vi.mocked(api.getUptime).mock.calls.length).toBe(callsBeforeUnmount);
  });

  it('при смене типа проверки сохраняет привязку и отправляет только параметры редактирования', async () => {
    const monitor = sampleMonitor({ notify_telegram: 0, enabled: 0, check_ssl: 0, keyword: 'ok', server_id: 7 });
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([monitor]));
    vi.mocked(api.updateUptimeMonitor).mockResolvedValue({ ...monitor, type: 'tcp', target: 'host.test', port: 443 });
    render(<UptimeView servers={[]} />);
    fireEvent.click(await screen.findByTitle('Редактировать'));
    const form = within(screen.getByRole('dialog', { name: 'Редактировать проверку' }));
    expect(form.getByLabelText('Уведомлять в Telegram')).not.toBeChecked();
    expect(form.getByLabelText('Проверять срок SSL')).not.toBeChecked();
    fireEvent.change(form.getByLabelText('Тип проверки'), { target: { value: 'tcp' } });
    fireEvent.change(form.getByLabelText('Хост или IP'), { target: { value: 'host.test' } });
    fireEvent.change(form.getByLabelText('Группа на статус-странице'), { target: { value: '   ' } });
    expect(form.getByLabelText('Порт')).toHaveValue(443);
    fireEvent.click(form.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.updateUptimeMonitor).toHaveBeenCalledWith(1, {
      name: monitor.name, component_group: null, type: 'tcp', target: 'host.test', port: 443,
      interval_sec: 60, timeout_ms: 10000, expected_status: 200, keyword: null,
      check_ssl: false, server_id: 7, notify_telegram: false, enabled: false,
    });
    expect(api.createUptimeMonitor).not.toHaveBeenCalled();
    expect(api.checkUptimeMonitor).not.toHaveBeenCalled();
  });

  it('применяет сохранённые настройки к первому снимку, не теряя прежние проверки', async () => {
    let finish!: () => void;
    vi.mocked(api.getUptime).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(sampleData());
    }));
    const { result } = renderHook(useUptime);
    await waitFor(() => expect(api.getUptime).toHaveBeenCalledOnce());
    const settings = { status_page_enabled: true, status_page_title: 'Доступность API' };
    act(() => result.current.setSettings(settings));
    await act(async () => finish());
    expect(result.current.settings).toEqual(settings);
    expect(result.current.monitors.map(m => m.id)).toEqual([1]);
  });

  it('объединяет создание и первую проверку с запоздалым снимком других мониторов', async () => {
    let finish!: () => void;
    vi.mocked(api.getUptime).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(sampleData([sampleMonitor()], { status_page_enabled: true }));
    }));
    const created = sampleMonitor({ id: 2, name: 'API' });
    const checked = { ...created, last_latency_ms: 21 };
    vi.mocked(api.checkUptimeMonitor).mockResolvedValueOnce(checked);
    const { result } = renderHook(useUptime);
    await waitFor(() => expect(api.getUptime).toHaveBeenCalledOnce());
    await act(async () => result.current.add(created));
    await act(async () => finish());
    expect(result.current.monitors).toEqual([sampleMonitor(), checked]);
    expect(result.current.settings.status_page_enabled).toBe(true);
    expect(api.checkUptimeMonitor).toHaveBeenCalledOnce();
  });

  it('обновляет совпавший id, если опрос уже увидел новый монитор, и не возвращает удалённый', async () => {
    const created = sampleMonitor({ id: 2, name: 'API' });
    vi.mocked(api.getUptime).mockResolvedValueOnce(sampleData())
      .mockResolvedValueOnce(sampleData([sampleMonitor(), { ...created, name: 'Предыдущая версия' }]));
    let finish!: () => void;
    vi.mocked(api.checkUptimeMonitor).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(created);
    }));
    const { result } = renderHook(useUptime);
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.reload());
    act(() => result.current.add(created));
    expect(result.current.monitors).toEqual([sampleMonitor(), created]);
    act(() => result.current.remove(2));
    await act(async () => finish());
    expect(result.current.monitors).toEqual([sampleMonitor()]);
  });

  it('возобновляет опрос после сетевой ошибки и не переносит старые изменения в новый снимок', async () => {
    vi.useFakeTimers();
    const toast = vi.fn();
    vi.mocked(api.getUptime).mockRejectedValueOnce(new Error('Нет связи')).mockResolvedValueOnce(sampleData());
    const { result } = renderHook(useUptime, { wrapper: ({ children }) =>
      <FeedbackContext.Provider value={{ toast, confirm: vi.fn(), alert: vi.fn() }}>{children}</FeedbackContext.Provider>,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(toast).toHaveBeenCalledWith('Нет связи', 'error');
    act(() => result.current.setSettings({ status_page_enabled: true, status_page_title: 'API' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(api.getUptime).toHaveBeenCalledTimes(2);
    expect(result.current.monitors).toEqual([sampleMonitor()]);
    expect(result.current.settings.status_page_enabled).toBe(false);
  });

  it('не применяет устаревший опрос поверх изменения и снимает таймер после закрытия', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    vi.mocked(api.getUptime)
      .mockResolvedValueOnce(sampleData())
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(sampleData()); }))
      .mockResolvedValue(sampleData([sampleMonitor({ enabled: 0 })]));
    vi.mocked(api.updateUptimeMonitor).mockResolvedValue(sampleMonitor({ enabled: 0 }));
    const { unmount } = render(<UptimeView servers={[]} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(api.getUptime).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(api.getUptime).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(screen.getByTitle('Поставить на паузу')); });
    expect(screen.getByTitle('Возобновить')).toBeVisible();
    await act(async () => { finish(); });
    expect(screen.getByTitle('Возобновить')).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(api.getUptime).toHaveBeenCalledTimes(3);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.getUptime).toHaveBeenCalledTimes(3);
  });

  it('показывает занятость отдельно для каждой параллельной проверки', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([sampleMonitor(), sampleMonitor({ id: 2, name: 'API' })]));
    let finish!: () => void;
    vi.mocked(api.checkUptimeMonitor)
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(sampleMonitor({ last_latency_ms: 30 })); }))
      .mockResolvedValueOnce(sampleMonitor({ id: 2, name: 'API', last_latency_ms: 21 }));
    render(<UptimeView servers={[]} />);
    const [first, second] = await screen.findAllByTitle('Проверить сейчас');
    fireEvent.click(first);
    fireEvent.click(second);
    expect(await screen.findByText('21 мс')).toBeVisible();
    expect(first).toBeDisabled();
    expect(second).toBeEnabled();
    await act(async () => { finish(); });
    expect(first).toBeEnabled();
    expect(screen.getByText('30 мс')).toBeVisible();
  });

  it('показывает ссылки на визуальную страницу, RSS и JSON при включённом публичном статусе', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([], { status_page_enabled: true }));

    render(<UptimeView servers={[]} />);

    const pageLink = await screen.findByRole('link', { name: /Открыть страницу/i });
    expect(pageLink).toHaveAttribute('href', '/status');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Копировать URL' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/status`);
    expect(screen.getByRole('link', { name: /RSS/i })).toHaveAttribute('href', '/api/uptime/public.rss');
    expect(screen.getByRole('link', { name: /JSON/i })).toHaveAttribute('href', '/api/uptime/public');
  });

  it('создаёт плановые работы для публичной статус-страницы', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([], { status_page_enabled: true }));
    vi.mocked(api.createStatusAnnouncement).mockResolvedValue(sampleAnnouncement({ id: 7 }));

    render(<UptimeView servers={[]} />);
    const card = await screen.findByRole('region', { name: 'Объявления и плановые работы' });
    fireEvent.click(within(card).getByRole('button', { name: /^Добавить$/i }));

    fireEvent.change(within(card).getByLabelText(/^Тип$/i), { target: { value: 'maintenance' } });
    fireEvent.change(within(card).getByLabelText(/Важность/i), { target: { value: 'warn' } });
    fireEvent.change(within(card).getByLabelText(/Заголовок/i), { target: { value: 'Работы в центре обработки данных' } });
    fireEvent.change(within(card).getByLabelText(/^Текст$/i), { target: { value: 'Возможны кратковременные перерывы.' } });
    fireEvent.change(within(card).getByLabelText(/Начало/i), { target: { value: '2027-01-10T02:00' } });
    fireEvent.change(within(card).getByLabelText(/Окончание/i), { target: { value: '2027-01-10T04:00' } });
    fireEvent.click(within(card).getByRole('button', { name: /Опубликовать/i }));

    await waitFor(() => expect(api.createStatusAnnouncement).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.createStatusAnnouncement).mock.calls[0][0]).toEqual({
      kind: 'maintenance',
      severity: 'warn',
      title: 'Работы в центре обработки данных',
      body: 'Возможны кратковременные перерывы.',
      starts_at: new Date('2027-01-10T02:00').toISOString(),
      ends_at: new Date('2027-01-10T04:00').toISOString(),
      active: true,
    });
    expect(await within(card).findByText('Работы в центре обработки данных')).toBeInTheDocument();
  });

  it('переключает видимость объявления и удаляет его после подтверждения', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData([], { status_page_enabled: true }));
    vi.mocked(api.getStatusAnnouncements).mockResolvedValue([sampleAnnouncement()]);
    vi.mocked(api.updateStatusAnnouncement).mockResolvedValue(sampleAnnouncement({ active: 0 }));
    vi.mocked(api.deleteStatusAnnouncement).mockResolvedValue({ ok: true });
    const feedback = {
      toast: vi.fn(),
      confirm: vi.fn().mockResolvedValue(true),
      alert: vi.fn().mockResolvedValue(undefined),
    };

    render(
      <FeedbackContext.Provider value={feedback}>
        <UptimeView servers={[]} />
      </FeedbackContext.Provider>,
    );

    const card = await screen.findByRole('region', { name: 'Объявления и плановые работы' });
    fireEvent.click(within(card).getByRole('button', { name: 'Скрыть «Работы в центре обработки данных»' }));
    await waitFor(() => expect(api.updateStatusAnnouncement).toHaveBeenCalledWith(1, { active: false }));

    fireEvent.click(within(card).getByRole('button', { name: 'Удалить «Работы в центре обработки данных»' }));
    await waitFor(() => expect(api.deleteStatusAnnouncement).toHaveBeenCalledWith(1));
    expect(feedback.confirm).toHaveBeenCalled();
  });

  it('скрывает кнопки изменения и добавления в режиме readOnly', async () => {
    vi.mocked(api.getUptime).mockResolvedValue(sampleData());
    render(<UptimeView servers={[]} readOnly />);
    expect(await screen.findByText('Главный сайт')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Добавить проверку/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Включить' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Объявления и плановые работы' })).not.toBeInTheDocument();
    expect(screen.queryByTitle('Проверить сейчас')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Поставить на паузу')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Запланировать обслуживание')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Редактировать')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Удалить')).not.toBeInTheDocument();
  });
});
