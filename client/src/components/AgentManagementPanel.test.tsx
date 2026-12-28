// @vitest-environment-options {"url":"https://panel.example/"}
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { hostsApi, type AgentJob } from '../api/hosts';
import { installRuntime } from '../api/agent-runtime-install';
import { installStandard } from '../api/agent-standard-install';
import { AgentManagementPanel } from './AgentManagementPanel';
import { FeedbackProvider } from './ui/Feedback';

vi.mock('../api/hosts', () => ({ hostsApi: { management: vi.fn(), pluginNode: vi.fn(), helper: vi.fn(), enqueue: vi.fn() } }));
vi.mock('../api/agent-runtime-install', () => ({installRuntime: vi.fn()}));
vi.mock('../api/agent-standard-install', () => ({installStandard: vi.fn()}));
const host = { id: 8, name: 'node', hostname: 'beta', kind: 'agent' as const, lastSeen: '', online: true,
  metrics: null, serverIds: [9], intervalSeconds: 20, desiredRevision: 1, appliedRevision: 1 };
const service = { serverId: 9, pluginId: 'amneziawg', name: 'AmneziaWG', container: 'awg0' };
const info = { connected: true, helper: true, services: [service], jobs: [] };
const job: AgentJob = { id: 'a', createdAt: Date.now(), expiresAt: Date.now()+10000, action: 'stop', result: null,
  serverId: 9, pluginId: 'amneziawg', target: 'awg0', state: 'queued' };

function open() {
  render(<FeedbackProvider><AgentManagementPanel host={host} names={new Map([[9,'Test']])} busy={false} /></FeedbackProvider>);
  expect(hostsApi.management).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Плагины и задания'));
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hostsApi.management).mockResolvedValue(info);
});

it('требует подтверждения остановки и блокирует повтор до обновления очереди', async () => {
  vi.mocked(hostsApi.management).mockResolvedValueOnce({ ...info, connected: false }).mockResolvedValue({ ...info, jobs: [job] });
  open();
  const stop = await screen.findByText('Остановить');
  fireEvent.click(stop);
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/до подключения агента/)).toBeVisible();
  expect(hostsApi.enqueue).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByText('Остановить'));
  fireEvent.click(stop);
  expect(await screen.findByText('В очереди')).toBeVisible();
  expect(stop).toBeDisabled();
  expect(hostsApi.enqueue).toHaveBeenCalledTimes(1);
  expect(hostsApi.enqueue).toHaveBeenCalledWith(8, service, 'stop');
});

it('не отправляет команду при отмене и предлагает проверить неизвестный исход', async () => {
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, jobs: [{ ...job, state: 'unknown' }] });
  open();
  fireEvent.click(await screen.findByText('Перезапустить'));
  fireEvent.click(within(await screen.findByRole('dialog')).getByText('Отмена'));
  await waitFor(() => expect(screen.getByText('Проверить')).toBeEnabled());
  expect(hostsApi.enqueue).not.toHaveBeenCalled();
  expect(screen.getByText(/Проверьте состояние службы/)).toBeVisible();
  fireEvent.click(screen.getByText('Проверить'));
  expect(hostsApi.enqueue).toHaveBeenCalledWith(8, service, 'status');
});

it('для старого агента отключает действия и выдаёт команду только по запросу', async () => {
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, helper: false, services: [service,
    { ...service, pluginId: 'bad;command', container: 'bogus' }] });
  vi.mocked(hostsApi.helper).mockResolvedValue({ command: 'installer.sh' });
  open();
  expect((await screen.findAllByText('Запустить'))[0]).toBeDisabled();
  fireEvent.click(screen.getByText('Настроить управление на сервере'));
  fireEvent.click(screen.getByText('Отдельные разрешения для существующих служб'));
  expect(screen.getByText('sudo velafall-agent-helper allow amneziawg awg0')).toBeVisible();
  expect(screen.queryByText(/bad;command/)).toBeNull();
  expect(hostsApi.helper).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Получить команду'));
  expect(await screen.findByText('installer.sh')).toBeVisible();
  expect(hostsApi.helper).toHaveBeenCalledWith(8, 'https://panel.example');
});

