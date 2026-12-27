import { AgentJobs } from './agent-jobs.js';
import { cancelControls, enqueueControl, windowsJobHistory, windowsJobs } from './agent-controls.js';
import { db } from '../db/index.js';
import { HttpError } from '../utils/http.js';

// Accept only aggregate security indicators. Never retain event messages, names or addresses.
export function windowsSnapshot(input: unknown, requested: boolean) {
  const invalid = new HttpError(400, 'Некорректный отчёт Sirena');
  if (input === undefined) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid;
  const report = input as Record<string, unknown>;
  if (typeof report.enabled !== 'boolean') throw invalid;
  if (!requested || !report.enabled) return { enabled: false };
  function indicator(value: unknown) {
    if (value !== null && typeof value !== 'boolean') throw invalid;
    return value;
  }
  function count(value: unknown) {
    if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) throw invalid;
    return value;
  }
  const sampledAt = count(report.sampledAt);
  if (!sampledAt || sampledAt > Date.now() + 300_000 || report.windowMinutes !== 15) throw invalid;
  const extra: Record<string,boolean|number|null> = {};
  if (typeof report.response === 'boolean') {
    extra.response = report.response;
    for (const key of ['tamperProtection','uac','secureBoot','nla']) extra[key] = indicator(report[key] ?? null);
    for (const key of ['signatureAgeDays','lastQuickScanDays','lastFullScanDays','lockouts','logClears']) {
      const value = count(report[key] ?? null);
      extra[key] = value !== null && value > 36500 ? null : value;
    }
  }
  return {
    ...extra,
    enabled: true, sampledAt, windowMinutes: 15,
    firewall: indicator(report.firewall), defender: indicator(report.defender), rdp: indicator(report.rdp),
    failedLogons: count(report.failedLogons), threats: count(report.threats),
  };
}

export function sirenaInstalled(version?: string) {
  const row = db.prepare("SELECT version FROM installed_plugins WHERE id='sirena' AND repo_id='official' AND enabled=1").get();
  return !!row && (!version || row.version === version);
}

export function windowsActions(pluginId: string, version?: string) {
  const check = () => {
    if (pluginId !== 'sirena' || !version || !sirenaInstalled(version)) throw new HttpError(403, 'Требуется официальный плагин Sirena');
  };
  return {
    windowsJobs(hostId: number) {
      check();
      if (!Number.isSafeInteger(hostId)) throw new HttpError(400,'Проверьте хост');
      return windowsJobs(hostId);
    },
    enqueueWindows(hostId: number, action: string) {
      check();
      if (action === 'update') throw new HttpError(400,'Неизвестное действие Sirena');
      return enqueueControl(hostId,action);
    },
    windowsHosts(includeJobs = false) {
      check();
      const rows = db.prepare(`SELECT id,name,hostname,last_seen,interval_seconds,sirena_enabled,sirena_snapshot FROM hosts
        WHERE kind='agent' AND revoked_at IS NULL AND json_extract(metrics_json,'$.platform')='windows' ORDER BY id`)
        .all();
      const jobs = includeJobs ? windowsJobHistory(rows.map(row => Number(row.id))) : undefined;
      return rows.map(row => ({
        ...(jobs && { jobs: jobs.get(Number(row.id)) ?? [] }),
        id: row.id, name: row.name, hostname: row.hostname, lastSeen: row.last_seen,
        online: Date.now() - Date.parse(String(row.last_seen)) < 1000 * (10 + 3 * Number(row.interval_seconds)),
        enabled: !!row.sirena_enabled,
        sirena: row.sirena_snapshot ? JSON.parse(String(row.sirena_snapshot)) : null,
      }));
    },
    setWindowsEnabled(hostId: number, enabled: boolean) {
      check();
      if (!Number.isSafeInteger(hostId) || typeof enabled !== 'boolean') throw new HttpError(400, 'Проверьте параметры Sirena');
      const result = db.prepare(`UPDATE hosts SET sirena_enabled=?,
        sirena_snapshot=CASE WHEN ?=0 THEN '{"enabled":false}' ELSE sirena_snapshot END
        WHERE id=? AND kind='agent' AND revoked_at IS NULL AND sirena_snapshot IS NOT NULL
        AND json_extract(metrics_json,'$.platform')='windows'`).run(Number(enabled), Number(enabled), hostId);
      if (result.changes) AgentJobs.wake(hostId);
      if (result.changes && !enabled) cancelControls(hostId,true);
      if (!result.changes) throw new HttpError(409, 'Обновите Windows-агент с поддержкой Sirena и дождитесь связи');
    },
  };
}
