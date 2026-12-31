import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SecurityView, type SecurityGroup } from './SecurityView';

vi.mock('../api', () => ({ api: {
  getSslStatus: async () => ({ enabled: true }),
  getCloudflarePanel: async () => ({}),
  getFail2banStatus: async () => ({ active: false }),
  getSettings: async () => ({ public_url: '', client_dns: '', client_mtu: 1280 }),
} }));
vi.mock('./security/HttpsCard', () => ({ HttpsCard: () => <div>Настройка HTTPS</div> }));
vi.mock('./security/Fail2banCard', () => ({ Fail2banCard: () => null }));
vi.mock('./security/PanelIpCard', () => ({ PanelIpCard: () => null }));
vi.mock('./security/DatabaseMaintenanceCard', () => ({ DatabaseMaintenanceCard: () => null }));
vi.mock('./GuestAccessCard', () => ({ GuestAccessCard: () => null }));
vi.mock('./OperatorAccessCard', () => ({ OperatorAccessCard: () => null }));
vi.mock('./ApiKeysCard', () => ({ ApiKeysCard: () => null }));
vi.mock('./TelegramCard', () => ({ TelegramCard: () => null }));
vi.mock('./NotificationsCard', () => ({ NotificationsCard: () => null }));
vi.mock('./BackupsCard', () => ({ BackupsCard: () => <div>Архивы</div> }));
vi.mock('./MigrationCard', () => ({ MigrationCard: () => null }));

function Settings() {
  const [group, setGroup] = useState<SecurityGroup>('protection');
  return <SecurityView group={group} onGroup={setGroup} publicUrl={null} />;
}

it('показывает статус защиты и сохраняет черновики между группами', async () => {
  render(<Settings />);
  expect(await screen.findByText('HTTPS включён')).toBeVisible();
  expect(screen.getByText('Настройка HTTPS')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Панель и меню' }));
  const address = await screen.findByLabelText('Публичный адрес панели');
  fireEvent.change(address, { target: { value: 'https://example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Копии и перенос' }));
  expect(screen.getByText('Архивы')).toBeVisible();
  expect(address).not.toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Панель и меню' }));
  expect(screen.getByLabelText('Публичный адрес панели')).toHaveValue('https://example.test');
});
