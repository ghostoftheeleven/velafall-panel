import {
  Activity,
  LayoutDashboard,
  Boxes,
  ListChecks,
  BookOpen,
  CreditCard,
  Lock,
  Puzzle,
  ScrollText,
  Server as ServerIcon,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export const settingsGroups = [
  ['protection', 'Защита и IP'], ['access', 'Доступ и API'], ['notifications', 'Уведомления'],
  ['backups', 'Копии и перенос'], ['panel', 'Панель и меню'],
] as const;
export type SecurityGroup = typeof settingsGroups[number][0];

export type AppTab = 'overview' | 'services' | 'servers' | 'uptime' | 'providers' | 'plugins' | 'operations' | 'events' | 'security' | 'docs' | 'plugin';
export const CORE_GROUPS = ['Инфраструктура', 'Плагины', 'Эксплуатация', 'Система'] as const;
export type CoreNavGroup = typeof CORE_GROUPS[number];
export type CoreTabId = Exclude<AppTab, 'plugin'>;

export const CORE_TABS: { id: CoreTabId; label: string; group: CoreNavGroup; icon: LucideIcon }[] = [
  { id: 'overview', label: 'Сводка', group: 'Инфраструктура', icon: LayoutDashboard },
  { id: 'servers', label: 'Серверы', group: 'Инфраструктура', icon: ServerIcon },
  { id: 'services', label: 'Мои сервисы', group: 'Инфраструктура', icon: Boxes },
  { id: 'uptime', label: 'Мониторинг', group: 'Инфраструктура', icon: Activity },
  { id: 'providers', label: 'Провайдеры', group: 'Инфраструктура', icon: CreditCard },
  { id: 'plugins', label: 'Каталог плагинов', group: 'Плагины', icon: Puzzle },
  { id: 'operations', label: 'Операции', group: 'Эксплуатация', icon: ListChecks },
  { id: 'events', label: 'События', group: 'Эксплуатация', icon: ScrollText },
  { id: 'security', label: 'Настройки', group: 'Система', icon: Lock },
  { id: 'docs', label: 'Документация', group: 'Система', icon: BookOpen },
];

/** Разделы ядра, доступные гостю (мониторинг, безопасность и кабинеты провайдеров скрыты — сервер отвечает на них 403) */
export const GUEST_CORE_TABS: CoreTabId[] = ['servers', 'plugins', 'events', 'docs'];

/** Разделы ядра, доступные оператору: чтение нод, мониторинга, каталога плагинов, событий и документации */
export const OPERATOR_CORE_TABS: CoreTabId[] = ['servers', 'uptime', 'plugins', 'events', 'docs'];

/** Deep link не должен открывать гостю раздел ядра, которого нет в его меню; сервер всё равно ограничивает API отдельно. */
export function guestCanOpenTab(tab: AppTab): boolean {
  return tab === 'plugin' || GUEST_CORE_TABS.includes(tab as CoreTabId);
}

/** Оператору закрыты админские разделы; рабочая область доступна только плагину «sirena», разрешённому на сервере. */
export function operatorCanOpenTab(tab: AppTab, pluginId: string | null = null): boolean {
  if (tab === 'plugin') return pluginId === 'sirena';
  return OPERATOR_CORE_TABS.includes(tab as CoreTabId);
}
