import { describe, expect, it } from 'vitest';
import { guestCanOpenTab, operatorCanOpenTab } from './navigation';
import { DEFAULT_ROUTE, hashForRoute, parseHashRoute } from './routing';

describe('hash routing', () => {
  it('пустой и неизвестный hash открывают раздел серверов', () => {
    expect(parseHashRoute('')).toEqual(DEFAULT_ROUTE);
    expect(parseHashRoute('#/')).toEqual(DEFAULT_ROUTE);
    expect(parseHashRoute('#/unknown')).toEqual(DEFAULT_ROUTE);
    expect(parseHashRoute('#/%E0%A4%A')).toEqual(DEFAULT_ROUTE);
  });

  it('разбирает раздел серверов и выбранную ноду', () => {
    expect(parseHashRoute('#/servers')).toEqual(DEFAULT_ROUTE);
    expect(parseHashRoute('#/servers/42')).toEqual({
      ...DEFAULT_ROUTE,
      selectedServerId: 42,
    });
    expect(parseHashRoute('#/servers/not-a-number')).toEqual(DEFAULT_ROUTE);
  });

  it('разбирает основные разделы ядра', () => {
    for (const tab of ['overview', 'services', 'uptime', 'providers', 'events', 'security', 'docs'] as const) {
      expect(parseHashRoute(`#/${tab}`)).toEqual({ ...DEFAULT_ROUTE, activeTab: tab });
    }
  });

  it('разбирает каталог с фокусом на плагине', () => {
    expect(parseHashRoute('#/plugins')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugins',
    });
    expect(parseHashRoute('#/plugins?focus=sirena')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugins',
      catalogFocusPluginId: 'sirena',
    });
    expect(parseHashRoute('#/plugins?focus=INVALID')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugins',
    });
  });

  it('разбирает рабочую область и подвкладку плагина', () => {
    expect(parseHashRoute('#/plugins/sirena')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugin',
      activePluginId: 'sirena',
    });
    expect(parseHashRoute('#/plugins/sirena/incidents')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugin',
      activePluginId: 'sirena',
      activePluginSection: 'incidents',
    });
    expect(parseHashRoute('#/plugins/sirena/INVALID')).toEqual({
      ...DEFAULT_ROUTE,
      activeTab: 'plugin',
      activePluginId: 'sirena',
    });
  });

  it('гостю доступны только разделы его меню', () => {
    expect(guestCanOpenTab('servers')).toBe(true);
    expect(guestCanOpenTab('plugin')).toBe(true);
    expect(guestCanOpenTab('uptime')).toBe(false);
    expect(guestCanOpenTab('security')).toBe(false);
    expect(guestCanOpenTab('providers')).toBe(false);
    for (const tab of ['overview', 'services'] as const) {
      expect(guestCanOpenTab(tab)).toBe(false);
      expect(operatorCanOpenTab(tab)).toBe(false);
    }
  });

  it('оператору доступны чтение мониторинга и Сирена, но не админские разделы и чужие плагины', () => {
    expect(operatorCanOpenTab('servers')).toBe(true);
    expect(operatorCanOpenTab('uptime')).toBe(true);
    expect(operatorCanOpenTab('plugins')).toBe(true);
    expect(operatorCanOpenTab('events')).toBe(true);
    expect(operatorCanOpenTab('docs')).toBe(true);
    expect(operatorCanOpenTab('plugin', 'sirena')).toBe(true);
    expect(operatorCanOpenTab('plugin', 'amneziawg')).toBe(false);
    expect(operatorCanOpenTab('plugin', null)).toBe(false);
    expect(operatorCanOpenTab('providers')).toBe(false);
    expect(operatorCanOpenTab('security')).toBe(false);
    expect(operatorCanOpenTab('operations')).toBe(false);
  });

  it('собирает канонические hash-адреса', () => {
    expect(hashForRoute({
      ...DEFAULT_ROUTE,
      selectedServerId: 42,
    })).toBe('#/servers/42');
    expect(hashForRoute({
      ...DEFAULT_ROUTE,
      activeTab: 'plugins',
      catalogFocusPluginId: 'sirena',
    })).toBe('#/plugins?focus=sirena');
    expect(hashForRoute({
      ...DEFAULT_ROUTE,
      activeTab: 'plugin',
      activePluginId: 'sirena',
      activePluginSection: 'incidents',
    })).toBe('#/plugins/sirena/incidents');
    expect(hashForRoute({
      ...DEFAULT_ROUTE,
      activeTab: 'security',
    })).toBe('#/security');
  });
});

it('сохраняет фокус машины и страницу настроек только для допустимых адресов', () => {
  for (const hash of ['#/plugins/rustdesk?server=2', '#/plugins/stalwart-mail/main?server=19', '#/security/backups', '#/security/notifications']) {
    expect(hashForRoute(parseHashRoute(hash))).toBe(hash);
  }
  expect(hashForRoute(parseHashRoute('#/plugins/rustdesk?server=-7'))).toBe('#/plugins/rustdesk');
  expect(hashForRoute(parseHashRoute('#/security/other'))).toBe('#/security');
});
