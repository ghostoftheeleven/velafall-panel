// @vitest-environment-options {"url":"https://panel.example/"}
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { hostsApi } from '../api/hosts';
import type { Server } from '../types';
import { ConvertToAgent } from './ConvertToAgent';

vi.mock('../api/hosts', () => ({ hostsApi: { convert: vi.fn(), conversion: vi.fn() } }));
const server = {id: 14, name: 'node', host: 'node.example', remote_panel_id: null, has_ssh_key: true} as Server;
const changed = vi.fn();
const label = 'Перевести на агент';
const idle = {state: 'idle' as const, message: ''};
const running = {state: 'running' as const, message: 'Установка…'};
const succeeded = {state: 'succeeded' as const, message: 'Агент подключён'};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hostsApi.conversion).mockResolvedValue(idle);
});
function open() {
  render(<ConvertToAgent server={server} onChanged={changed} />);
  expect(hostsApi.conversion).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name: label}));
}

it('предлагает перевод только локальным SSH-серверам без активного агента', () => {
  const component = (patch: Partial<Server>) => <ConvertToAgent server={{...server, ...patch}} onChanged={changed} />;
  const {rerender} = render(component({has_ssh_password: true, has_ssh_key: false}));
  expect(screen.getByText(label)).toBeEnabled();
  for (const patch of [{agent_managed: true}, {remote_panel_id: 7}, {installing: true}, {has_ssh_key: false}]) {
    rerender(component(patch));
    expect(screen.queryByText(label)).toBeNull();
  }
});

it('по подтверждению отправляет только ID, адрес панели и автоматический режим, после успеха обновляет сервер', async () => {
  vi.mocked(hostsApi.convert).mockResolvedValue(running);
  vi.mocked(hostsApi.conversion).mockResolvedValueOnce(idle).mockResolvedValue(succeeded);
  open();
  const url = screen.getByLabelText('HTTPS-адрес панели для сервера');
  await waitFor(() => expect(url).toBeEnabled());
  expect(url).toHaveValue('https://panel.example');
  const automatic = screen.getByRole('checkbox', {name: 'Управлять официальными плагинами из панели'});
  expect(automatic).toBeChecked();
  expect(automatic).toBeEnabled();
  expect(hostsApi.convert).not.toHaveBeenCalled();
  fireEvent.change(url, {target: {value:'https://public.example:8080'}});
  fireEvent.click(screen.getByText('Установить агент'));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(hostsApi.convert).toHaveBeenCalledExactlyOnceWith(14,'https://public.example:8080', true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('без отметки отправляет ручной режим', async () => {
  vi.mocked(hostsApi.convert).mockResolvedValue(succeeded);
  vi.mocked(hostsApi.conversion).mockResolvedValueOnce(idle).mockResolvedValue(succeeded);
  open();
  const submit = screen.getByText('Установить агент');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(hostsApi.convert).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(submit);
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(hostsApi.convert).toHaveBeenCalledExactlyOnceWith(14, 'https://panel.example', false);
});

it('после потери ответа проверяет состояние вместо повторной установки', async () => {
  vi.mocked(hostsApi.convert).mockRejectedValue(new Error('Связь потеряна'));
  vi.mocked(hostsApi.conversion).mockResolvedValueOnce(idle).mockResolvedValue(succeeded);
  open();
  const submit = screen.getByText('Установить агент');
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('Связь потеряна');
  fireEvent.click(screen.getByText('Проверить состояние'));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(hostsApi.convert).toHaveBeenCalledOnce();
});

it('наблюдает за уже начатой установкой без повторного запуска', async () => {
  vi.mocked(hostsApi.conversion).mockResolvedValueOnce(running)
    .mockResolvedValue({state:'failed',message:'Нет прав sudo'});
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('Нет прав sudo');
  expect(hostsApi.convert).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
});
