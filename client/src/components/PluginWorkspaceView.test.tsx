import { useState } from 'react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { CatalogPluginItem, Server, ServerPluginInstanceInfo } from '../types';
import { FeedbackProvider } from './ui/Feedback';
import { PluginWorkspaceView } from './PluginWorkspaceView';
import { api } from '../api';

vi.mock('/plugin-assets/sirena/client.mjs?v=2.2.0', () => ({
  mount: (el: HTMLElement, ctx: { section: string; sectionParent: string }) => {
    el.textContent = [ctx.section, ctx.sectionParent].join('/');
  },
}));

interface RuntimeContext {
  focusServerId?: number;
  onMonitorSite?: (serverId: number, domain: string, port?: number) => void;
  servers: Server[];
  getServers(): Server[];
  onOpenServer(id: number): void;
  onInstallServer(server: Server): void;
  onEditParams(server: Server): void;
  onNavigateSection(section: string): void;
  onChanged(): void;
}

const runtime = vi.hoisted(() => ({
  mount: vi.fn<(element: HTMLElement, context: RuntimeContext) => () => void>(),
  unmount: vi.fn(),
}));
vi.mock('/plugin-assets/demo-runtime/client.mjs?v=1.0.0', () => ({ mount: runtime.mount }));
vi.mock('/plugin-assets/demo-runtime/client.mjs?v=1.1.0', () => ({
  mount: (el: HTMLElement, ctx: { version: string }) => {
    el.textContent = 'Установлена версия ' + ctx.version;
  },
}));

vi.mock('../api', () => ({
  api: {
    getNodeUpdates: vi.fn().mockResolvedValue({
      settings: { auto_update: false, hour_utc: 3 },
      running: false,
      active_server: null,
      nodes: [],
    }),
    getServerPlugins: vi.fn().mockResolvedValue([]),
    installServerPlugin: vi.fn(),
    checkServerPlugin: vi.fn(),
    updateServerPlugin: vi.fn(),
    removeServerPlugin: vi.fn(),
    getSubscriptionSettings: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({public_url:'',client_dns:'1.1.1.1',client_mtu:1280}),
    updateSubscriptionSettings: vi.fn(),
    refreshDirectCountries: vi.fn(),
    updateServer: vi.fn(),
    scanServer: vi.fn(),
  },
}));

const awgPlugin: CatalogPluginItem = {
  id: 'amneziawg',
  name: 'AmneziaWG',
  short_description: 'VPN-ноды AmneziaWG 1.x / 3.x, подписки, мосты и импорт.',
  description: 'Полное описание',
  author: 'Dementia Team',
  category: 'vpn',
  version: '1.0.0',
  kind: 'builtin',
  changelog: [],
  repo_id: 'official',
  repo_name: 'Официальный каталог Dementia',
  repo_builtin: true,
  installed: true,
  enabled: true,
  installed_version: '1.0.0',
  update_available: false,
};

const subscriptionSettingsPayload: Awaited<ReturnType<typeof api.getSubscriptionSettings>> = {
  settings: {
    title: '{user}',
    description: '',
    update_interval: 12,
    announce: '',
    announce_url: '',
    support_url: '',
    support_email: '',
    web_page_url: '',
    sort_order: '' as const,
    hide_url: false,
    clash_auto: true,
  },
  servers: [],
  direct: {
    enabled: false,
    awg: false,
    countries: [],
    domains: [],
    cidrs: [],
    countries_status: [],
  },
};

function workspaceProps(overrides: Partial<React.ComponentProps<typeof PluginWorkspaceView>> = {}) {
  return {
    plugin: awgPlugin, activeSection: 'updates', servers: [], bridges: [], subscribers: [],
    publicUrl: null, subscriptionBase: null,
    onSelectSection: vi.fn(), onOpenCatalog: vi.fn(), onOpenServer: vi.fn(),
    onSubscriptionUrlChange: vi.fn(), onChanged: vi.fn(), onAddSubscriber: vi.fn(),
    onEditSubscriber: vi.fn(), onShowSubscription: vi.fn(), onSubscriberUpdated: vi.fn(),
    onSubscriberDeleted: vi.fn(), ...overrides,
  };
}

function renderWorkspace(overrides: Partial<React.ComponentProps<typeof PluginWorkspaceView>> = {}) {
  const props = workspaceProps(overrides);
  render(<FeedbackProvider><PluginWorkspaceView {...props} /></FeedbackProvider>);
  return props;
}

