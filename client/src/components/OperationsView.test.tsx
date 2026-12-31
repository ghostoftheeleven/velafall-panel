vi.mock('../api/hosts', () => ({ hostsApi: { list: vi.fn().mockResolvedValue([]), operations: vi.fn().mockResolvedValue({ items: [], rollout: null }) } }));
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api } from '../api';
import type { Server } from '../types';
import OperationsView from './OperationsView';
import { FeedbackContext } from './ui/feedback-context';

vi.mock('../api', () => ({ api: { getPanelOperations: vi.fn().mockResolvedValue([]), verifyBackup: vi.fn(), getSyncJobs: vi.fn(), enqueueSync: vi.fn() } }));

it('перед повтором показывает объём изменений и отправляет только неудачные ноды', async () => {
  const confirm = vi.fn().mockResolvedValue(true);
  vi.mocked(api.getSyncJobs).mockResolvedValue([{
    id: 1, actor: 'a', created_at: new Date().toISOString(), finished_at: new Date().toISOString(),
    items: [{server_id: 1, state: 'done', error: null}, {server_id: 2, state: 'failed', error: 'Ошибка'}],
  }]);
  vi.mocked(api.enqueueSync).mockResolvedValue({ id: 2 });
  render(<FeedbackContext.Provider value={{confirm, toast: vi.fn(), alert: vi.fn()}}>
    <OperationsView servers={[{id:1,name:'A'}, {id:2,name:'B',client_count:5}] as Server[]} />
  </FeedbackContext.Provider>);
  fireEvent.click(await screen.findByText(/Повторить неудачные/));
  await waitFor(() => expect(api.enqueueSync).toHaveBeenCalledWith([2]));
  expect(confirm.mock.calls[0][0].message).toContain('записей — 5');
});

it('повторяет только проверку после подтверждения, не переотправляет прерванную загрузку', async () => {
  const confirm = vi.fn().mockResolvedValue(true);
  vi.mocked(api.getSyncJobs).mockResolvedValue([]);
  vi.mocked(api.getPanelOperations).mockResolvedValue([
    { kind: 'backup', started_at: null, finished_at: null, state: 'review' },
    { kind: 'mirror', started_at: null, finished_at: null, state: 'failed' },
  ]);
  vi.mocked(api.verifyBackup).mockResolvedValue({ success: true });
  render(<FeedbackContext.Provider value={{ confirm, toast: vi.fn(), alert: vi.fn() }}>
    <OperationsView servers={[]} />
  </FeedbackContext.Provider>);
  expect(await screen.findByText('Требуется проверка')).toBeVisible();
  expect(api.verifyBackup).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Повторить проверку'));
  await waitFor(() => expect(api.verifyBackup).toHaveBeenCalledWith(true));
  expect(confirm).toHaveBeenCalledTimes(1);
});

it('ищет по хосту и не теряет выбор при смене запроса', async () => {
  vi.mocked(api.getSyncJobs).mockResolvedValue([]);
  vi.mocked(api.getPanelOperations).mockResolvedValue([]);
  render(<FeedbackContext.Provider value={{ confirm: vi.fn(), toast: vi.fn(), alert: vi.fn() }}>
    <OperationsView servers={[{ id: 1, name: 'Рига', host: 'lv.example' }, { id: 2, name: 'Прага', host: 'cz.example' }] as Server[]} />
  </FeedbackContext.Provider>);
  await screen.findByText('История пока пуста.');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'LV.' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.change(search, { target: { value: 'прага' } });
  expect(screen.getByRole('checkbox')).not.toBeChecked();
  expect(screen.getByText('Проверить и запустить (1)')).toBeEnabled();
});
