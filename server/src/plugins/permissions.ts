import { parseSdkVersion } from '../services/plugin-manifest.js';
import type { PluginPermission } from './official-catalog.js';
import type { PluginRuntimeAccess, PluginServerContext } from './sdk.js';

// Каждое разрешение из манифеста должно иметь явное соответствие в контексте.
// Чтение и запись в storage ограничиваются также на уровне методов.
const grants = {
  db: ['db', 'transaction'],
  ssh: ['ssh', 'agent'],
  telegram: ['telegram', 'notify'],
  settings: ['getSetting', 'setSetting'],
  scheduler: ['scheduleInterval'],
  lifecycle: [
    'getUsedPorts', 'registerNodeTeardown', 'registerReservedPorts',
    'registerUninstallBlocker', 'registerAgentServices', 'registerNodeBadges', 'registerLocalEndpoints', 'getLocalEndpoints',
  ],
  tls: ['tls'],
  secrets: ['encryptSecret', 'decryptSecret'],
  protocols: ['registerProtocolProvider'],
  backups: ['registerBackupHook'],
  subscriptions: ['registerSubscriptionFormatter'],
  'storage:write': ['migrations'],
  'storage:read': [],
  'services:register': ['services'],
  'health:register': ['health'],
  'tasks:register': ['tasks'],
} satisfies Record<PluginPermission, (keyof PluginServerContext)[]>;

function remove<T extends object>(target: T, keys: readonly (keyof T)[]) {
  for (const key of keys) delete target[key];
}

export function restrictContext(ctx: PluginServerContext, access: PluginRuntimeAccess) {
  const sdk = parseSdkVersion(access.sdk_version, ctx.pluginId) ?? 1;
  if (sdk < 6) remove(ctx, ['storage', 'migrations', 'services', 'health', 'tasks']);
  // В SDK 1–4 ещё нет ни разрешений, ни виджетов.
  if (sdk < 5) {
    remove(ctx, ['registerDashboardWidget', 'registerLocalEndpoints', 'getLocalEndpoints']);
    return;
  }
  const allowed = new Set(Array.isArray(access.permissions) ? access.permissions : []);
  for (const permission of Object.keys(grants) as PluginPermission[]) {
    if (!allowed.has(permission)) remove(ctx, grants[permission]);
  }
  if (sdk >= 6) {
    const read = allowed.has('storage:read');
    const write = allowed.has('storage:write');
    if (!read && !write) remove(ctx, ['storage']);
    else if (!read) remove(ctx.storage, ['get', 'list']);
    else if (!write) remove(ctx.storage, ['set', 'delete']);
  }
}
