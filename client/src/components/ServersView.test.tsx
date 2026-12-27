import { hostsApi } from '../api/hosts';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Bridge, Server, Subscriber } from '../types';
import { FeedbackProvider } from './ui/Feedback';
import { ServersView } from './ServersView';
import { AddServerModal } from './AddServerModal';
import { VlessParamsModal } from './VlessParamsModal';
import { api } from '../api';

vi.mock('../api', () => ({
  api: {
    createServer: vi.fn(),
    updateServer: vi.fn(),
    randomizeParams: vi.fn(),
    enableCdn: vi.fn(),
    disableCdn: vi.fn(),
    getNodeUpdates: vi.fn().mockResolvedValue({ settings: { auto_update: false, hour_utc: 3 }, running: false, active_server: null, nodes: [] }),
    getServerMetrics: vi.fn().mockResolvedValue({ range: '24h', latest: null, points: [] }),
    getServerPlugins: vi.fn().mockResolvedValue([]),
    getPluginWidgets: vi.fn().mockResolvedValue({ widgets: [] }),
    getProbes: vi.fn().mockResolvedValue({
      settings: { enabled: false, countries: [], interval_minutes: 30, show_in_name: false, show_in_description: false },
      status: { running: false, last_run: null, error: null, next_run: null },
      max_countries: 5, servers: [], results: [],
    }),
    getProbeCountries: vi.fn().mockResolvedValue([]),
  },
}));

const server = (id: number, patch: Partial<Server> = {}): Server =>
  ({
    id, name: `node-${id}`, host: `10.0.0.${id}`, ssh_port: 22, awg_port: 51820, subnet: '10.8.0.0/24', status: 'online', awg_version: 3,
    latest_awg_version: 3, remote_panel_id: null, remote_panel_name: null, needs_sync: false, needs_apply: false, last_error: null,
    client_count: 4, active_client_count: 2, probes: [], jc: 5, jmin: 50, jmax: 1000, s1: 1, s2: 2, s3: null, s4: null, h1: '1', h2: '2', h3: '3', h4: '4',
    header_protection_key: null, managed_by: 'demension', container_name: 'amnezia-awg', node_info_at: null, ...patch,
  }) as Server;

const bridge = { id: 1, name: 'bridge-ru', host: '1.2.3.4', country: 'ru', status: 'online', needs_apply: false, last_error: null, links: [{ server_id: 1, server_name: 'node-1', mode: 'auto', active: true, check_ok: true, listen_port: 30001, awg_port: 51820 }] } as unknown as Bridge;
const subscribers = [{ id: 1, name: 'Маша', country: 'ru', server_ids: [1], peer_count: 1, enabled: 1, suspended: false }] as unknown as Subscriber[];

function setup(
  servers = [server(1), server(2, { status: 'offline', last_error: 'timeout' })],
  selectedServerId: number | null = null,
  readOnly = false,
  operator = false,
  inventoryEnabled = false,
  owner?: string,
) {
  const onSelectServer = vi.fn();
  const view = (selected: number | null, rows: Server[]) => (
    <FeedbackProvider>
      <ServersView
        owner={owner}
        inventoryEnabled={inventoryEnabled}
        readOnly={readOnly}
        operator={operator}
        servers={rows}
        bridges={[bridge]}
        subscribers={subscribers}
        selectedServerId={selected}
        onSelectServer={onSelectServer}
        onServerDeleted={vi.fn()}
        onEditServer={vi.fn()}
        onServerChanged={vi.fn()}
        onOpenBridges={vi.fn()}
      />
    </FeedbackProvider>
  );
  const { rerender } = render(view(selectedServerId, servers));
  return { onSelectServer, update: (selected: number | null, rows = servers) => rerender(view(selected, rows)) };
}

const click = (el: Element) => {
  fireEvent.pointerDown(el, { pointerId: 1, clientX: 5, clientY: 5 });
  fireEvent.pointerUp(el, { pointerId: 1, clientX: 5, clientY: 5 });
};

