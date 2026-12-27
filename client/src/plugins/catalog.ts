import type { CatalogPluginItem, PluginCategory, PluginPermission } from '../types';

export const CATEGORY_LABELS: Record<'all' | PluginCategory, string> = {
  all: 'Все',
  vpn: 'VPN',
  service: 'Сервисы',
  network: 'Сеть',
  utility: 'Утилиты',
};

const PERMISSION_LABELS: Record<PluginPermission, string> = {
  db: 'База данных панели',
  ssh: 'SSH-доступ к нодам',
  telegram: 'Уведомления в Telegram',
  settings: 'Настройки плагина',
  scheduler: 'Фоновые задачи',
  lifecycle: 'Жизненный цикл нод',
  tls: 'TLS-сертификаты',
  secrets: 'Шифрование секретов',
  protocols: 'VPN-протоколы',
  backups: 'Резервные копии',
  subscriptions: 'Подписки',
  'storage:read': 'Чтение хранилища плагина',
  'storage:write': 'Запись в хранилище плагина',
  'tasks:register': 'Регистрация фоновых задач',
  'health:register': 'Регистрация проверок состояния',
  'services:register': 'Регистрация сервисов',
};

export const pluginSdkVersion = (plugin: CatalogPluginItem): number => plugin.sdk_version ?? 1;
export const hasPermissionManifest = (plugin: CatalogPluginItem): boolean => plugin.kind === 'runtime' && pluginSdkVersion(plugin) >= 5;
function permissionLabel(permission: PluginPermission) {
  return PERMISSION_LABELS[permission] ?? permission;
}
export const permissionLabels = (plugin: CatalogPluginItem) => (plugin.permissions ?? []).map(permissionLabel);

export const sdkBadge = (plugin: CatalogPluginItem): string => `SDK v${pluginSdkVersion(plugin)}`;

const noPermissions = '• Плагин не запрашивает дополнительных разрешений SDK';

function describePermissions(plugin: CatalogPluginItem) {
  const current = plugin.installed_sdk_version;
  const requested = plugin.permissions ?? [];
  const previous = plugin.installed_permissions;
  if (plugin.installed && current !== undefined && current >= 5 && Array.isArray(previous)) {
    const sections: string[] = [];
    function section(title: string, marker: string, permissions: PluginPermission[]) {
      if (permissions.length) {
        const lines = permissions.map(permission => marker + ' ' + permissionLabel(permission));
        sections.push([title, ...lines].join('\n'));
      }
    }
    section('Новые разрешения:', '+', requested.filter(p => !previous.includes(p)));
    section('Снятые разрешения:', '−', previous.filter(p => !requested.includes(p)));
    section(sections.length ? 'Сохраняются:' : 'Состав разрешений не изменился:', '•',
      requested.filter(p => previous.includes(p)));
    return sections.join('\n\n') || noPermissions;
  }
  const transition = plugin.installed && current !== undefined && current < 5
    ? `Переход с SDK v${current} на ${sdkBadge(plugin)}: права плагина теперь ограничены явным списком:\n\n`
    : '';
  const labels = permissionLabels(plugin).map(label => '• ' + label).join('\n');
  return transition + (labels || noPermissions);
}

export function permissionReview(plugin: CatalogPluginItem) {
  if (!hasPermissionManifest(plugin)) return null;
  const action = plugin.installed ? 'обновлением' : 'установкой';
  return {
    title: `Разрешения плагина «${plugin.name}»`,
    message:
      `Перед ${action} проверьте возможности, которые получит модуль Plugin ${sdkBadge(plugin)}:\n\n` +
      describePermissions(plugin) + '\n\n' +
      `Код runtime-плагина выполняется в процессе панели. Продолжайте только если доверяете источнику «${plugin.repo_name}».`,
    confirmLabel: plugin.installed ? 'Обновить' : 'Установить',
    cancelLabel: 'Отмена',
  };
}

export function dockerPorts(docker: NonNullable<CatalogPluginItem['docker']>) {
  if (docker.ports?.length) return docker.ports.map(p => `${p.host}/${p.protocol ?? 'tcp'}`).join(', ');
  return docker.network_mode === 'host' ? 'host network' : '—';
}
