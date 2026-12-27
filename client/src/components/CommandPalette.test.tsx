import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import type { CatalogPluginItem, Server } from '../types';
import { CommandPalette } from './CommandPalette';
import { useCommandPaletteShortcut } from '../hooks/useCommandPaletteShortcut';

const server = (id: number, patch: Partial<Server> = {}): Server =>
  ({
    id,
    name: `node-${id}`,
    host: `203.0.113.${id}`,
    country: null,
    status: 'online',
    installing: false,
    remote_panel_id: null,
    monitor_status: 'online',
    ...patch,
  }) as Server;

const plugin: CatalogPluginItem = {
  id: 'amneziawg',
  name: 'AmneziaWG',
  short_description: 'VPN-ноды и подписки',
  description: 'Описание',
  author: 'Dementia Team',
  category: 'vpn',
  version: '2.0.0',
  kind: 'runtime',
  changelog: [],
  repo_id: 'official',
  repo_name: 'Официальный каталог Dementia',
  repo_builtin: true,
  installed: true,
  enabled: true,
  installed_version: '2.0.0',
  update_available: false,
};

function Harness({
  enabled = true,
  modalOpen = false,
  operator = false,
  readOnly = false,
  onSelectServer = vi.fn(),
  onSelectTab = vi.fn(),
  onSelectPlugin = vi.fn(),
}: {
  enabled?: boolean;
  modalOpen?: boolean;
  onSelectServer?: (id: number) => void;
  onSelectTab?: (tab: string) => void;
  onSelectPlugin?: (pluginId: string) => void;
  operator?: boolean;
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  useCommandPaletteShortcut(enabled, () => setOpen(true));
  return (
    <>
      <input aria-label="Внешнее поле" />
      {modalOpen && <div role="dialog" aria-label="Уже открытое окно" />}
      {open && (
        <CommandPalette
          servers={[server(1, { name: 'de-fra-01', country: 'de' }), server(2, { name: 'ru-msk-01', country: 'ru', monitor_status: 'offline' })]}
          installedCatalogPlugins={[{ ...plugin, id: 'sirena', name: 'Сирена', menu: [
            { id: 'overview', label: 'Сводка' },
            { id: 'security', label: 'Отчёты и аудит', parent: 'overview' },
            { id: 'events', label: 'Поиск' },
            { id: 'entities', label: 'Объекты', parent: 'events' },
            { id: 'manage', label: 'Управление' },
            { id: 'fail2ban', label: 'Fail2ban', parent: 'manage' },
          ] }, plugin]}
          operator={operator}
          readOnly={readOnly}
          onClose={() => setOpen(false)}
          onSelectServer={onSelectServer}
          onSelectTab={onSelectTab}
          onSelectPlugin={onSelectPlugin}
        />
      )}
    </>
  );
}

describe('CommandPalette', () => {
  it('открывается по Ctrl+K даже при фокусе в поле, ищет сервер по имени/стране и переходит к нему', () => {
    const onSelectServer = vi.fn();
    render(<Harness onSelectServer={onSelectServer} />);

    const outerInput = screen.getByLabelText('Внешнее поле');
    outerInput.focus();
    fireEvent.keyDown(outerInput, { key: 'k', ctrlKey: true });

    const dialog = screen.getByRole('dialog', { name: 'Быстрый переход' });
    const input = within(dialog).getByRole('combobox', { name: 'Быстрый переход' });
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: 'германия' } });
    const option = within(dialog).getByRole('option', { name: /de-fra-01/ });
    expect(within(option).getByTitle('В сети')).toHaveClass('bg-ok');
    expect(within(dialog).queryByRole('option', { name: /ru-msk-01/ })).toBeNull();

    fireEvent.click(option);
    expect(onSelectServer).toHaveBeenCalledWith(1);
    expect(screen.queryByRole('dialog', { name: 'Быстрый переход' })).toBeNull();
  });

  it('поддерживает стрелки и Enter: ArrowUp переносит выбор на последний результат', () => {
    const onSelectPlugin = vi.fn();
    render(<Harness onSelectPlugin={onSelectPlugin} />);
    fireEvent.keyDown(document, { key: 'k', metaKey: true });

    const input = screen.getByRole('combobox', { name: 'Быстрый переход' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onSelectPlugin).toHaveBeenCalledWith('amneziawg');
  });


  it('находит вложенный экран только по запросу и открывает его собственный адрес', () => {
    const onSelectPlugin = vi.fn();
    render(<Harness onSelectPlugin={onSelectPlugin} />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('combobox');
    expect(screen.queryByText('Fail2ban')).toBeNull();
    fireEvent.change(input, { target: { value: 'отчеты' } });
    expect(screen.getByText('Отчёты и аудит')).toBeVisible();
    fireEvent.change(input, { target: { value: 'FAIL2' } });
    expect(screen.getByRole('option', { name: /Fail2ban Сирена → Управление/ })).toBeVisible();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelectPlugin).toHaveBeenCalledWith('sirena', 'fail2ban');
  });

  it('даёт оператору переход к объектам и скрывает административные страницы даже под сводкой', () => {
    render(<Harness operator />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'отчёт' } });
    expect(screen.queryByText('Отчёты и аудит')).toBeNull();
    fireEvent.change(input, { target: { value: 'fail2ban' } });
    expect(screen.queryByText('Fail2ban')).toBeNull();
    fireEvent.change(input, { target: { value: 'объект' } });
    expect(screen.getByRole('option', { name: /Объекты Сирена → Поиск/ })).toBeVisible();
  });

  it('для оператора скрывает админские разделы и плагины, кроме Сирены', () => {
    render(<Harness operator />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Быстрый переход' });

    expect(within(dialog).getByRole('option', { name: /^Мониторинг/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /^Провайдеры/ })).toBeNull();
    expect(within(dialog).queryByRole('option', { name: /^Безопасность/ })).toBeNull();
    expect(within(dialog).queryByRole('option', { name: /^Операции/ })).toBeNull();
    expect(within(dialog).getByRole('option', { name: /Сирена/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /AmneziaWG/ })).toBeNull();
  });

  it('для гостя скрывает мониторинг вместе с админскими разделами', () => {
    render(<Harness readOnly />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Быстрый переход' });

    expect(within(dialog).getByRole('option', { name: /^Серверы/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /^Мониторинг/ })).toBeNull();
    expect(within(dialog).queryByRole('option', { name: /^Провайдеры/ })).toBeNull();
  });

  it('не открывается поверх другого модального окна и при выключенном обработчике', () => {
    const { unmount } = render(<Harness modalOpen />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Быстрый переход' })).toBeNull();
    unmount();

    render(<Harness enabled={false} />);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Быстрый переход' })).toBeNull();
  });
});
