import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import { hostsApi, type MonitoredHost } from '../api/hosts';
import type { Overview, PanelEvent, Server } from '../types';
import { Inbox } from './Inbox';
import OverviewView from './OverviewView';
import { trafficRate } from '../overview';

vi.mock('../api/hosts', () => ({ hostsApi: { list: vi.fn() } }));
vi.mock('../api', () => ({ api: { getEvents: vi.fn(), getOverview: vi.fn(), compareServerMetrics: vi.fn() } }));
vi.mock('./PluginWidgetsRow', () => ({ PluginWidgetsRow: () => null }));

const props = { servers: [{ id: 7, name: 'Riga', indicator: 'bad' }] as Server[], onAddServer: vi.fn(), plugins: [], servicesOnly: false };
const data: Overview = {
  since: 0, hour: 2400, traffic: [{ hour: 2400, rx: 1024, tx: 1024 }, { hour: 2376, rx: 2048, tx: 0 }],
  monitors: { up: 1, total: 2 }, payments: [], services: [{ server_id: 7, plugin_id: 'sample', updated_at: '2026-12-15 10:00:00', status: 'stopped' }],
  backups: { enabled: false, last: null, verified: null, failed: false, verificationFailed: false },
};
beforeEach(() => {
  localStorage.clear();
  vi.mocked(hostsApi.list).mockResolvedValue([]);
  vi.mocked(api.getOverview).mockResolvedValue(data);
  vi.mocked(api.getEvents).mockResolvedValue({ items: [], total: 0 });
});

it('STRATA: скорость учитывает оба направления, смену часа и пропуски', () => {
  const first = { ...data, time: 1000 };
  const second = { ...first, hour: 2401, time: 61000,
    traffic: [{ hour: 2400, rx: 1054, tx: 1024 }, { hour: 2401, rx: 10, tx: 20 }] };
  expect(trafficRate(first, second)).toBe(1);
  expect(trafficRate(undefined, first)).toBeNull();
  expect(trafficRate(first, { ...second, time: 300000 })).toBeNull();
  expect(trafficRate(first, { ...second, traffic: [] })).toBeNull();
  expect(trafficRate(first, { ...second, since: 500 })).toBeNull();
});

it('STRATA: различает статус сервиса и отметку, запоминает скрытые слои', async () => {
  const plugins = [{ id: 'sample', name: 'Sample' }] as import('../types').CatalogPluginItem[];
  const servers = [...props.servers, { id: 8, name: 'Bern', plugin_badges: ['Sample'] } as Server];
  const first = render(<OverviewView {...props} plugins={plugins} servers={servers} owner="layers" />);
  expect((await screen.findByText('Остановлен')).closest('a')).toHaveAttribute('href', '#/servers/7');
  expect(screen.getByText('Отметка').closest('a')).toHaveAttribute('href', '#/servers/8');
  expect(api.compareServerMetrics).toHaveBeenCalledWith([7, 8], '1h');
  fireEvent.click(screen.getByLabelText('Видимые слои'));
  fireEvent.click(screen.getByLabelText('Sample'));
  first.unmount();
  render(<OverviewView {...props} plugins={plugins} servers={servers} owner="layers" />);
  await screen.findByText('Пока нет событий');
  expect(screen.queryByText('Остановлен')).toBeNull();
});

it('суммирует только видимый период и сохраняет раскладку отдельно для каждого пользователя', async () => {
  const first = render(<OverviewView {...props} owner="1" />);
  fireEvent.click(screen.getByText('Настроить'));
  fireEvent.click(screen.getByLabelText('Трафик VPN'));
  fireEvent.click(screen.getByText('Готово'));
  expect(await screen.findByText('2 KB')).toBeInTheDocument();
  fireEvent.click(screen.getByText('7 дн.'));
  expect(screen.getByText('4 KB')).toBeInTheDocument();
  expect(screen.getByText('Открыть сервер').closest('a')).toHaveAttribute('href', '#/servers/7');
  first.unmount();
  const again = render(<OverviewView {...props} owner="1" />);
  expect(await screen.findByText('2 KB')).toBeInTheDocument();
  again.unmount();
  render(<OverviewView {...props} owner="2" />);
  expect(screen.queryByText('Трафик VPN')).toBeNull();
});

it('на чистой панели предлагает подключить сервер и не показывает VPN или подписки', async () => {
  render(<OverviewView {...props} servers={[]} owner="1" />);
  fireEvent.click(screen.getByText('Добавить сервер'));
  expect(props.onAddServer).toHaveBeenCalledOnce();
  await screen.findByText('Пока нет событий');
  expect(screen.queryByText(/подписок|VPN|пользователи/i)).toBeNull();
});

