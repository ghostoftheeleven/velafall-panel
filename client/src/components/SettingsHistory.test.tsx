import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { request } from '../api/client';
import { SettingsHistory } from './SettingsHistory';

vi.mock('../api/client', () => ({ API_BASE: '/api', request: vi.fn(), json: (body: object) => ({ body: JSON.stringify(body) }) }));

it('сравнение и загрузка прошлой версии меняют только форму', async () => {
  vi.mocked(request).mockResolvedValueOnce([{ id: 8, actor: 'admin', created_at: '2026-12-01T00:00:00Z', fields: ['client_mtu'], comment: '' }])
    .mockResolvedValueOnce({ client_mtu: 1280, public_url:'https://other.invalid' }).mockResolvedValueOnce({ success: true });
  const draft = vi.fn();
  render(<SettingsHistory scope="panel" fields={{client_mtu:'MTU'}} current={{ client_mtu: 1300 }} onDraft={draft} />);
  fireEvent.click(screen.getByText('История настроек за 30 дней'));
  fireEvent.click(await screen.findByText('MTU'));
  expect(await screen.findByText('1300')).toBeVisible();
  expect(draft).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Комментарий к изменению'), { target: { value: 'Смена сети' } });
  fireEvent.click(screen.getByText('Записать комментарий'));
  await waitFor(() => expect(screen.getByText('Записать комментарий')).toBeDisabled());
  fireEvent.click(screen.getByText('Подставить в форму'));
  expect(draft).toHaveBeenCalledWith({ client_mtu: 1280 });
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith('/api/settings/history/panel/8/comment', expect.objectContaining({ method: 'PUT' }), expect.any(String));
});