it('управляет службой systemd без SSH по локальному разрешению', async () => {
  const local = { serverId: 0, pluginId: 'sirena', name: 'Sirena', container: 'velafall-sirena.service' };
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, services: [local] });
  render(<FeedbackProvider><AgentManagementPanel host={{ ...host, serverIds: [] }} names={new Map()} busy={false} /></FeedbackProvider>);
  fireEvent.click(screen.getByText('Плагины и задания'));
  expect(await screen.findByText(/Локальное разрешение/)).toBeVisible();
  fireEvent.click(screen.getByText('Проверить'));
  expect(hostsApi.enqueue).toHaveBeenCalledWith(8, local, 'status');
});

const plugin = {pluginId:'sirena',name:'Сирена',commit:'a'.repeat(40),
  sha256:'b'.repeat(64),ready:true,servers:[]};

for (const pluginId of ['amneziawg','vless-reality','privatebin','librespeed','adguard-home','midnight-protocol',
  'rustdesk','caddy-manager','sirena','stalwart-mail']) {
  it('готовит привязку и устанавливает '+pluginId+' с минимальным набором полей',async()=>{
    vi.mocked(hostsApi.management).mockResolvedValue({...info,services:[],autoPlugins:true,workers:[{...plugin,pluginId}]});
    vi.mocked(hostsApi.pluginNode).mockResolvedValue({serverId:17});
    const install = ['amneziawg','vless-reality','privatebin','librespeed'].includes(pluginId) ? installStandard : installRuntime;
    vi.mocked(install).mockResolvedValue('Готово');
    open();
    const button = await screen.findByText('Установить');
    const address = ['amneziawg','vless-reality','rustdesk'].includes(pluginId) ? 'node.example.org' : undefined;
    expect(screen.queryByLabelText('Название ноды')).toBeNull();
    if (address) {
      expect(button).toBeDisabled();
      fireEvent.change(screen.getByLabelText(/IP или домен/),{target:{value:address}});
    } else expect(screen.queryByLabelText(/IP или домен/)).toBeNull();
    if (pluginId === 'stalwart-mail') {
      expect(button).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Почтовый домен'),{target:{value:'example.org'}});
    }
    fireEvent.click(button);
    const dialog = within(await screen.findByRole('dialog'));
    expect(hostsApi.pluginNode).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByText('Установить'));
    await waitFor(()=>expect(install).toHaveBeenCalledWith(pluginId,17,expect.objectContaining({
      mail_domain:pluginId==='stalwart-mail'?'example.org':'',
    })));
    expect(hostsApi.pluginNode).toHaveBeenCalledWith(8,pluginId,address);
  });
}