it('показывает проблему связи раньше диска и считает доступный хост без VPN', async () => {
  const disk = { id: 8, name: 'Берлин', status: 'uninstalled', monitor_status: 'online', metrics: { disk_percent: 92 } } as Server;
  render(<OverviewView {...props} servers={[disk, ...props.servers]} owner="1" />);
  expect(screen.getByRole('link', { name: /Нет связи с сервером/ })).toHaveAttribute('href', '#/servers/7');
  expect(screen.getByText('Серверы в сети: 1 из 2')).toBeVisible();
  expect(screen.getByText('Открыть сервер').closest('a')).toHaveAttribute('href', '#/servers/7');
  fireEvent.click(screen.getByText(/Ещё требуют внимания/));
  expect(await screen.findByText('Диск заполнен на 92%')).toBeVisible();
});

it('сервисы показывают сохранённое состояние и ведут к нужному серверу', async () => {
  render(<OverviewView {...props} servicesOnly owner="1" />);
  expect((await screen.findByText('Остановлен')).closest('a')).toHaveAttribute('href', '#/servers/7');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Другой' } });
  expect(screen.getByText('Ничего не найдено.')).toBeInTheDocument();
});

it('объединяет повторы по объекту, запоминает прочтение и не сохраняет текст сообщений', async () => {
  const items = [3, 2, 1].map(id => ({ id, level: 'error', type: 'server.down', entity_kind: 'server', entity_id: id > 1 ? '7' : '8', message: `Сообщение ${id}`, created_at: '2026-12-15 10:00:00' })) as PanelEvent[];
  vi.mocked(api.getEvents).mockResolvedValue({ items, total: 3 });
  render(<Inbox owner="1" />);
  fireEvent.click(await screen.findByLabelText('Уведомления: 2 непрочитанных'));
  expect(screen.getByText('Ошибка × 2')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Прочитать все'));
  await waitFor(() => expect(screen.getByLabelText('Уведомления: 0 непрочитанных')).toBeInTheDocument());
  expect(localStorage.getItem('dementia.inbox.1')).not.toContain('Сообщение');
});

it('усредняет нагрузку доступных серверов по каждой метрике отдельно и ведёт в каталог', async () => {
  const servers = [
    { id: 1, indicator: 'ok', metrics: { cpu_percent: 0, ram_percent: 60 } },
    { id: 2, indicator: 'ok', metrics: { cpu_percent: 40, ram_percent: null } },
    { id: 3, indicator: 'bad', metrics: { cpu_percent: 100, ram_percent: 100 } },
  ] as Server[];
  render(<OverviewView {...props} servers={servers} owner="metrics" />);
  const metrics = screen.getByRole('link', { name: /Средняя нагрузка/ });
  expect(metrics).toHaveAttribute('href', '#/servers');
  expect(metrics).toHaveTextContent('ЦП 20%');
  expect(metrics).toHaveTextContent('ОЗУ 60%');
  expect(screen.getByRole('link', { name: /Плагины/ })).toHaveAttribute('href', '#/plugins');
  await screen.findByText('Пока нет событий');
});

it('для VPN показывает обе линии, различает нулевой трафик и время до начала учёта', async () => {
  const plugins = [{ id: 'amneziawg', name: 'AmneziaWG' }] as import('../types').CatalogPluginItem[];
  vi.mocked(api.getOverview).mockResolvedValue({ ...data, since: (data.hour - 2) * 3600,
    traffic: [{ hour: data.hour, rx: 1024, tx: 2048 }] });
  const { container } = render(<OverviewView {...props} plugins={plugins} owner="vpn" />);
  expect(await screen.findByText('↓ Получено 2 KB')).toBeVisible();
  expect(screen.getByText('↑ Отдано 1 KB')).toBeVisible();
  expect(container.querySelectorAll('[data-block="traffic"] linearGradient')).toHaveLength(2);
  const links = screen.getAllByRole('link', { name: /AmneziaWG/ });
  expect(links).toHaveLength(1);
  for (const link of links) expect(link).toHaveAttribute('href', '#/plugins/amneziawg');
  fireEvent.focus(screen.getAllByRole('button', { name: /нет замеров/ })[0]);
  expect(screen.getByText('Нет замеров', { selector: 'strong' })).toBeVisible();
  fireEvent.focus(screen.getAllByRole('button', { name: /UTC: 0 / })[0]);
  expect(screen.queryByText('Нет замеров', { selector: 'strong' })).toBeNull();
});

it('в единой матрице сортирует сбои и свежие замеры до разбиения на страницы', async () => {
  const servers = Array.from({ length: 9 }, (_, id) => ({
    id, name: `Сервер ${id}`, indicator: id === 8 ? 'bad' : 'ok', agent_managed: id === 6,
    metrics: { cpu_percent: id === 0 ? 99 : id, recorded_at: id === 0 ? '2021-01-01 10:00:00' : null },
  })) as Server[];
  render(<OverviewView {...props} servers={servers} owner="ranking" />);
  const sort = screen.getByLabelText('Сортировка серверов');
  expect(screen.queryByText('Все серверы (9)')).toBeNull();
  fireEvent.change(sort, { target: { value: 'state' } });
  expect(screen.getAllByRole('link', { name: /^Открыть узел/ })[0]).toHaveAttribute('href', '#/servers/8');
  expect(screen.queryByText('99%')).toBeNull();
  fireEvent.change(sort, { target: { value: 'cpu' } });
  expect(screen.getAllByRole('link', { name: /^Открыть узел/ })[0]).toHaveAttribute('href', '#/servers/7');
  expect(screen.getByRole('link', { name: /^Открыть узел: Сервер 6/ })).toHaveAttribute('href', '#/servers/6');
  await screen.findByText('Пока нет событий');
});

it('связывает состояние сервисов и проверок с нужными разделами', async () => {
  render(<OverviewView {...props} owner="links" />);
  expect(await screen.findByRole('link', { name: /01\s*Сервисы/ })).toHaveAttribute('href', '#/services');
  expect(screen.getByRole('link', { name: /Мониторинг\s*1 из 2 в норме/ })).toHaveAttribute('href', '#/uptime');
  expect(screen.getByRole('link', { name: /Резервная копия\s*Нет расписания/ })).toHaveAttribute('href', '#/security/backups');
});

it('считает агентов отдельно от локальной машины и привязанных серверов', async () => {
  vi.mocked(hostsApi.list).mockResolvedValue([
    { kind: 'local', online: true }, { kind: 'agent', name: 'Тула', online: false },
    { kind: 'agent', name: 'Тверь', online: true, serverIds: [7, 8] },
  ] as MonitoredHost[]);
  render(<OverviewView {...props} owner="agents" />);
  expect((await screen.findByText('Агенты в сети: 1 из 2')).closest('a')).toHaveAttribute('href', '#/servers');
  expect(screen.getByText('Нет связи: Тула')).toBeVisible();
});

it('не дублирует сервис в разделе сервисов, если он уже есть в data.services и plugin_badges', async () => {
  vi.mocked(api.getOverview).mockResolvedValue({
    ...data,
    services: [{ server_id: 7, plugin_id: 'caddy-manager', updated_at: '2026-12-15 10:00:00', status: 'running' }],
  });
  const plugins = [{ id: 'caddy-manager', name: 'Caddy', installed_version: '1.0.0', has_client_bundle: true }] as import('../types').CatalogPluginItem[];
  const servers = [{ id: 7, name: 'Riga', indicator: 'ok', plugin_badges: ['Caddy', 'Сирена SIEM'] }] as Server[];
  render(<OverviewView {...props} servers={servers} plugins={plugins} servicesOnly owner="dedupe" />);
  expect(await screen.findByText('Показано: 2. Отметка плагина подтверждает установку. Состояние видно после проверки.')).toBeVisible();
  expect(screen.getAllByText('Caddy')).toHaveLength(1);
  expect(screen.getByText('Работает')).toBeVisible();
  expect(screen.getByText('Сирена SIEM')).toBeVisible();
  expect(screen.getAllByText('Отмечен плагином')).toHaveLength(1);
});

it('берёт идентификатор владельца, два экземпляра и худшее состояние из общего реестра', async () => {
  const plugins = [{ id: 'mail', name:'Почта', enabled:true, has_client_bundle:true }] as import('../types').CatalogPluginItem[];
  const servers = [{ id:7, name:'Riga', plugin_badges:['Mail (старое имя)'] }] as Server[];
  vi.mocked(api.getOverview).mockResolvedValue({...data, service_inventory: 1, services:[
    { server_id:7, plugin_id:'mail', id:'web', name:'Веб-почта', status:'degraded', updated_at:null, detail:'Требуется проверка' },
    { server_id:7, plugin_id:'mail', id:'main', name:'Служба почты', status:'running', updated_at:null },
  ]});
  const first = render(<OverviewView {...props} plugins={plugins} servers={servers} owner="inventory" />);
  expect((await screen.findByText(/Частичный сбой/)).closest('a')).toHaveAttribute('href','#/plugins/mail?server=7');
  first.unmount();
  render(<OverviewView {...props} plugins={plugins} servers={servers} servicesOnly owner="inventory" />);
  expect(await screen.findByText('Веб-почта')).toBeVisible();
  expect(screen.queryByText('Mail (старое имя)')).toBeNull();
  expect(screen.getByText('Служба почты')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:/Требуют внимания/}));
  expect(screen.queryByText('Служба почты')).toBeNull();
  expect(screen.getByText('Требуется проверка')).toBeVisible();
});
