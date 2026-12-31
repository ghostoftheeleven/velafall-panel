import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api } from '../../api';
import type { SslStatus } from '../../types';
import { CloudflareTab } from './CloudflareTab';
import { HttpsCard } from './HttpsCard';
import { FeedbackProvider } from '../ui/Feedback';

vi.mock('../../api', () => ({
  api: {
    verifyCloudflareToken: vi.fn(),
    getCloudflareZones: vi.fn(),
    issueLetsEncryptCf: vi.fn(),
    getCloudflarePanel: vi.fn(),
    configureCloudflarePanel: vi.fn(),
    disableCloudflarePanel: vi.fn(),
    toggleSsl: vi.fn(),
  },
}));
vi.mock('./https', () => ({ HTTPS_SWITCH_NOTE: '', switchToHttps: vi.fn() }));

const status = {
  enabled: false,
  domain: '',
  origin_ip: '',
  port: 443,
  url: null,
  token_saved: true,
  email: 'a@example.com',
  listener_ready: false,
  error: null,
  https_ports: [443, 8443],
};

const emptySsl: SslStatus = {
  enabled: false,
  hasCert: false,
  domain: null,
  mode: null,
  expiresAt: null,
  autoRenew: false,
  cfTokenSaved: false,
  email: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getCloudflarePanel).mockResolvedValue(status);
  vi.mocked(api.verifyCloudflareToken).mockResolvedValue({ valid: true, message: 'OK' });
  vi.mocked(api.getCloudflareZones).mockResolvedValue([{ id: 'a', name: 'example.com' }]);
  vi.mocked(api.issueLetsEncryptCf).mockResolvedValue({ success: true });
  vi.mocked(api.configureCloudflarePanel).mockResolvedValue({
    ...status,
    enabled: true,
    domain: 'panel.example.com',
    url: 'https://panel.example.com',
    origin_ip: '203.0.113.9',
  });
  vi.mocked(api.disableCloudflarePanel).mockResolvedValue({
    ...status,
    enabled: false,
    domain: 'panel.example.com',
    url: 'https://panel.example.com',
  });
});

describe('единая карточка «Домен и HTTPS» и Cloudflare', () => {
  it('показывает сохранённый токен для HTTPS и позволяет проверить его без ввода секрета', async () => {
    render(
      <FeedbackProvider>
        <CloudflareTab
          sslStatus={{
            enabled: true,
            hasCert: true,
            domain: 'panel.example.com',
            mode: 'letsencrypt_cf',
            expiresAt: null,
            autoRenew: true,
            cfTokenSaved: true,
            email: 'a@example.com',
          }}
          setMessage={vi.fn()}
          onReload={vi.fn()}
        />
      </FeedbackProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Токен Cloudflare сохранён');
    expect(screen.getByLabelText('API токен Cloudflare')).toHaveValue('');
    expect(screen.getByLabelText('API токен Cloudflare')).not.toBeRequired();
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    await waitFor(() => expect(api.verifyCloudflareToken).toHaveBeenCalledWith(''));
    fireEvent.click(screen.getByRole('button', { name: /Выпустить сертификат/ }));
    await waitFor(() =>
      expect(api.issueLetsEncryptCf).toHaveBeenCalledWith({
        domain: 'panel.example.com',
        email: 'a@example.com',
        token: '',
        createARecord: true,
      }),
    );
  });

  it('без сохранённого токена поле обязательно и кнопка выпуска недоступна', () => {
    render(
      <FeedbackProvider>
        <CloudflareTab setMessage={vi.fn()} onReload={vi.fn()} />
      </FeedbackProvider>,
    );
    expect(screen.getByLabelText('API токен Cloudflare')).toBeRequired();
    expect(screen.getByRole('button', { name: /Выпустить сертификат/ })).toBeDisabled();
  });

  it('настраивает проксируемый домен через переключатель в единой карточке и позволяет отключить проксирование', async () => {
    const changed = vi.fn();
    render(
      <FeedbackProvider>
        <HttpsCard sslStatus={emptySsl} onStatusChange={vi.fn()} onReload={vi.fn()} onDomainChanged={changed} />
      </FeedbackProvider>,
    );

    await screen.findByText(/Токен Cloudflare сохранён/);
    expect(screen.getByText(/Для прямого доступа к другим сервисам/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Проксировать панель через Cloudflare/));
    expect(screen.getByText(/Full \(strict\)/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Отдельный домен панели'), { target: { value: 'panel.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Настроить домен и включить проксирование' }));

    const dialog = await screen.findByRole('dialog');
    expect(api.configureCloudflarePanel).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Настроить домен' }));

    await waitFor(() =>
      expect(api.configureCloudflarePanel).toHaveBeenCalledWith({
        domain: 'panel.example.com',
        token: '',
        origin_ip: '',
        email: 'a@example.com',
        port: 443,
      }),
    );
    expect(await screen.findByRole('link', { name: 'https://panel.example.com' })).toBeInTheDocument();
    expect(changed).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Отключить проксирование' }));
    const disableDialog = await screen.findByRole('dialog');
    fireEvent.click(within(disableDialog).getByRole('button', { name: 'Отключить' }));
    await waitFor(() => expect(api.disableCloudflarePanel).toHaveBeenCalledTimes(1));
  });
});
