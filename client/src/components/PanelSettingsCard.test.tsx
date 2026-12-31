import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientSettings } from '../extensions/vpn/ClientSettings';
import { PanelSettingsCard } from './PanelSettingsCard';
import { api } from '../api';
import type { PanelSettings } from '../types';

vi.mock('../api', () => ({
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  },
}));

const loaded: PanelSettings = {
  public_url: 'https://panel.example.com',
  subscription_url: '',
  client_dns: '1.1.1.1, 8.8.8.8',
  client_mtu: 1280,
};

beforeEach(() => {
  vi.mocked(api.getSettings).mockReset().mockResolvedValue(loaded);
  vi.mocked(api.updateSettings).mockReset().mockImplementation(async (patch) => ({ ...loaded, ...patch }));
});

describe('PanelSettingsCard', () => {
  it('отправляет только изменённый MTU и не затирает внешне изменённый public_url', async () => {
    render(<ClientSettings />);

    fireEvent.change(await screen.findByLabelText('MTU клиентов'), { target: { value: '1400' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить параметры клиентов' }));

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateSettings).mock.calls[0][0]).toEqual({ client_mtu: 1400 });
  });

  it('по-прежнему отправляет публичный адрес, если его изменили в форме', async () => {
    render(<PanelSettingsCard />);

    await screen.findByLabelText(/Публичный адрес панели/);
    expect(screen.queryByLabelText('MTU клиентов')).toBeNull();
    expect(screen.queryByLabelText('DNS для клиентов')).toBeNull();
    fireEvent.change(screen.getByLabelText(/Публичный адрес панели/), {
      target: { value: 'https://new-panel.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить настройки' }));

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateSettings).mock.calls[0][0]).toEqual({ public_url: 'https://new-panel.example.com' });
  });
});