describe('ServersView', () => {
  it.each([true, false])('прокручивает мобильную карточку к началу и возвращает список на место только при навигации (mobile=%s)', mobile => {
    localStorage.clear();
    const media = window.matchMedia;
    const match = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
      ...media(query), matches: mobile && query === '(max-width: 1023px)',
    }));
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    try {
      const { update } = setup();
      expect(scroll).not.toHaveBeenCalled();
      vi.stubGlobal('scrollY', 1240);
      fireEvent.click(within(screen.getByRole('list', { name: 'Список серверов' })).getByText('node-1'));
      // Короткая страница карточки может обрезать исходную позицию ещё до эффекта.
      vi.stubGlobal('scrollY', 116);
      update(1);
      if (mobile) expect(scroll).toHaveBeenLastCalledWith({ top: 0, behavior: 'instant' });
      vi.stubGlobal('scrollY', 204);
      update(1, [server(1, { name: 'updated' }), server(2)]);
      expect(scroll).toHaveBeenCalledTimes(mobile ? 1 : 0);
      fireEvent.click(screen.getByRole('tab', { name: /^node-2:/ }));
      update(2);
      if (mobile) expect(scroll).toHaveBeenLastCalledWith({ top: 0, behavior: 'instant' });
      fireEvent.click(screen.getByRole('tab', { name: 'Обзор' }));
      update(null);
      if (mobile) expect(scroll).toHaveBeenLastCalledWith({ top: 1240, behavior: 'instant' });
      update(null, [server(1), server(2)]);
      expect(scroll).toHaveBeenCalledTimes(mobile ? 3 : 0);
    } finally {
      scroll.mockRestore();
      match.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('по умолчанию открывает страницу «Обзор» с карточками серверов; клик по карточке открывает страницу сервера', () => {
    window.localStorage.clear();
    const { onSelectServer } = setup();
    const list = screen.getByRole('list', { name: 'Список серверов' });
    expect(within(list).getByText('node-1')).toBeInTheDocument();
    expect(within(list).getByText('node-2')).toBeInTheDocument();
    expect(within(list).getByText('timeout')).toBeInTheDocument();
    // Обновления AmneziaWG вынесены в собственное меню плагина AmneziaWG
    expect(screen.queryByLabelText('Обновления AmneziaWG')).toBeNull();

    fireEvent.click(within(list).getByText('node-2'));
    expect(onSelectServer).toHaveBeenCalledWith(2);
  });


  it('оператору скрыты bulk-операции и перезагрузка ОС, а открытие ноды остаётся доступным', () => {
    window.localStorage.clear();
    const { onSelectServer } = setup([server(1, { has_ssh_password: true })], null, false, true);
    const list = screen.getByRole('list', { name: 'Список серверов' });

    expect(screen.queryByRole('button', { name: 'Выбрать' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Перезагрузить сервер node-1' })).toBeNull();
    expect(screen.queryByText('Перевести на агент')).toBeNull();
    fireEvent.click(within(list).getByText('node-1'));
    expect(onSelectServer).toHaveBeenCalledWith(1);
  });

  it('администратору bulk-операции и перезагрузка ОС по-прежнему видны', () => {
    window.localStorage.clear();
    setup([server(1, { has_ssh_key: true })]);
    expect(screen.getByRole('button', { name: 'Выбрать' })).toBeInTheDocument();
    const actions = screen.getByText('Действия');
    expect(actions.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(actions);
    expect(screen.getByRole('button', { name: 'Перезагрузить сервер node-1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Перевести на агент' })).toBeEnabled();
  });

  it('без SSH-полей в ответе сервера не рисует артефакт «SSH :»', () => {
    window.localStorage.clear();
    setup([server(1, { ssh_port: undefined, ssh_user: undefined })]);
    expect(screen.queryByText(/^SSH :/)).toBeNull();
  });

  it('на странице ноды оператору не показываются админские SSH-действия', () => {
    window.localStorage.clear();
    setup([server(1)], 1, false, true);
    expect(screen.queryByRole('button', { name: 'Перезагрузить ОС' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Настройки сервера' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Тест SSH' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Удалить сервер из панели' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Синхронизировать' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Теги' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Изменить' })).toBeNull();
  });

  it('ищет серверы по имени, хосту и стране и фильтрует по статусу', () => {
    window.localStorage.clear();
    setup([
      server(1, { name: 'de-frankfurt', host: '198.51.100.10', country: 'de' }),
      server(2, { name: 'ru-moscow', host: '203.0.113.20', country: 'ru', status: 'offline' }),
    ]);
    const list = () => screen.getByRole('list', { name: 'Список серверов' });
    expect(within(list()).getByText('de-frankfurt')).toBeInTheDocument();
    expect(within(list()).getByText('ru-moscow')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Поиск серверов'), { target: { value: 'германия' } });
    expect(within(list()).getByText('de-frankfurt')).toBeInTheDocument();
    expect(within(list()).queryByText('ru-moscow')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Нет связи' }));
    expect(screen.getByText('Ничего не найдено')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтр' }));
    expect(within(list()).getByText('ru-moscow')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Нет связи' }));
    expect(within(list()).getByText('ru-moscow')).toBeInTheDocument();
    expect(within(list()).queryByText('de-frankfurt')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'В сети' }));
    expect(within(list()).getByText('de-frankfurt')).toBeInTheDocument();
    expect(within(list()).queryByText('ru-moscow')).toBeNull();
  });

  it('рисует зелёный без VPN, жёлтый при <10% свободного диска и красный при потере связи', () => {
    window.localStorage.clear();
    setup([
      server(1, { status: 'uninstalled', monitor_status: 'online' }),
      server(2, { status: 'uninstalled', monitor_status: 'online', metrics: { disk_total: 100, disk_free: 9, disk_percent: 91 } as any }),
      server(3, { status: 'offline', has_ssh_password: true, monitor_status: 'offline', monitor_error: 'timeout', metrics: { disk_total: 100, disk_free: 1, disk_percent: 99 } as any }),
    ]);
    const list = screen.getByRole('list', { name: 'Список серверов' });
    expect(within(list).getByTitle('В сети')).toHaveClass('bg-ok');
    expect(within(list).getByTitle('Мало места на диске')).toHaveClass('bg-warn');
    expect(within(list).getByTitle('Нет связи')).toHaveClass('bg-bad');
    expect(within(list).getByRole('listitem', { name: 'Сервер node-1: В сети' })).toBeInTheDocument();
    expect(within(list).getByText('timeout')).toBeInTheDocument();
  });

  it('страница выбранного сервера показывает только функционал ядра (SSH, настройки, ресурсы, расположение) без настроек плагинов', () => {
    window.localStorage.clear();
    const { onSelectServer } = setup([server(1), server(2, { status: 'offline', has_ssh_password: true, monitor_status: 'offline', monitor_error: 'timeout' })], 2);

    expect(screen.getByRole('heading', { name: 'node-2' })).toBeInTheDocument();
    expect(screen.getByText(/Ошибка связи: timeout/)).toBeInTheDocument();
    expect(screen.getByText('Расположение и сервисы')).toBeInTheDocument();
    // Списка клиентов/пользователей и настроек плагинов (AWG/VLESS/запасных портов) на странице сервера нет
    expect(screen.queryByPlaceholderText(/Поиск клиента/i)).toBeNull();
    expect(screen.queryByText('Параметры AmneziaWG')).toBeNull();
    expect(screen.queryByText('Запасные порты')).toBeNull();

    // Базовые действия ядра доступны прямо на странице сервера
    expect(screen.getByRole('button', { name: 'Настройки сервера' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Тест SSH' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Удалить сервер из панели' })).toBeInTheDocument();

    // Мобильные чипы подвкладок и кнопка возврата к обзору переключают сервер
    const tabs = screen.getByRole('tablist', { name: 'Переключение серверов' });
    expect(within(tabs).getByRole('tab', { name: 'node-2: Нет связи' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(within(tabs).getByRole('tab', { name: 'Обзор' }));
    expect(onSelectServer).toHaveBeenCalledWith(null);
  });

  it('переключатель «Карта» открывает карту сети и запоминает выбор; Esc возвращает сводку', () => {
    window.localStorage.clear();
    const { onSelectServer } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Карта' }));
    expect(window.localStorage.getItem('dementia.servers.view.v2')).toBe('map');
    expect(screen.getByLabelText(/^Карта сети/)).toBeInTheDocument();
    for (const name of [/Нода node-1/, /Нода node-2/, /Мост bridge-ru/, /Страна RU/]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.getByTestId('inspector')).toHaveTextContent('Состояние сети');

    click(screen.getByRole('button', { name: /Нода node-2/ }));
    const inspector = screen.getByTestId('inspector');
    expect(within(inspector).getByRole('heading', { name: 'node-2' })).toBeInTheDocument();
    fireEvent.click(within(inspector).getByRole('button', { name: /Открыть страницу сервера/ }));
    expect(onSelectServer).toHaveBeenCalledWith(2);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('inspector')).toHaveTextContent('Состояние сети');
  });

  it('мост, страна и клавиатура работают на карте', () => {
    window.localStorage.setItem('dementia.servers.view.v2', 'map');
    setup();
    click(screen.getByRole('button', { name: /Мост bridge-ru/ }));
    expect(within(screen.getByTestId('inspector')).getByRole('heading', { name: 'bridge-ru' })).toBeInTheDocument();
    expect(screen.getByTestId('inspector')).toHaveTextContent('выдаётся пользователям');
    click(screen.getByRole('button', { name: /Страна RU/ }));
    expect(screen.getByTestId('inspector')).toHaveTextContent('Маша');

    const node = screen.getByRole('button', { name: /Нода node-1/ });
    node.focus();
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(within(screen.getByTestId('inspector')).getByRole('heading', { name: 'node-1' })).toBeInTheDocument();
    window.localStorage.clear();
  });

  it('кнопка «Город» открывает 3D-город и запоминает выбор', async () => {
    window.localStorage.clear();
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Город' }));
    expect(await screen.findByRole('region', { name: 'Город сети' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Карта сети/)).toBeNull();
    expect(window.localStorage.getItem('dementia.servers.view.v2')).toBe('city');
    expect(screen.getByRole('button', { name: 'Город' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('сохранённый режим «Город» восстанавливается; выбор в городе открывает инспектор', async () => {
    window.localStorage.setItem('dementia.servers.view.v2', 'city');
    setup();
    const city = await screen.findByRole('region', { name: 'Город сети' });
    fireEvent.click(within(city).getByRole('button', { name: /node-2/ }));
    expect(within(screen.getByTestId('inspector')).getByRole('heading', { name: 'node-2' })).toBeInTheDocument();
    // Без WebGL город предлагает 2D-карту
    fireEvent.click(within(city).getByRole('button', { name: 'Открыть карту' }));
    expect(screen.getByLabelText(/^Карта сети/)).toBeInTheDocument();
    window.localStorage.clear();
  });

  it('выбранная в городе нода удалена — инспектор показывает сводку', async () => {
    window.localStorage.setItem('dementia.servers.view.v2', 'city');
    const props = {
      bridges: [bridge], subscribers, selectedServerId: null, onSelectServer: vi.fn(),
      onServerDeleted: vi.fn(), onEditServer: vi.fn(), onServerChanged: vi.fn(), onOpenBridges: vi.fn(),
    };
    const { rerender } = render(<FeedbackProvider><ServersView servers={[server(1), server(2)]} {...props} /></FeedbackProvider>);
    const city = await screen.findByRole('region', { name: 'Город сети' });
    fireEvent.click(within(city).getByRole('button', { name: /node-2/ }));
    expect(within(screen.getByTestId('inspector')).getByRole('heading', { name: 'node-2' })).toBeInTheDocument();
    rerender(<FeedbackProvider><ServersView servers={[server(1)]} {...props} /></FeedbackProvider>);
    expect(screen.getByTestId('inspector')).toHaveTextContent('Состояние сети');
    window.localStorage.clear();
  });

  it('слои «мосты» и «страны» скрывают соответствующие узлы на карте', () => {
    window.localStorage.setItem('dementia.servers.view.v2', 'map');
    setup();
    fireEvent.click(screen.getByLabelText('мосты'));
    expect(screen.queryByRole('button', { name: /Мост bridge-ru/ })).toBeNull();
    fireEvent.click(screen.getByLabelText('страны'));
    expect(screen.queryByRole('button', { name: /Страна RU/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Нода node-1/ })).toBeInTheDocument();
    window.localStorage.clear();
  });

  it('сортирует серверы по имени, состоянию, ЦП и диску и запоминает выбор', () => {
    window.localStorage.clear();
    setup([
      server(1, {
        name: 'z-bad', status: 'offline', monitor_status: 'offline',
        metrics: { cpu_percent: null, disk_percent: 90 } as any,
      }),
      server(2, {
        name: 'a-ok', monitor_status: 'online',
        metrics: { cpu_percent: 40, disk_percent: 40 } as any,
      }),
      server(3, {
        name: 'm-warn', monitor_status: 'online',
        metrics: { cpu_percent: 80, disk_total: 100, disk_free: 5, disk_percent: null } as any,
      }),
    ]);
    const cardNames = () =>
      within(screen.getByRole('list', { name: 'Список серверов' }))
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('aria-label')?.match(/Сервер (.+?):/)?.[1]);

    expect(cardNames()).toEqual(['a-ok', 'm-warn', 'z-bad']);

    const sort = screen.getByLabelText('Сортировка серверов');
    fireEvent.change(sort, { target: { value: 'status' } });
    expect(cardNames()).toEqual(['z-bad', 'm-warn', 'a-ok']);
    expect(window.localStorage.getItem('dementia.servers.sort.v1')).toBe('status');

    fireEvent.change(sort, { target: { value: 'cpu' } });
    expect(cardNames()).toEqual(['m-warn', 'a-ok', 'z-bad']);

    fireEvent.change(sort, { target: { value: 'disk' } });
    expect(cardNames()).toEqual(['z-bad', 'a-ok', 'm-warn']);
    window.localStorage.removeItem('dementia.servers.sort.v1');
  });

  it('сохраняет избранное, тег и сортировку для владельца, исключая текст поиска', () => {
    localStorage.clear();
    setup([server(1, { tags: ['Дом'] }), server(2)], null, false, false, false, 'user1');
    fireEvent.click(screen.getByLabelText('Избранное: node-1'));
    fireEvent.click(screen.getByText('Избранное и фильтры'));
    fireEvent.click(screen.getByText('Избранное: 1'));
    fireEvent.click(within(screen.getByRole('group', { name: 'Фильтр серверов по тегам' })).getByText('Дом'));
    const search = screen.getByLabelText('Поиск серверов');
    const sort = screen.getByLabelText('Сортировка серверов');
    fireEvent.change(search, { target: { value: '10.0.0.1' } });
    fireEvent.change(sort, { target: { value: 'disk' } });
    fireEvent.click(screen.getByText('Сохранить фильтры и сортировку'));
    expect(localStorage.getItem('dementia.favorites.user1')).toBe('[1]');
    expect(JSON.parse(localStorage.getItem('dementia.filters.user1')!)).toEqual([
      { status: 'all', tag: 'Дом', sort: 'disk', favorites: true },
    ]);
    fireEvent.change(sort, { target: { value: 'cpu' } });
    fireEvent.change(search, { target: { value: 'нет такого сервера' } });
    fireEvent.click(screen.getByText('Сбросить фильтр'));
    const list = () => within(screen.getByRole('list', { name: 'Список серверов' }));
    expect(list().getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByText('Избранное, Дом, Все, диск'));
    expect(sort).toHaveValue('disk');
    expect(search).toHaveValue('');
    expect(list().getAllByRole('listitem')).toHaveLength(1);
    expect(list().getByText('node-1')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Удалить фильтр 1'));
    expect(localStorage.getItem('dementia.filters.user1')).toBe('[]');
  });

  it('показывает администратору компактные виджеты плагинов и обновляет их вручную', async () => {
    window.localStorage.clear();
    vi.mocked(api.getPluginWidgets).mockClear().mockResolvedValue({
      widgets: [{
        plugin_id: 'sirena',
        id: 'sirena-open-incidents',
        title: 'Сирена: открытые инциденты',
        value: '3',
        detail: 'Критичных: 1, высоких: 2, средних: 0',
        tone: 'bad',
      }],
    });
    setup();

    const section = await screen.findByLabelText('Сводки плагинов');
    expect(within(section).getByText('Сирена: открытые инциденты')).toBeInTheDocument();
    expect(within(section).getByText('3')).toBeInTheDocument();
    expect(within(section).getByText('Критичных: 1, высоких: 2, средних: 0')).toBeInTheDocument();
    expect(api.getPluginWidgets).toHaveBeenCalledTimes(1);

    vi.mocked(api.getPluginWidgets).mockRejectedValueOnce(new Error('Сводки временно недоступны'));
    fireEvent.click(within(section).getByRole('button', { name: 'Обновить сводки плагинов' }));
    expect(await within(section).findByRole('alert')).toHaveTextContent('Сводки временно недоступны');
    expect(within(section).getByText('3')).toBeVisible();
    expect(api.getPluginWidgets).toHaveBeenCalledTimes(2);
  });

  it('показывает ошибку загрузки виджетов и повторяет запрос', async () => {
    window.localStorage.clear();
    vi.mocked(api.getPluginWidgets)
      .mockClear()
      .mockRejectedValueOnce(new Error('widget backend unavailable'))
      .mockResolvedValueOnce({
        widgets: [{
          plugin_id: 'sirena',
          id: 'sirena-open-incidents',
          title: 'Сирена: открытые инциденты',
          value: '0',
          detail: 'Открытых инцидентов нет',
          tone: 'ok',
        }],
      });
    setup();

    expect(await screen.findByText('widget backend unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Сирена: открытые инциденты')).toBeInTheDocument();
    expect(api.getPluginWidgets).toHaveBeenCalledTimes(2);
  });

  it('не запрашивает и не показывает виджеты плагинов гостю', () => {
    window.localStorage.clear();
    vi.mocked(api.getPluginWidgets).mockClear();
    setup([server(1)], null, true);
    expect(api.getPluginWidgets).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Сводки плагинов')).toBeNull();
  });
});

describe('VLESS Reality', () => {
  const node = server(1, {
    protocol: 'vless', awg_port: 443, status: 'uninstalled', awg_version: 1, latest_awg_version: 3,
    reality_sni: 'www.microsoft.com', reality_dest: 'www.microsoft.com:443', reality_short_ids: ['abcd'],
    xray_flow: 'xtls-rprx-vision', xray_fingerprint: 'chrome',
  });

  it('добавляет чистый SSH-сервер без выбора протокола и параметров AmneziaWG/VLESS', async () => {
    vi.mocked(api.createServer).mockClear().mockResolvedValueOnce(node);
    const onServerAdded = vi.fn();
    render(
      <FeedbackProvider>
        <AddServerModal isOpen onClose={vi.fn()} onServerAdded={onServerAdded} />
      </FeedbackProvider>,
    );
    expect(screen.queryByLabelText('Протокол')).not.toBeInTheDocument();
    expect(screen.queryByText('Подсеть клиентов')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Из AmneziaVPN/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('например: Frankfurt-01'), { target: { value: 'node' } });
    fireEvent.change(screen.getByPlaceholderText('194.87.12.34'), { target: { value: '203.0.113.10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить сервер' }));
    expect(api.createServer).toHaveBeenCalledWith(expect.objectContaining({
      name: 'node',
      host: '203.0.113.10',
      ssh_port: 22,
      ssh_user: 'root',
    }));
    expect(vi.mocked(api.createServer).mock.lastCall?.[0]).not.toHaveProperty('protocol');
    await waitFor(() => expect(onServerAdded).toHaveBeenCalledWith(node));
  });

  it('в режиме редактирования не показывает и не отправляет VPN-порт/подсеть', async () => {
    vi.mocked(api.updateServer).mockClear().mockResolvedValueOnce(node);
    render(
      <FeedbackProvider>
        <AddServerModal isOpen onClose={vi.fn()} onServerAdded={vi.fn()} editingServer={node} onServerUpdated={vi.fn()} />
      </FeedbackProvider>,
    );
    expect(screen.queryByLabelText('Порт протокола (UDP)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Порт (TCP)')).not.toBeInTheDocument();
    expect(screen.queryByText('Подсеть клиентов')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Сохранить сервер' }));
    await waitFor(() => expect(api.updateServer).toHaveBeenCalled());
    const update = vi.mocked(api.updateServer).mock.lastCall?.[1] as Record<string, unknown>;
    expect(update).toMatchObject({ name: node.name, host: node.host, ssh_port: 22, ssh_user: 'root' });
    expect(update).not.toHaveProperty('awg_port');
    expect(update).not.toHaveProperty('subnet');
  });

  it('не показывает настройки VLESS Reality и AmneziaWG на странице сервера (они в меню плагинов)', () => {
    window.localStorage.clear();
    setup([node], node.id);
    expect(screen.getByRole('heading', { name: 'node-1' })).toBeInTheDocument();
    expect(screen.queryByText('VLESS', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('www.microsoft.com')).not.toBeInTheDocument();
    for (const name of [/Установить VLESS/, /Установить AmneziaWG/, /Параметры Reality/, /Параметры AWG/, /Синхронизация/, /Сканировать/]) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('подставляет сгенерированные параметры и сохраняет shortId массивом', async () => {
    vi.mocked(api.randomizeParams).mockResolvedValueOnce({ ...node, reality_short_ids: ['1234'] });
    vi.mocked(api.updateServer).mockResolvedValueOnce(node);
    const onClose = vi.fn();
    render(
      <FeedbackProvider>
        <VlessParamsModal server={node} onClose={onClose} onUpdated={vi.fn()} />
      </FeedbackProvider>,
    );
    const shortIds = screen.getByLabelText(/shortId/);
    expect(shortIds).toHaveValue('abcd');
    fireEvent.click(screen.getByRole('button', { name: 'Сгенерировать новые' }));
    expect(api.randomizeParams).toHaveBeenCalledWith(node.id);
    await waitFor(() => expect(shortIds).toHaveValue('1234'));
    fireEvent.change(shortIds, { target: { value: ' 1234, ABCD ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(api.updateServer).toHaveBeenCalledWith(node.id, {
      reality_sni: 'www.microsoft.com',
      reality_dest: 'www.microsoft.com:443',
      reality_short_ids: ['1234', 'abcd'],
      xray_flow: 'xtls-rprx-vision',
      xray_fingerprint: 'chrome',
      xray_transport: 'tcp',
      xhttp_path: '/',
      xhttp_mode: 'auto',
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('сохраняет транспорт XHTTP и включает вход через CDN после подтверждения', async () => {
    vi.mocked(api.updateServer).mockResolvedValueOnce(node);
    vi.mocked(api.enableCdn).mockResolvedValueOnce({ ...node, cdn_enabled: true, cdn_domain: 'vpn.example.com', cdn_port: 8443 });
    const onUpdated = vi.fn();
    render(
      <FeedbackProvider>
        <VlessParamsModal server={{ ...node, xhttp_path: '/abc' }} onClose={vi.fn()} onUpdated={onUpdated} />
      </FeedbackProvider>,
    );
    // Порт VLESS ноды (443) не предлагается для входа через CDN
    const port = screen.getByLabelText('Порт');
    expect(within(port).queryByRole('option', { name: '443' })).not.toBeInTheDocument();
    expect(port).toHaveValue('8443');

    const enable = screen.getByRole('button', { name: 'Включить вход через CDN' });
    expect(enable).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Домен/), { target: { value: ' vpn.example.com ' } });
    fireEvent.change(screen.getByLabelText(/Адрес для подключения/), { target: { value: '104.16.1.1' } });
    fireEvent.click(enable);
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(api.enableCdn).toHaveBeenCalledWith(node.id, { domain: 'vpn.example.com', port: 8443, address: '104.16.1.1' }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ cdn_enabled: true })));
    expect(await screen.findByText('включён')).toBeInTheDocument();
  });
});

it('ведёт к единственному недоступному серверу до списка', () => {
  localStorage.clear();
  const { onSelectServer } = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Нет связи: node-2' }));
  expect(onSelectServer).toHaveBeenCalledWith(2);
});

it('считает статусы после тега и открывает все сбои независимо от фильтров', () => {
  localStorage.clear();
  setup([server(1, { tags: ['Дом'] }), server(2, { tags: ['Дом'], indicator: 'bad' }), server(3, { indicator: 'bad' })]);
  fireEvent.click(screen.getByText('Теги'));
  fireEvent.click(within(screen.getByRole('group', { name: 'Фильтр серверов по тегам' })).getByText('Дом'));
  expect(screen.getByRole('button', { name: 'Все' })).toHaveTextContent('2');
  expect(screen.getByRole('button', { name: 'Нет связи' })).toHaveTextContent('1');
  fireEvent.click(screen.getByRole('button', { name: 'Нет связи: 2' }));
  const rows = within(screen.getByRole('list', { name: 'Список серверов' }));
  expect(rows.getAllByRole('listitem')).toHaveLength(2);
  expect(rows.queryByText('node-1')).toBeNull();
  expect(rows.getByText('node-3')).toBeVisible();
});

it('включает агент без SSH в общий список и встраивает привязанный агент в карточку', async () => {
  window.localStorage.clear();
  const agent = { kind: 'agent' as const, id: 8, name: 'laptop', hostname: 'pc', lastSeen: new Date().toISOString(),
    metrics: null, online: true, serverIds: [] as number[], intervalSeconds: 20, desiredRevision: 1, appliedRevision: 1 };
  const list = vi.spyOn(hostsApi, 'list').mockResolvedValue([agent, { ...agent, id: 9, name: 'machine', serverIds: [1] }]);
  try {
    setup([server(1, { agent_managed: true }), server(2, { has_ssh_password: true })], null, false, false, true);
    const cards = within(screen.getByRole('list', { name: 'Список серверов' }));
    expect(await cards.findByText('laptop')).toBeVisible();
    expect(cards.getAllByRole('listitem')).toHaveLength(3);
    const linked = within(cards.getByRole('listitem', {name: /node-1/}));
    expect(linked.getByText('Агент')).toBeVisible();
    expect(linked.queryByText('Отозвать доступ')).toBeNull();
    fireEvent.click(linked.getByText('Управление агентом'));
    expect(linked.getByText('Отозвать доступ')).toBeVisible();
    expect(cards.getByText('Перевести на агент')).toBeVisible();
    expect(cards.getByText('SSH')).toBeVisible();
    expect(screen.queryByText('Мониторинг серверов')).toBeNull();
  } finally { list.mockRestore(); }
});

it('показывает машины без VPN и SSH, даже когда список нод пуст', async () => {
  window.localStorage.clear();
  const list = vi.spyOn(hostsApi, 'list').mockResolvedValue([{ kind: 'local', id: 0, name: 'Сервер панели', hostname: 'panel',
    lastSeen: new Date().toISOString(), metrics: null, online: true }]);
  try {
    setup([], null, false, false, true);
    expect(await screen.findByText('Сервер панели')).toBeVisible();
    expect(screen.getByText('1/1')).toBeVisible();
  } finally { list.mockRestore(); }
});

it('на странице сервера и в списке не дублирует метрики агента и установленные сервисы', async () => {
  window.localStorage.clear();
  const metrics = {
    platform: 'linux' as const,
    arch: 'amd64',
    version: '1.6.0',
    load1: 2.01,
    memoryTotalBytes: 961.5 * 1024 * 1024,
    memoryAvailableBytes: 480.3 * 1024 * 1024,
    diskTotalBytes: 9.7 * 1024 * 1024 * 1024,
    diskFreeBytes: 4.1 * 1024 * 1024 * 1024,
    uptimeSeconds: 754560,
  };
  const linkedAgent = {
    kind: 'agent' as const,
    id: 10,
    name: 'ru-tgc',
    hostname: 'host-ru',
    lastSeen: new Date().toISOString(),
    metrics,
    online: true,
    serverIds: [1],
    intervalSeconds: 20,
    desiredRevision: 1,
    appliedRevision: 1,
  };
  const standaloneAgent = { ...linkedAgent, id: 11, name: 'standalone-box', hostname: 'host-solo', serverIds: [] as number[] };
  const list = vi.spyOn(hostsApi, 'list').mockResolvedValue([linkedAgent, standaloneAgent]);
  try {
    const view = render(
      <FeedbackProvider>
        <ServersView
          inventoryEnabled
          servers={[server(1, { name: 'ru-tgc', agent_managed: true, plugin_badges: ['Caddy', 'Сирена SIEM'] })]}
          bridges={[]}
          subscribers={[]}
          selectedServerId={1}
          onSelectServer={vi.fn()}
          onServerDeleted={vi.fn()}
          onEditServer={vi.fn()}
          onServerChanged={vi.fn()}
          onOpenBridges={vi.fn()}
        />
      </FeedbackProvider>,
    );
    expect(await screen.findByText('Агент · На связи')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Ресурсы сервера' })).toBeVisible();
    expect(screen.getAllByText('Установленные сервисы')).toHaveLength(1);
    for (const label of ['Нагрузка за 1 мин', 'Доступно ОЗУ', 'Свободно на диске', 'Время работы']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    view.unmount();

    setup([server(1, { name: 'ru-tgc', agent_managed: true, plugin_badges: ['Caddy'] })], null, false, false, true);
    const cards = within(screen.getByRole('list', { name: 'Список серверов' }));
    const linkedCard = within(await cards.findByRole('listitem', { name: /ru-tgc/ }));
    expect(linkedCard.getByText('Агент · На связи')).toBeVisible();
    for (const label of ['Нагрузка за 1 мин', 'Доступно ОЗУ', 'Свободно на диске', 'Время работы']) {
      expect(linkedCard.queryByText(label)).toBeNull();
    }
    expect(linkedCard.queryByText('host-ru')).toBeNull();
    expect(linkedCard.getByText('host-ru · amd64 · 1.6.0')).toBeVisible();

    const soloCard = within(await cards.findByRole('listitem', { name: /standalone-box/ }));
    expect(soloCard.getByText('Нагрузка за 1 мин')).toBeVisible();
    expect(soloCard.getByText('Доступно ОЗУ')).toBeVisible();
  } finally { list.mockRestore(); }
});
