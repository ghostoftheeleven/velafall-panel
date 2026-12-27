import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppTab } from '../navigation';
import type { PluginSectionId } from '../plugins/menu';
import { DEFAULT_ROUTE, hashForRoute, parseHashRoute, type AppRouteState } from '../routing';
import { useHashRoute } from './useHashRoute';

function Harness({ initial = DEFAULT_ROUTE }: { initial?: AppRouteState }) {
  const [activeTab, setActiveTab] = useState<AppTab>(initial.activeTab);
  const [selectedServerId, setSelectedServerId] = useState<number | null>(initial.selectedServerId);
  const [activePluginId, setActivePluginId] = useState<string | null>(initial.activePluginId);
  const [activePluginSection, setActivePluginSection] = useState<PluginSectionId | null>(initial.activePluginSection);
  const [catalogFocusPluginId, setCatalogFocusPluginId] = useState<string | null>(initial.catalogFocusPluginId);
  const state = { activeTab, selectedServerId, activePluginId, activePluginSection, catalogFocusPluginId };

  useHashRoute(state, {
    setActiveTab,
    setSelectedServerId,
    setActivePluginId,
    setActivePluginSection,
    setCatalogFocusPluginId,
  });

  return (
    <div>
      <output data-testid="route">{hashForRoute(state)}</output>
      <button type="button" onClick={() => setActiveTab('security')}>security</button>
      <button type="button" onClick={() => {
        setActiveTab('servers');
        setSelectedServerId(7);
      }}>server</button>
      <button type="button" onClick={() => {
        setActiveTab('plugin');
        setActivePluginId('sirena');
        setActivePluginSection('incidents');
      }}>plugin</button>
    </div>
  );
}

function setHash(hash: string) {
  window.location.hash = hash;
  window.dispatchEvent(new Event('hashchange'));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('useHashRoute', () => {
  it('не затирает начальный deep link плагина', async () => {
    window.history.replaceState(null, '', '/#/plugins/sirena/incidents');
    render(<Harness initial={parseHashRoute(window.location.hash)} />);

    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('#/plugins/sirena/incidents'));
    expect(window.location.hash).toBe('#/plugins/sirena/incidents');
  });

  it('записывает переходы интерфейса в location.hash', async () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'security' }));
    await waitFor(() => expect(window.location.hash).toBe('#/security'));

    fireEvent.click(screen.getByRole('button', { name: 'server' }));
    await waitFor(() => expect(window.location.hash).toBe('#/servers/7'));

    fireEvent.click(screen.getByRole('button', { name: 'plugin' }));
    await waitFor(() => expect(window.location.hash).toBe('#/plugins/sirena/incidents'));
  });

  it('применяет внешнее изменение hash обратно в состояние', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'security' }));
    await waitFor(() => expect(window.location.hash).toBe('#/security'));

    act(() => setHash('#/uptime'));
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('#/uptime'));

    act(() => setHash('#/servers/12'));
    await waitFor(() => expect(screen.getByTestId('route')).toHaveTextContent('#/servers/12'));
  });

  it('переключает выбранную ноду через hash и возвращается к списку', async () => {
    render(<Harness />);
    for (const hash of ['#/servers/12', '#/servers/2', '#/servers']) {
      act(() => setHash(hash));
      await waitFor(() => expect(screen.getByTestId('route').textContent).toBe(hash));
    }
  });

  it('канонизирует повреждённый hash безопасным разделом без записи в историю', async () => {
    window.history.replaceState(null, '', '/#/unknown/path');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    render(<Harness />);

    await waitFor(() => expect(window.location.hash).toBe('#/servers'));
    expect(screen.getByTestId('route')).toHaveTextContent('#/servers');
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '#/servers');
    replaceSpy.mockRestore();
  });
});