it('сохраняет привязку при ошибке и не требует адрес повторно',async()=>{
  const worker = {...plugin,pluginId:'rustdesk',servers:[{id:17,name:'test',enabled:true}]};
  vi.mocked(hostsApi.management).mockResolvedValue({...info,autoPlugins:true,workers:[worker]});
  vi.mocked(hostsApi.pluginNode).mockResolvedValue({serverId:17});
  vi.mocked(installRuntime).mockRejectedValue(new Error('Ошибка службы'));
  open();
  fireEvent.click(await screen.findByText('Установить'));
  expect(screen.queryByLabelText(/IP или домен/)).toBeNull();
  fireEvent.click(within(await screen.findByRole('dialog')).getByText('Установить'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Ошибка службы');
  expect(hostsApi.pluginNode).toHaveBeenCalledWith(8,'rustdesk',undefined);
});

it('не предлагает установку поверх существующего сервиса',async()=>{
  vi.mocked(hostsApi.management).mockResolvedValue({...info, autoPlugins:true, workers:[{...plugin,pluginId:'amneziawg'}]});
  open();
  await screen.findByText('Сирена');
  expect(screen.queryByText('Установить')).toBeNull();
});

it('готовит локальные разрешения только для выбранного плагина и допустимой цели', async () => {
  vi.mocked(hostsApi.management).mockResolvedValue({...info, services: [], plugins: [
    {pluginId: 'sirena', name: 'Sirena'}, {pluginId: 'privatebin', name: 'PrivateBin'},
  ]});
  open();
  fireEvent.click(await screen.findByText('Настроить управление на сервере'));
  fireEvent.click(screen.getByText('Отдельные разрешения для существующих служб'));
  const select = screen.getByRole('combobox');
  const input = screen.getByLabelText('Имя контейнера или службы');
  fireEvent.change(select, {target: {value:'sirena'}});
  for (const value of ['sshd.service', 'abc;id', 'velafall-panel.service']) {
    fireEvent.change(input, {target: {value}});
    expect(screen.queryByText(/sudo velafall-agent-helper allow/)).toBeNull();
  }
  fireEvent.change(input, {target: {value:'velafall-sirena.service'}});
  expect(screen.getByText('sudo velafall-agent-helper allow sirena velafall-sirena.service')).toBeVisible();
  fireEvent.change(select, {target: {value:'privatebin'}});
  expect(input).toHaveValue('');
  fireEvent.change(input, {target: {value:'dementia-plg-privatebin'}});
  expect(screen.getByText('sudo velafall-agent-helper allow privatebin dementia-plg-privatebin')).toBeVisible();
  expect(hostsApi.enqueue).not.toHaveBeenCalled();
});

it('отличает обнаруженную службу от подтверждённого разрешения', async () => {
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, services: [
    { ...service, approved: false },
    { ...service, pluginId: 'vless-reality', name: 'VLESS', container: 'vless0', approved: true },
  ] });
  open();
  const deniedRow = within((await screen.findByText('awg0')).closest('div')!.parentElement!);
  for (const action of ['Проверить', 'Запустить', 'Остановить', 'Перезапустить'])
    expect(deniedRow.getByText(action)).toBeDisabled();
  expect(deniedRow.getByText('Нет разрешения на сервере. Выполните команду:')).toBeVisible();
  expect(deniedRow.getByText('sudo velafall-agent-helper allow amneziawg awg0')).toBeVisible();
  fireEvent.click(deniedRow.getByText('Запустить'));
  expect(hostsApi.enqueue).not.toHaveBeenCalled();
  const allowedRow = within(screen.getByText('vless0').closest('div')!.parentElement!);
  for (const action of ['Проверить', 'Запустить', 'Остановить', 'Перезапустить'])
    expect(allowedRow.getByText(action)).toBeEnabled();
});

it('показывает ручной режим один раз и только без autoPlugins', async () => {
  open();
  await screen.findByText('awg0');
  expect(screen.getAllByText('Ручной режим')).toHaveLength(1);
  expect(screen.getAllByText(/Агент управляет только службами с отдельным разрешением/)).toHaveLength(1);
});

it('не показывает ручной режим в автоматическом режиме и без управления', async () => {
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, autoPlugins: true,
    services: [{ ...service, approved: true }] });
  open();
  await screen.findByText('awg0');
  expect(screen.queryByText('Ручной режим')).toBeNull();
  expect(screen.queryByText(/Агент управляет только службами/)).toBeNull();
});

it('помечает установленный сервис по транспорту: агент, SSH или без пометки', async () => {
  const worker = (pluginId: string, name: string, servers: { id: number; name: string; enabled: boolean; hasSsh?: boolean }[]) =>
    ({ ...plugin, pluginId, name, servers });
  vi.mocked(hostsApi.management).mockResolvedValue({ ...info, autoPlugins: true,
    services: [
      { serverId: 9, pluginId: 'w-ssh', name: 'W SSH', container: 'c1' },
      { serverId: 9, pluginId: 'w-agent', name: 'W Agent', container: 'c2' },
      { serverId: 9, pluginId: 'w-plain', name: 'W Plain', container: 'c3' },
    ],
    workers: [
      worker('w-ssh', 'W SSH', [{ id: 9, name: 'srv', enabled: false, hasSsh: true }]),
      worker('w-agent', 'W Agent', [{ id: 9, name: 'srv', enabled: true, hasSsh: true }]),
      worker('w-plain', 'W Plain', [{ id: 9, name: 'srv', enabled: false }]),
    ] });
  open();
  expect(await screen.findByText('Установлен · SSH')).toBeVisible();
  expect(screen.getByText('Установлен · агент')).toBeVisible();
  expect(screen.getByText('Установлен')).toBeVisible();
});
