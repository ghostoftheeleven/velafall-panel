import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { CatalogPluginItem } from '../types';
import { FeedbackProvider } from './ui/Feedback';
import { PluginWorkspaceView } from './PluginWorkspaceView';
import { api } from '../api';

vi.mock('/plugin-assets/sirena/client.mjs?v=2.2.0', () => ({
  mount: (el: HTMLElement, ctx: { section: string; sectionParent: string }) => {
    el.textContent = [ctx.section, ctx.sectionParent].join('/');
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
    getSubscriptionSettings: vi.fn(),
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

function renderWorkspace(overrides: Partial<React.ComponentProps<typeof PluginWorkspaceView>> = {}) {
  const onSelectSection = vi.fn();
  const onOpenCatalog = vi.fn();
  render(
    <FeedbackProvider>
      <PluginWorkspaceView
        plugin={awgPlugin}
        activeSection="updates"
        servers={[]}
        bridges={[]}
        subscribers={[]}
        publicUrl={null}
        subscriptionBase={null}
        onSelectSection={onSelectSection}
        onOpenCatalog={onOpenCatalog}
        onOpenServer={vi.fn()}
        onSubscriptionUrlChange={vi.fn()}
        onChanged={vi.fn()}
        onAddSubscriber={vi.fn()}
        onEditSubscriber={vi.fn()}
        onShowSubscription={vi.fn()}
        onSubscriberUpdated={vi.fn()}
        onSubscriberDeleted={vi.fn()}
        {...overrides}
      />
    </FeedbackProvider>,
  );
  return { onSelectSection, onOpenCatalog };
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
    const props: React.ComponentProps<typeof PluginWorkspaceView> = {
      plugin: awgPlugin,
      activeSection: 'updates',
      servers: [],
      bridges: [],
      subscribers: [],
      publicUrl: null,
      subscriptionBase: null,
      onSelectSection: vi.fn(),
      onOpenCatalog: vi.fn(),
      onOpenServer: vi.fn(),
      onSubscriptionUrlChange: vi.fn(),
      onChanged: vi.fn(),
      onAddSubscriber: vi.fn(),
      onEditSubscriber: vi.fn(),
      onShowSubscription: vi.fn(),
      onSubscriberUpdated: vi.fn(),
      onSubscriberDeleted: vi.fn(),
    };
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
    fireEvent.change(titleInput, { target: { value: 'Черновик {user}' } });
    expect(titleInput).toHaveValue('Черновик {user}');

    fireEvent.click(screen.getByRole('button', { name: 'Пользователи и подписки' }));
    expect(await screen.findByText('Нет созданных пользователей')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Оформление подписки' }));
    expect(await screen.findByPlaceholderText('{user}')).toHaveValue('Черновик {user}');
    expect(api.getSubscriptionSettings).toHaveBeenCalledTimes(1);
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

  it('не перемонтирует плагин при обновлении списка servers', async () => {
    const runtimePlugin: CatalogPluginItem = {
      ...awgPlugin,
      id: 'demo-runtime',
      kind: 'runtime',
      has_client_bundle: true,
    };
    const server = {
      id: 1, name: 'n1', host: '1.2.3.4', protocol: 'awg', status: 'online', remote_panel_id: null,
    } as any;

    const props: React.ComponentProps<typeof PluginWorkspaceView> = {
      plugin: runtimePlugin,
      activeSection: 'main',
      servers: [server],
      bridges: [],
      subscribers: [],
      publicUrl: null,
      subscriptionBase: null,
      onSelectSection: vi.fn(),
      onOpenCatalog: vi.fn(),
      onOpenServer: vi.fn(),
      onSubscriptionUrlChange: vi.fn(),
      onChanged: vi.fn(),
      onAddSubscriber: vi.fn(),
      onEditSubscriber: vi.fn(),
      onShowSubscription: vi.fn(),
      onSubscriberUpdated: vi.fn(),
      onSubscriberDeleted: vi.fn(),
    };

    const { container, rerender } = render(
      <FeedbackProvider>
        <PluginWorkspaceView {...props} />
      </FeedbackProvider>,
    );

    // В тестовой среде import() клиентского бандла завершается ошибкой — ждём её появления
    await screen.findByText(/Ошибка загрузки модуля плагина/);

    const hostDiv = container.querySelector<HTMLDivElement>('.runtime-view')!;
    expect(hostDiv).toBeTruthy();
    hostDiv.innerHTML = '<span data-testid="marker">marker</span>';

    // Обновление данных панели (новый массив servers) не должно перемонтировать плагин:
    // при перемонтировании cleanup эффекта очистил бы innerHTML хост-элемента
    rerender(
      <FeedbackProvider>
        <PluginWorkspaceView {...props} servers={[server, { ...server, id: 2, name: 'n2' }]} />
      </FeedbackProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(hostDiv.innerHTML).toContain('marker');
  });
});

it('сохраняет выбранный порт у работающего Docker-сервиса', async () => {
  const item = {plugin_id:'privatebin',name:'PrivateBin',version:'1.0.5',short_description:'',container_name:'docker',
    published_port:18010,status:'running' as const,last_error:null,outputs:[]};
  vi.mocked(api.getServerPlugins).mockResolvedValueOnce([item]);
  vi.mocked(api.installServerPlugin).mockResolvedValueOnce({...item,published_port:18011});
  renderWorkspace({plugin:{...awgPlugin,id:'privatebin',name:'PrivateBin',kind:'docker-service',docker:{image:'privatebin:1'}},
    activeSection:'main',servers:[{id:7,name:'edge',remote_panel_id:null,host:'edge.example'} as import('../types').Server]});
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