describe('PluginWorkspaceView', () => {
  it('показывает собственное меню плагина AmneziaWG и рендерит «Обновления AmneziaWG» внутри него', async () => {
    const { onSelectSection, onOpenCatalog } = renderWorkspace({ activeSection: 'updates' });

    const menu = screen.getByRole('navigation', { name: 'Меню плагина AmneziaWG' });
    expect(within(menu).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Ноды AmneziaWG',
      'Пользователи и подписки',
      'Оформление подписки',
      'Мосты',
      'Партнёры',
      'Обновления образов',
    ]);

    expect(await screen.findByLabelText('Обновления AmneziaWG')).toBeInTheDocument();

    fireEvent.click(within(menu).getByRole('button', { name: 'Мосты' }));
    expect(onSelectSection).toHaveBeenCalledWith('bridges');

    fireEvent.click(screen.getByRole('button', { name: 'О плагине' }));
    expect(onOpenCatalog).toHaveBeenCalled();
  });

  it('скрывает административные пункты меню плагина в гостевом режиме', () => {
    renderWorkspace({ activeSection: 'subscribers', readOnly: true });
    const menu = screen.getByRole('navigation', { name: 'Меню плагина AmneziaWG' });
    expect(within(menu).queryByRole('button', { name: 'Оформление подписки' })).toBeNull();
    expect(within(menu).queryByRole('button', { name: 'Обновления образов' })).toBeNull();
    expect(within(menu).getByRole('button', { name: 'Мосты' })).toBeInTheDocument();
  });

  it('сохраняет черновик оформления подписки при переходе в другой раздел плагина и обратно', async () => {
    vi.mocked(api.getSubscriptionSettings).mockReset().mockResolvedValue(subscriptionSettingsPayload);
    const props = workspaceProps();
    const Harness = () => {
      const [section, setSection] = useState('updates');
      return <PluginWorkspaceView {...props} activeSection={section} onSelectSection={setSection} />;
    };
    render(
      <FeedbackProvider>
        <Harness />
      </FeedbackProvider>,
    );

    expect(await screen.findByLabelText('Обновления AmneziaWG')).toBeInTheDocument();
    expect(api.getSubscriptionSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Оформление подписки' }));
    const titleInput = await screen.findByPlaceholderText('{user}');
    const dns = await screen.findByLabelText('DNS для клиентов');
    fireEvent.change(dns, {target:{value:'9.9.9.9'}});
    fireEvent.change(titleInput, { target: { value: 'Черновик {user}' } });
    expect(titleInput).toHaveValue('Черновик {user}');

    fireEvent.click(screen.getByRole('button', { name: 'Пользователи и подписки' }));
    expect(await screen.findByText('Нет созданных пользователей')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Оформление подписки' }));
    expect(await screen.findByPlaceholderText('{user}')).toHaveValue('Черновик {user}');
    expect(api.getSubscriptionSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('DNS для клиентов')).toHaveValue('9.9.9.9');
  });
});

describe('раздел нод AmneziaWG (внешний клиентский бандл)', () => {
  it('показывает подсказку, если клиентский модуль плагина не загружен', async () => {
    renderWorkspace({
      activeSection: 'nodes',
      servers: [],
    });

    expect(await screen.findByText(/Клиентский модуль плагина не загружен/)).toBeInTheDocument();
  });
});

describe('ExternalPluginMount', () => {
  const plugin: CatalogPluginItem = {
    ...awgPlugin, id: 'demo-runtime', kind: 'runtime', has_client_bundle: true,
    menu: [{ id: 'main', label: 'Обзор' }, { id: 'logs', label: 'Журнал' }],
  };
  beforeEach(() => {
    runtime.mount.mockReset();
    runtime.unmount.mockClear();
  });

  it.each([
    ['admin', 'fail2ban', 'manage', 'fail2ban'],
    ['operator', 'entities', 'events', 'entities'],
    ['operator', 'security', 'overview', 'overview'],
    ['operator', 'manage', 'overview', 'overview'],
    ['admin', 'unknown', 'overview', 'overview'],
  ] as const)('отражает родителя в меню и передаёт бандлу разрешённый маршрут (%s, %s)', async (role, requested, parent, section) => {
    const plugin: CatalogPluginItem = {
      ...awgPlugin, id: 'sirena', name: 'Сирена', kind: 'runtime', has_client_bundle: true, installed_version: '2.2.0',
      menu: [
        { id: 'overview', label: 'Сводка' },
        { id: 'security', label: 'Отчёты', parent: 'overview' },
        { id: 'events', label: 'Поиск' },
        { id: 'entities', label: 'Объекты', parent: 'events' },
        { id: 'manage', label: 'Управление' },
        { id: 'fail2ban', label: 'Fail2ban', parent: 'manage' },
      ],
    };
    renderWorkspace({ plugin, activeSection: requested, role });
    const select = screen.getByRole('combobox', { name: 'Раздел плагина' });
    expect(select).toHaveValue(parent);
    expect(within(select).getAllByRole('option')).toHaveLength(role === 'admin' ? 3 : 2);
    const label = plugin.menu!.find(m => m.id === parent)!.label;
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText(section + '/' + parent)).toBeVisible();
  });

  it('передаёт фокус и открывает только черновик проверки для существующего сервера', async () => {
    runtime.mount.mockImplementation(() => runtime.unmount);
    const server = {id: 18, name: 'Riga', remote_panel_id: null} as Server;
    const props = workspaceProps({ plugin, activeSection: 'main', servers: [server], role: 'admin', focusServerId: 18 });
    const {rerender} = render(<FeedbackProvider><PluginWorkspaceView {...props} /></FeedbackProvider>);
    await waitFor(() => expect(runtime.mount).toHaveBeenCalledOnce());
    const ctx = runtime.mount.mock.calls[0][1];
    expect(ctx.focusServerId).toBe(18);
    act(() => ctx.onMonitorSite?.(20,'example.org'));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => ctx.onMonitorSite?.(18,'example.org',8443));
    expect(screen.getByDisplayValue('https://example.org:8443/')).toBeVisible();
    expect(screen.getByLabelText('Название')).toHaveValue('example.org');
    rerender(<FeedbackProvider><PluginWorkspaceView {...props} servers={[]} /></FeedbackProvider>);
    expect(await screen.findByText(/Сервер №18 недоступен/)).toBeVisible();
    expect(runtime.unmount).toHaveBeenCalledOnce();
  });

  it('сохраняет черновик при обновлении каталога и заменяет модуль после установки новой версии', async () => {
    runtime.mount.mockImplementation((element) => {
      const input = document.createElement('input');
      input.setAttribute('aria-label', 'Черновик');
      element.append(input);
      return runtime.unmount;
    });
    const props = workspaceProps({ activeSection: 'main' });
    const view = (item: CatalogPluginItem) => (
      <FeedbackProvider><PluginWorkspaceView {...props} plugin={item} /></FeedbackProvider>
    );
    const { rerender } = render(view(plugin));
    const draft = await screen.findByLabelText('Черновик');
    fireEvent.change(draft, { target: { value: 'Сохранить позже' } });

    const available = { ...plugin, version: '1.1.0', update_available: true };
    rerender(view(available));
    expect(runtime.unmount).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Черновик')).toHaveValue('Сохранить позже');

    rerender(view({ ...available, installed_version: '1.1.0', update_available: false }));
    expect(await screen.findByText('Установлена версия 1.1.0')).toBeVisible();
    expect(runtime.unmount).toHaveBeenCalledOnce();
    expect(draft).not.toBeInTheDocument();
  });

  it('обновляет доступ к данным и действиям без перемонтирования, освобождает модуль при смене раздела и выходе', async () => {
    runtime.mount.mockImplementation((element) => {
      element.textContent = 'Плагин работает';
      return runtime.unmount;
    });
    const server = { id: 1, name: 'n1' } as Server;
    const first = workspaceProps({ plugin, activeSection: 'main', servers: [server] });
    const next = workspaceProps({ plugin, activeSection: 'main', servers: [server, { ...server, id: 2 }],
      onEditParams: vi.fn(), onInstallServer: vi.fn() });
    const { rerender, unmount } = render(<FeedbackProvider><PluginWorkspaceView {...first} /></FeedbackProvider>);
    expect(await screen.findByText('Плагин работает')).toBeVisible();
    const ctx = runtime.mount.mock.calls[0][1];
    expect(ctx).toMatchObject({ pluginId: 'demo-runtime', apiBase: '/api/p/demo-runtime', version: '1.0.0' });
    rerender(<FeedbackProvider><PluginWorkspaceView {...next} /></FeedbackProvider>);
    expect(runtime.mount).toHaveBeenCalledTimes(1);
    expect(runtime.unmount).not.toHaveBeenCalled();
    expect(ctx.servers).toBe(first.servers);
    expect(ctx.getServers()).toBe(next.servers);
    ctx.onOpenServer(2);
    ctx.onEditParams(server);
    ctx.onInstallServer(server);
    ctx.onNavigateSection('logs');
    ctx.onChanged();
    expect(first.onOpenServer).not.toHaveBeenCalled();
    expect(first.onChanged).not.toHaveBeenCalled();
    expect(next.onOpenServer).toHaveBeenCalledWith(2);
    expect(next.onEditParams).toHaveBeenCalledWith(server);
    expect(next.onInstallServer).toHaveBeenCalledWith(server);
    expect(next.onSelectSection).toHaveBeenCalledWith('logs');
    expect(next.onChanged).toHaveBeenCalledOnce();
    rerender(<FeedbackProvider><PluginWorkspaceView {...next} activeSection="logs" /></FeedbackProvider>);
    await waitFor(() => expect(runtime.mount).toHaveBeenCalledTimes(2));
    expect(runtime.mount.mock.calls[1][1]).toMatchObject({ section: 'logs', sectionParent: 'logs' });
    expect(runtime.unmount).toHaveBeenCalledOnce();
    unmount();
    expect(runtime.unmount).toHaveBeenCalledTimes(2);
  });
});

