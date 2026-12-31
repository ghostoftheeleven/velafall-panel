import type { ProtocolProvider, PluginMenuItem, DashboardWidgetTone, DashboardWidgetOutput, DashboardWidgetDefinition, PluginRuntimeServiceDefinition, PluginHealthReport } from './sdk.js';

export const MAX_PLUGIN_MENU_ITEMS = 16;

export function normalizeProtocolName(protocol: string): string {
  return typeof protocol === 'string' ? protocol.trim().toLowerCase() : '';
}

export function validProtocolProvider(provider: ProtocolProvider | null): provider is ProtocolProvider {
  return Boolean(provider && typeof provider.getDeployScript === 'function');
}

export function normalizePluginMenuItems(items: PluginMenuItem[]): PluginMenuItem[] {
  if (!Array.isArray(items)) return [];
  const result = new Map<string, PluginMenuItem>();
  const validId = /^[a-z0-9][a-z0-9._-]{0,31}$/;
  for (const raw of items.slice(0, MAX_PLUGIN_MENU_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
    const parent = typeof raw.parent === 'string' ? raw.parent.trim().toLowerCase() : '';
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 64) : '';
    if (!validId.test(id) || !label) continue;
    const icon = typeof raw.icon === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/i.test(raw.icon.trim())
      ? raw.icon.trim().slice(0, 32)
      : '';
    result.set(id, { id, label, icon, guestAllowed: raw.guestAllowed === true, ...(validId.test(parent) ? { parent } : {}) });
  }
  return [...result.values()];
}

const DASHBOARD_WIDGET_TONES: ReadonlySet<string> = new Set(['ok', 'warn', 'bad', 'info']);
export function normalizeDashboardWidget(raw: unknown): DashboardWidgetDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const widget = raw as Record<string, unknown>;
  const id = typeof widget.id === 'string' ? widget.id.trim() : '';
  const title = typeof widget.title === 'string' ? widget.title.trim().slice(0, 80) : '';
  if (!id || id.length > 64 || !title || typeof widget.load !== 'function') return null;
  return { id, title, load: widget.load as DashboardWidgetDefinition['load'] };
}

const PLUGIN_SERVICE_STATUSES: ReadonlySet<string> = new Set(['running', 'stopped', 'degraded', 'unknown']);
const PLUGIN_SERVICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeDeclaredService(raw: unknown): PluginRuntimeServiceDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const service = raw as Record<string, unknown>;
  const id = typeof service.id === 'string' ? service.id.trim() : '';
  const name = typeof service.name === 'string' ? service.name.trim().slice(0, 80) : '';
  if (!PLUGIN_SERVICE_ID_RE.test(id) || !name) return null;
  if (typeof service.status !== 'string' || !PLUGIN_SERVICE_STATUSES.has(service.status)) return null;
  const serverId = service.serverId === undefined || service.serverId === null
    ? null
    : Number.isInteger(service.serverId) && Number(service.serverId) > 0
      ? Number(service.serverId)
      : undefined;
  if (serverId === undefined) return null;
  const version = typeof service.version === 'string' && service.version.trim()
    ? service.version.trim().slice(0, 64)
    : null;
  const detail = typeof service.detail === 'string' && service.detail.trim()
    ? service.detail.trim().slice(0, 240)
    : null;
  return {
    id,
    name,
    serverId,
    status: service.status as PluginRuntimeServiceDefinition['status'],
    version,
    detail,
    ...(typeof service.observedAt === 'string' && Number.isFinite(Date.parse(service.observedAt)) &&
      Date.parse(service.observedAt) <= Date.now() + 60_000
      ? { observedAt: new Date(service.observedAt).toISOString() } : {}),
    ...(Number.isInteger(service.staleAfterSeconds) && Number(service.staleAfterSeconds) >= 1 &&
      Number(service.staleAfterSeconds) <= 86400 ? { staleAfterSeconds: Number(service.staleAfterSeconds) } : {}),
  };
}

const PLUGIN_HEALTH_STATUSES: ReadonlySet<string> = new Set(['ok', 'warn', 'bad']);

export function normalizeHealthReport(raw: unknown): PluginHealthReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const report = raw as Record<string, unknown>;
  if (typeof report.status !== 'string' || !PLUGIN_HEALTH_STATUSES.has(report.status)) return null;
  const result: PluginHealthReport = { status: report.status as PluginHealthReport['status'] };
  if (typeof report.message === 'string' && report.message.trim()) result.message = report.message.trim().slice(0, 300);
  if (report.details && typeof report.details === 'object' && !Array.isArray(report.details)) {
    const details: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(report.details as Record<string, unknown>).slice(0, 32)) {
      if (!key || key.length > 64) continue;
      if (typeof value === 'string') details[key] = value.slice(0, 240);
      else if (typeof value === 'number' && Number.isFinite(value)) details[key] = value;
      else if (typeof value === 'boolean') details[key] = value;
    }
    result.details = details;
  }
  return result;
}

export function validDashboardWidgetOutput(raw: unknown): DashboardWidgetOutput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const output = raw as Record<string, unknown>;
  if (typeof output.value !== 'string' || typeof output.detail !== 'string' || typeof output.tone !== 'string') return null;
  if (!DASHBOARD_WIDGET_TONES.has(output.tone)) return null;
  return {
    value: output.value.trim().slice(0, 120),
    detail: output.detail.trim().slice(0, 240),
    tone: output.tone as DashboardWidgetTone,
  };
}
