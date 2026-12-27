import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { AdminUser, CatalogPluginItem } from '../types';
import { Navbar } from './Navbar';
import { SubscribersList } from './SubscribersList';
import { FeedbackProvider } from './ui/Feedback';

vi.mock('../api', () => ({
  api: {
    getVersion: vi.fn().mockResolvedValue({ current: 'v0.0.0', check_enabled: false, update_available: false }),
    updateSubscriber: vi.fn(),
  },
}));

beforeEach(() => localStorage.clear());

const admin = { id: 1, username: 'demo', role: 'admin' } as AdminUser;
const operator = { id: 0, username: 'ops', role: 'operator' } as AdminUser;

const awgPlugin: CatalogPluginItem = {
  id: 'amneziawg',
  name: 'AmneziaWG',
  short_description: 'VPN-ноды AmneziaWG',
  description: 'Описание',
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

function navbarProps(readOnly = false, installedCatalogPlugins: CatalogPluginItem[] = [], user: AdminUser = admin) {
  return {
    servers: [],
    bridges: [],
    subscribers: [],
    live: 'ws' as const,
    user,
    activeTab: 'servers' as const,
    readOnly,
    installedCatalogPlugins,
    onSelectTab: vi.fn(),
    onSelectPlugin: vi.fn(),
    onOpenCommandPalette: vi.fn(),
    onAddServer: vi.fn(),
    onAddSubscriber: vi.fn(),
    onOpenAccount: vi.fn(),
    onLogout: vi.fn(),
  };
}

function setup(...args: Parameters<typeof navbarProps>) {
  const props = navbarProps(...args);
  render(<Navbar {...props} />);
  return props;
}

describe('Navbar: разделение ядра панели и меню плагинов', () => {
  it('сворачивает до иконок, запоминает выбор по профилю и сохраняет переходы', () => {
    const props = navbarProps(false, [awgPlugin]);
    const first = render(<Navbar {...props} />);
    const toggle = screen.getByRole('button', { name: 'Свернуть боковое меню' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const nav = within(screen.getByRole('navigation', { name: 'Разделы панели' }));
    expect(nav.getByTitle('Мониторинг')).toHaveTextContent(/^$/);
    fireEvent.click(nav.getByRole('button', { name: 'Мониторинг' }));
    expect(props.onSelectTab).toHaveBeenCalledWith('uptime');
    fireEvent.click(nav.getByRole('button', { name: 'AmneziaWG' }));
    expect(props.onSelectPlugin).toHaveBeenCalledWith('amneziawg', 'nodes');
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    expect(within(screen.getByRole('dialog')).getByText('Документация')).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    first.unmount();
    const other = render(<Navbar {...props} user={operator} />);
    expect(screen.getByRole('button', { name: 'Развернуть боковое меню' })).toBeVisible();
    other.unmount();
    const again = render(<Navbar {...props} />);
    fireEvent.click(within(again.container).getByRole('button', { name: 'Развернуть боковое меню' }));
    expect(within(again.container).getByText('Мониторинг')).toBeVisible();
  });

  it('администратор переходит к серверам через сводку без дублей в боковом меню', () => {
    render(<Navbar {...navbarProps()} servers={[{ id: 7, name: 'Рига' } as any]} />);
    const sidebar = within(screen.getByRole('complementary', { name: 'Боковое меню' }));
    expect(sidebar.getByRole('button', { name: 'Сводка' })).toBeVisible();
    expect(sidebar.queryByRole('button', { name: 'Серверы' })).toBeNull();
    expect(sidebar.queryByRole('button', { name: 'Мои сервисы' })).toBeNull();
    expect(sidebar.queryByText('Рига')).toBeNull();
  });

  it('у оператора без сводки вложенный сервер остаётся доступен', () => {
    const props = navbarProps(false, [], operator);
    const onSelectServer = vi.fn();
    const view = render(<Navbar {...props} selectedServerId={7} onSelectServer={onSelectServer}
      servers={[{ id: 7, name: 'Рига', monitor_status: 'online', metrics: { disk_percent: 92 } } as any]} />);
    const scope = within(view.container);
    fireEvent.click(scope.getByRole('button', { name: 'Развернуть боковое меню' }));
    const server = scope.getByRole('button', { name: 'Рига: Мало места на диске' });
    expect(server).toHaveAttribute('aria-current', 'page');
    expect(server).toHaveTextContent('92%');
    fireEvent.click(server);
    expect(onSelectServer).toHaveBeenCalledWith(7);
    fireEvent.click(scope.getByRole('button', { name: 'Свернуть боковое меню' }));
    expect(scope.queryByText('Рига', { selector: 'span' })).toBeNull();
    const servers = scope.getByRole('button', { name: 'Серверы' });
    expect(servers).toHaveAttribute('aria-current', 'page');
    fireEvent.click(servers);
    expect(onSelectServer).toHaveBeenLastCalledWith(null);
  });

  it('кнопка меню открывает панель только с разделами ядра; функции плагинов не мешаются в ядро', () => {
    const props = setup(false, [awgPlugin]);
    const toggle = screen.getByRole('button', { name: 'Меню разделов' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);

    const drawer = screen.getByRole('dialog', { name: 'Меню разделов' });
    const nav = within(drawer).getByRole('navigation', { name: 'Разделы панели (меню)' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Сводка', 'Серверы', 'Мои сервисы', 'Мониторинг', 'Провайдеры', 'Каталог плагинов', 'Операции', 'События', 'Безопасность', 'Документация',
    ]);
    expect(within(nav).getByRole('button', { name: 'Серверы' })).toHaveAttribute('aria-current', 'page');
    // Функции AmneziaWG не лежат в навигации ядра
    expect(within(nav).queryByRole('button', { name: 'Мосты' })).toBeNull();
    expect(within(nav).queryByRole('button', { name: 'Пользователи и подписки' })).toBeNull();
    expect(within(nav).queryByRole('button', { name: 'Партнёры' })).toBeNull();

    // Установленный плагин находится в отдельном блоке «Плагины»
    const pluginsBox = within(drawer).getByLabelText('Плагины (меню)');
    fireEvent.click(within(pluginsBox).getByRole('button', { name: 'AmneziaWG' }));
    expect(props.onSelectPlugin).toHaveBeenCalledWith('amneziawg', 'nodes');
    expect(screen.queryByRole('dialog')).toBeNull();

    // Сводка панели и учётная запись тоже в меню
    fireEvent.click(toggle);
    const drawer2 = screen.getByRole('dialog', { name: 'Меню разделов' });
    expect(within(drawer2).getByLabelText('Сводка панели')).toBeInTheDocument();
    expect(within(drawer2).getByRole('button', { name: /Учётная запись/ })).toBeInTheDocument();
  });

  it('закрывается по Esc, крестику и тапу по затемнению', () => {
    setup();
    const toggle = screen.getByRole('button', { name: 'Меню разделов' });

    fireEvent.click(toggle);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть меню' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть боковое меню' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('учётная запись из меню открывает окно и закрывает меню; выход доступен', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    fireEvent.click(screen.getByRole('button', { name: /Учётная запись demo/ }));
    expect(props.onOpenAccount).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Выйти' }));
    expect(props.onLogout).toHaveBeenCalled();
  });

  it('у гостя в меню нет разделов настройки и учётной записи', () => {
    setup(true);
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    const drawer = screen.getByRole('dialog');
    expect(within(drawer).queryByRole('button', { name: 'Безопасность' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: 'Провайдеры' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: 'Мониторинг' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /Учётная запись/ })).toBeNull();
    expect(within(drawer).getByRole('button', { name: 'Документация' })).toBeEnabled();
  });


  it('в развёрнутом меню оператора показывает родительский раздел поиска и скрывает управление', () => {
    const sirena: CatalogPluginItem = {
      ...awgPlugin, id: 'sirena', name: 'Сирена', kind: 'runtime',
      menu: [
        { id: 'overview', label: 'Сводка' },
        { id: 'events', label: 'Поиск' },
        { id: 'entities', label: 'Объекты', parent: 'events' },
        { id: 'manage', label: 'Управление' },
      ],
    };
    const props = navbarProps(false, [sirena], operator);
    render(<Navbar {...props} activeTab="plugin" activePluginId="sirena" activePluginSection="entities" />);
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть боковое меню' }));
    const menu = within(screen.getByLabelText('Подменю плагина Сирена'));
    expect(menu.getAllByRole('button').map(button => button.textContent)).toEqual(['Сводка', 'Поиск']);
    expect(menu.getByRole('button', { name: 'Поиск' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('/ Поиск')).toBeInTheDocument();
  });

  it('оператору видны только разрешённые разделы и Сирена, без добавления ноды и учётной записи', () => {
    const sirena = { ...awgPlugin, id: 'sirena', name: 'Сирена', kind: 'runtime' as const };
    setup(false, [awgPlugin, sirena], operator);
    const sidebar = within(screen.getByRole('complementary'));
    expect(sidebar.queryByRole('button', { name: 'Безопасность' })).toBeNull();
    expect(sidebar.queryByRole('button', { name: 'AmneziaWG' })).toBeNull();
    expect(sidebar.getByRole('button', { name: 'Сирена' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    const drawer = screen.getByRole('dialog', { name: 'Меню разделов' });
    const nav = within(drawer).getByRole('navigation', { name: 'Разделы панели (меню)' });

    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Серверы', 'Мониторинг', 'Каталог плагинов', 'События', 'Документация',
    ]);
    expect(within(nav).queryByRole('button', { name: 'Провайдеры' })).toBeNull();
    expect(within(nav).queryByRole('button', { name: 'Безопасность' })).toBeNull();
    expect(within(nav).queryByRole('button', { name: 'Операции' })).toBeNull();

    const pluginsBox = within(drawer).getByLabelText('Плагины (меню)');
    expect(within(pluginsBox).getByRole('button', { name: 'Сирена' })).toBeInTheDocument();
    expect(within(pluginsBox).queryByRole('button', { name: 'AmneziaWG' })).toBeNull();
    expect(within(drawer).queryByRole('button', { name: /Учётная запись/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Добавить: Сервер' })).toBeNull();
  });

  it('главное действие раздела в шапке подписано для скринридера', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Добавить: Сервер' }));
    expect(props.onAddServer).toHaveBeenCalled();
  });

  it('показывает бейдж обновлений у каталога плагинов и кнопку быстрого перехода', () => {
    const props = setup(false, [{ ...awgPlugin, version: '1.1.0', update_available: true }]);
    const catalog = screen.getByRole('button', { name: /Каталог плагинов/ });
    expect(within(catalog).getByText('1')).toHaveClass('bg-info-soft', 'text-info', 'font-mono', 'tabular-nums');

    fireEvent.click(screen.getByRole('button', { name: /Быстрый переход/ }));
    expect(props.onOpenCommandPalette).toHaveBeenCalled();
  });

  it('показывает подвкладки серверов в меню и переключает выбранный сервер', () => {
    const onSelectTab = vi.fn();
    const onSelectServer = vi.fn();
    render(
      <Navbar
        servers={[{ id: 10, name: 'de-fra-01', status: 'uninstalled', monitor_status: 'online' } as any]}
        live="ws"
        user={admin}
        activeTab="servers"
        selectedServerId={null}
        onSelectTab={onSelectTab}
        onSelectServer={onSelectServer}
        onAddServer={vi.fn()}
        onAddSubscriber={vi.fn()}
        onOpenAccount={vi.fn()}
        onLogout={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Меню разделов' }));
    fireEvent.click(screen.getByText('Выбрать сервер'));
    const subtabs = screen.getByLabelText('Подвкладки серверов');
    expect(within(subtabs).getByTitle('В сети')).toHaveClass('bg-ok');
    fireEvent.click(within(subtabs).getByRole('button', { name: 'de-fra-01: В сети' }));
    expect(onSelectTab).toHaveBeenCalledWith('servers');
    expect(onSelectServer).toHaveBeenCalledWith(10);
  });

  it.each(['amneziawg', 'vless-reality'])('в %s действие относится к разделу пользователей, без дубля подменю', (id) => {
    const onSelectPlugin = vi.fn();
    const onAddSubscriber = vi.fn();
    render(
      <Navbar
        servers={[]}
        live="ws"
        user={admin}
        activeTab="plugin"
        activePluginId={id}
        activePluginSection="subscribers"
        installedCatalogPlugins={[{ ...awgPlugin, id }]}
        onSelectTab={vi.fn()}
        onSelectPlugin={onSelectPlugin}
        onAddServer={vi.fn()}
        onAddSubscriber={onAddSubscriber}
        onOpenAccount={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    const sidebar = within(screen.getByRole('complementary', { name: 'Боковое меню' }));
    expect(sidebar.getByRole('button', { name: 'Свернуть боковое меню' })).toBeVisible();
    expect(sidebar.getByRole('button', { name: 'Пользователи и подписки' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(sidebar.getByRole('button', { name: 'Мосты' }));
    expect(onSelectPlugin).toHaveBeenCalledWith(id, 'bridges');
    fireEvent.click(screen.getByRole('button', { name: 'Добавить: Пользователь' }));
    expect(onAddSubscriber).toHaveBeenCalled();
  });

  it('без установленных плагинов не показывает блок «Плагины» и VPN-разделы', () => {
    render(
      <Navbar
        servers={[]}
        live="ws"
        user={admin}
        activeTab="servers"
        installedCatalogPlugins={[]}
        onSelectTab={vi.fn()}
        onAddServer={vi.fn()}
        onAddSubscriber={vi.fn()}
        onOpenAccount={vi.fn()}
        onLogout={vi.fn()}
      />,
    );
    const top = screen.getByRole('navigation', { name: 'Разделы панели' });
    expect(within(top).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual([
      'Сводка', 'Мониторинг', 'Провайдеры', 'Каталог плагинов',
      'Операции', 'События', 'Безопасность', 'Документация',
    ]);
    expect(screen.getByRole('button', { name: 'Каталог плагинов' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Установленные плагины')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Мосты' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Пользователи и подписки' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Партнёры' })).toBeNull();
  });
});

describe('SubscribersList на телефоне', () => {
  it('карточки пользователей с подпиской и действиями (таблица — для широкого экрана)', () => {
    const onShow = vi.fn();
    const sub = {
      id: 7, name: 'Иван', enabled: 1, suspended: false, expired: false, country: 'ru', traffic_limit: 0, traffic_used: 0, total_rx: 0, total_tx: 2048,
      expire_at: null, servers: [{ id: 1, name: 'Нидерланды' }],
    } as any;
    render(
      <FeedbackProvider>
        <SubscribersList subscribers={[sub]} onAddSubscriber={vi.fn()} onEditSubscriber={vi.fn()} onShowSubscription={onShow} onSubscriberUpdated={vi.fn()} onSubscriberDeleted={vi.fn()} />
      </FeedbackProvider>,
    );
    const cards = screen.getByRole('list', { name: 'Пользователи' });
    const card = within(cards).getByRole('listitem');
    expect(within(card).getByText('Иван')).toBeInTheDocument();
    expect(within(card).getByText('Нидерланды')).toBeInTheDocument();
    expect(within(card).getByText('Активен')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Удалить «Иван»' })).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: /Подписка/ }));
    expect(onShow).toHaveBeenCalledWith(sub);
  });
});

it('показывает три выбранные кнопки в заданном порядке и оставляет меню', () => {
  const props = setup();
  render(<Navbar {...props} navigation={{ start: 'events', shortcuts: ['events', 'docs', 'uptime'], pinned: [] }}><main /></Navbar>);
  const nav = screen.getByRole('navigation', { name: 'Быстрые разделы' });
  expect(within(nav).getAllByRole('button').map(button => button.textContent)).toEqual(['События', 'Документация', 'Мониторинг', 'Ещё']);
});