const dockerPlugin: CatalogPluginItem = {
  ...awgPlugin, id: 'privatebin', name: 'PrivateBin', kind: 'docker-service', docker: { image: 'privatebin:1' },
};
const dockerInstance: ServerPluginInstanceInfo = {
  plugin_id: 'privatebin', name: 'PrivateBin', version: '1.0.5', short_description: '', container_name: 'docker',
  published_port: 18010, status: 'running', last_error: null, outputs: [],
};
const localServer = { id: 7, name: 'edge', remote_panel_id: null, host: 'edge.example' } as Server;

it('отличает ошибку чтения Docker от отсутствия установки и повторно читает только недоступную ноду', async () => {
  const getInstances = vi.mocked(api.getServerPlugins).mockClear();
  let finish!: (items: ServerPluginInstanceInfo[]) => void;
  getInstances.mockRejectedValueOnce(new Error('Нет связи с edge'))
    .mockResolvedValueOnce([dockerInstance])
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.mocked(api.checkServerPlugin).mockResolvedValueOnce({ ...dockerInstance, status: 'stopped' });
  vi.mocked(api.installServerPlugin).mockClear();
  renderWorkspace({ plugin: dockerPlugin, servers: [
    localServer, { ...localServer, id: 8, name: 'edge-2' }, { ...localServer, id: 9, remote_panel_id: 2 },
  ] });

  expect(await screen.findByText('Работает')).toBeVisible();
  expect(screen.queryByText('Не установлен')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Установить' })).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('Нет связи с edge');
  expect(screen.getAllByTitle('Проверить статус')).toHaveLength(1);
  fireEvent.click(screen.getByTitle('Проверить статус'));
  expect(await screen.findByText('Остановлен')).toBeVisible();
  expect(api.checkServerPlugin).toHaveBeenCalledWith(8, 'privatebin');

  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(screen.getByRole('status')).toHaveTextContent('Загрузка состояния');
  expect(screen.queryByText('Не установлен')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Установить' })).toBeNull();
  expect(screen.getAllByTitle('Удалить с сервера')).toHaveLength(1);
  expect(getInstances.mock.calls).toEqual([[7], [8], [7]]);
  await act(async () => { finish([dockerInstance]); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('Работает')).toBeVisible();
  expect(screen.getByText('Остановлен')).toBeVisible();
  expect(api.installServerPlugin).not.toHaveBeenCalled();
});

it('оставляет соседнюю ноду доступной при ожидании и отбрасывает поздний отказ прежней карточки Docker', async () => {
  let fail!: (reason: Error) => void;
  const getInstances = vi.mocked(api.getServerPlugins).mockClear()
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce([dockerInstance])
    .mockResolvedValueOnce([{ ...dockerInstance, status: 'stopped' }]);
  const neighbor = { ...localServer, id: 8, name: 'edge-2' };
  const props = workspaceProps({ plugin: dockerPlugin });
  const view = (servers: Server[]) => <FeedbackProvider>
    <PluginWorkspaceView {...props} servers={servers} />
  </FeedbackProvider>;
  const { rerender } = render(view([localServer, neighbor]));
  expect(await screen.findByText('Работает')).toBeVisible();
  expect(screen.getByTitle('Проверить статус')).toBeEnabled();
  expect(screen.queryByText('Не установлен')).toBeNull();
  rerender(view([neighbor]));
  rerender(view([{ ...localServer, name: 'edge-new' }, { ...neighbor }]));
  expect(await screen.findByText('Остановлен')).toBeVisible();
  await act(async () => { fail(new Error('Старый отказ')); });
  expect(getInstances.mock.calls).toEqual([[7], [8], [7]]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('Остановлен')).toBeVisible();
  expect(screen.getByText('Работает')).toBeVisible();
});

it.each([true, false])('разрешает установку только после успешного пустого ответа с учётом роли, readOnly=%s', async readOnly => {
  vi.mocked(api.getServerPlugins).mockClear().mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]);
  renderWorkspace({ plugin: dockerPlugin, servers: [localServer], readOnly });
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить состояние');
  expect(screen.queryByRole('button', { name: 'Установить' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(await screen.findByText('Не установлен')).toBeVisible();
  expect(Boolean(screen.queryByRole('button', { name: 'Установить' }))).toBe(!readOnly);
});

it('не предлагает команды при незнакомом статусе Docker и позволяет повторить чтение', async () => {
  vi.mocked(api.getServerPlugins)
    .mockResolvedValueOnce([{ ...dockerInstance, status: 'pending' } as unknown as ServerPluginInstanceInfo])
    .mockResolvedValueOnce([dockerInstance]);
  renderWorkspace({ plugin: dockerPlugin, servers: [localServer] });
  expect(await screen.findByRole('alert')).toHaveTextContent('Неизвестный статус');
  expect(screen.queryByRole('button', { name: 'Установить' })).toBeNull();
  expect(screen.queryByTitle('Удалить с сервера')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(await screen.findByText('Работает')).toBeVisible();
});

it('учитывает занятость каждого сервера при параллельных проверках Docker', async () => {
  vi.mocked(api.getServerPlugins).mockResolvedValueOnce([dockerInstance]).mockResolvedValueOnce([dockerInstance]);
  let finish!: (value: ServerPluginInstanceInfo) => void;
  vi.mocked(api.checkServerPlugin)
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...dockerInstance, status: 'stopped' });
  renderWorkspace({ plugin: dockerPlugin, servers: [localServer, { ...localServer, id: 8, name: 'edge-2' }] });
  const [first, second] = await screen.findAllByTitle('Проверить статус');
  fireEvent.click(first);
  fireEvent.click(second);
  expect(await screen.findByText('Остановлен')).toBeVisible();
  expect(second).toBeEnabled();
  expect(first).toBeDisabled();
  finish({ ...dockerInstance, status: 'missing' });
  expect(await screen.findByText('Контейнер не найден')).toBeVisible();
  expect(first).toBeEnabled();
});

it('не обновляет и не удаляет Docker-сервис при отказе от подтверждения', async () => {
  vi.mocked(api.getServerPlugins).mockResolvedValueOnce([dockerInstance]);
  renderWorkspace({ plugin: dockerPlugin, servers: [localServer] });
  for (const title of ['Обновить образ и пересоздать контейнер', 'Удалить с сервера']) {
    fireEvent.click(await screen.findByTitle(title));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  }
  expect(api.updateServerPlugin).not.toHaveBeenCalled();
  expect(api.removeServerPlugin).not.toHaveBeenCalled();
  expect(screen.getByText('Работает')).toBeVisible();
});

it('сохраняет выбранный порт у работающего Docker-сервиса', async () => {
  vi.mocked(api.getServerPlugins).mockResolvedValueOnce([dockerInstance]);
  vi.mocked(api.installServerPlugin).mockResolvedValueOnce({ ...dockerInstance, published_port: 18011 });
  renderWorkspace({ plugin: dockerPlugin, activeSection: 'main', servers: [localServer] });
  const field = await screen.findByLabelText('Порт на сервере');
  expect(field).toHaveValue(18010);
  fireEvent.change(field,{target:{value:'18011'}});
  fireEvent.click(screen.getByText('Применить порт'));
  expect(api.installServerPlugin).toHaveBeenCalledWith(7,'privatebin',{HOST_PORT:'18011'});
});

it('переключает раздел через компактное меню с учётом роли', () => {
  const { onSelectSection } = renderWorkspace({activeSection:'nodes',readOnly:true});
  const select = screen.getByRole('combobox', {name:'Раздел плагина'});
  expect(select).toHaveValue('nodes');
  expect(within(select).queryByText('Обновления образов')).toBeNull();
  fireEvent.change(select,{target:{value:'bridges'}});
  expect(onSelectSection).toHaveBeenCalledWith('bridges');
});

for (const id of ['privatebin','librespeed']) {
  it(`открывает клиентский модуль ${id} в разделе instances без дублирования общей формы`, async () => {
    const load = vi.mocked(api.getServerPlugins);
    load.mockClear();
    renderWorkspace({plugin:{...awgPlugin,id,kind:'docker-service',has_client_bundle:true},
      activeSection:'instances',servers:[{id:7,remote_panel_id:null} as import('../types').Server]});
    // В jsdom нет сервера /plugin-assets. Проверяем выбор загрузчика и отсутствие обращения к старому экрану.
    expect(await screen.findByText(/Ошибка загрузки модуля плагина/)).toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });
}
