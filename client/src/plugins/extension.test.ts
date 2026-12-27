import { expect, it } from 'vitest';
import type { Server } from '../types';
import { bridgeProvider, configProvider, protocolUpdate, providerFor } from '../extensions/vpn/providers';
import { defaultPluginSection, getPluginMenu, pluginSectionCount, pluginSectionParent } from './menu';

it('Сирена открывает оператору только доступные разделы текущей версии плагина', () => {
  const sections = ['overview','alerts','events','entities','rules','response','sources','security'];
  const menu = [...sections,'analytics','nodes','ports','fail2ban']
    .map(id => ({id, label: id, guestAllowed:false}));
  const plugin = {id:'sirena', kind:'runtime' as const, category:'utility' as const, menu};
  expect(getPluginMenu(plugin, true)).toEqual([]);
  expect(getPluginMenu(plugin).map(m => m.id)).toEqual(sections);
  expect(pluginSectionParent(plugin,'ports')).toBe('sources');
  expect(pluginSectionParent(plugin,'nodes')).toBe('sources');
  expect(pluginSectionParent(plugin,'fail2ban')).toBe('sources');
  expect(pluginSectionParent({...plugin,menu:menu.filter(m=>m.id!=='fail2ban')},'fail2ban')).toBe('fail2ban');
  expect(pluginSectionParent({...plugin,id:'other'},'fail2ban')).toBe('fail2ban');
  expect(pluginSectionParent(plugin,'analytics')).toBe('overview');
  expect(pluginSectionParent({...plugin, menu:menu.filter(m => m.id!=='entities')},'ports')).toBe('ports');
  expect(getPluginMenu(plugin, false, true).map(m => m.id)).toEqual(['overview','alerts','events','entities']);
  expect(getPluginMenu({...plugin, menu:menu.filter(m => m.id!=='entities')}, false, true).map(m => m.id)).toEqual(['alerts']);
  expect(defaultPluginSection({...plugin, menu:menu.filter(m => m.id!=='entities')}, false, true)).toBe('alerts');
});

it('группирует маршруты Сирены после проверки прав на каждую страницу', () => {
  const parents: Record<string, string> = {
    entities: 'events', analytics: 'overview', security: 'overview',
    rules: 'manage', response: 'manage', sources: 'manage', nodes: 'manage', ports: 'manage', fail2ban: 'manage',
  };
  const menu = ['overview', 'alerts', 'events', ...Object.keys(parents), 'manage']
    .map(id => ({ id, label: id, parent: parents[id], guestAllowed: false }));
  const plugin = { id: 'sirena', kind: 'runtime' as const, category: 'utility' as const, menu };
  expect(getPluginMenu(plugin).map(m => m.id)).toEqual(['overview', 'alerts', 'events', 'manage']);
  for (const [id, root] of Object.entries(parents)) expect(pluginSectionParent(plugin, id)).toBe(root);
  expect(getPluginMenu(plugin, false, true).map(m => m.id)).toEqual(['overview', 'alerts', 'events']);
  expect(pluginSectionParent(plugin, 'entities', false, true)).toBe('events');
  expect(pluginSectionParent(plugin, 'security', false, true)).toBe('security');
  expect(getPluginMenu(plugin, true)).toEqual([]);
});

it('группирует только под доступным корневым пунктом того же меню', () => {
  const plugin = { id: 'storage', kind: 'runtime' as const, category: 'utility' as const, menu: [
    { id: 'one', label: 'Дочерний', parent: 'root', guestAllowed: true },
    { id: 'two', label: 'Второй уровень', parent: 'one' },
    { id: 'loop', label: 'Цикл', parent: 'loop' },
    { id: 'missing', label: 'Нет родителя', parent: 'none' },
    { id: 'root', label: 'Корневой' },
  ] };
  expect(getPluginMenu(plugin).map(m => m.id)).toEqual(['two', 'loop', 'missing', 'root']);
  expect(pluginSectionParent(plugin, 'one')).toBe('root');
  expect(getPluginMenu(plugin, true).map(m => m.id)).toEqual(['one']);
  expect(pluginSectionParent(plugin, 'one', true)).toBe('one');
});

const node = { status: 'online', host: 'node.test', awg_port: 443, remote_panel_id: null,
  awg_version: 1, latest_awg_version: 3 } as Server;

it('вкладки и данные карты выбирает провайдер установленного протокола', () => {
  const awg = { ...node, protocol: 'awg' as const };
  const reality = { ...node, protocol: 'vless' as const };
  expect(bridgeProvider(['vless-reality']).id).toBe('vless-reality');
  expect(getPluginMenu({ id: 'vless-reality', category: 'vpn', kind: 'runtime' })[0].label).toBe('Ноды VLESS');
  expect(providerFor(reality.protocol).describe(reality, '2')[0]).toBe('node.test:443/tcp');
  expect(providerFor(awg.protocol).describe(awg, '2')[0]).toBe('node.test:443/udp');
  expect(protocolUpdate(reality)).toBeNull();
  expect(protocolUpdate(awg)?.version).toBe('3.x');
  expect(pluginSectionCount('nodes', 'amneziawg', [awg, reality], 0, 0)).toBe(1);
});

it('выбирает формат выгрузки клиента по конфигурации', () => {
  expect(configProvider('vless://example').extension).toBe('txt');
  expect(configProvider('[Interface]').extension).toBe('conf');
});
