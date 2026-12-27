import crypto from 'node:crypto';
import { type DockerInputSpec } from './official-catalog.js';
import { ENV_KEY_RE } from '../services/plugin-manifest.js';
import { HttpError } from '../utils/http.js';
import { decryptSecret, encryptSecret } from '../services/secrets.service.js';

export function renderTemplate(template: string, vars: { host: string; port: string; env: Record<string, string> }): string {
  return template
    .replaceAll('{{host}}', vars.host)
    .replaceAll('{{port}}', vars.port)
    .replace(/\{\{env\.([A-Z0-9_]+)\}\}/g, (_, key: string) => vars.env[key] ?? '');
}

function inputValueText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Значение текстового параметра должно быть строкой');
  if (value.length > 512) throw new HttpError(400, 'Значение параметра слишком длинное (максимум 512 символов)');
  return value;
}

function inputValueNumber(spec: DockerInputSpec, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(numeric)) throw new HttpError(400, `Параметр «${spec.label}» должен быть числом`);
  if ((spec.min !== undefined && numeric < spec.min) || (spec.max !== undefined && numeric > spec.max)) {
    const range = spec.min !== undefined && spec.max !== undefined ? `от ${spec.min} до ${spec.max}` : spec.min !== undefined ? `не меньше ${spec.min}` : `не больше ${spec.max}`;
    throw new HttpError(400, `Параметр «${spec.label}» должен быть ${range}`);
  }
  return String(numeric);
}

function inputValueBoolean(value: unknown): string {
  if (value === undefined || value === null || value === '') return '0';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(clean)) return '1';
    if (['0', 'false', 'no', 'off'].includes(clean)) return '0';
  }
  throw new HttpError(400, 'Значение параметра boolean должно быть true или false');
}

export function normalizeDockerInputValues(
  specInputs: DockerInputSpec[] | undefined,
  rawInputs: unknown,
  previousInputs?: Record<string, string>,
): Record<string, string> {
  if (rawInputs !== undefined && (!rawInputs || typeof rawInputs !== 'object' || Array.isArray(rawInputs))) {
    throw new HttpError(400, 'Поле inputs должно быть объектом');
  }
  const rawObject = (rawInputs ?? {}) as Record<string, unknown>;
  const specs = specInputs ?? [];
  const declared = new Set(specs.map((item) => item.key));
  for (const key of Object.keys(rawObject)) {
    if (!declared.has(key)) throw new HttpError(400, `Неизвестный параметр плагина: ${key}`);
  }
  const normalized: Record<string, string> = {};
  for (const spec of specs) {
    const hasRaw = Object.prototype.hasOwnProperty.call(rawObject, spec.key);
    const hasPrevious = Boolean(previousInputs && Object.prototype.hasOwnProperty.call(previousInputs, spec.key));
    const rawValue = hasRaw ? rawObject[spec.key] : hasPrevious ? previousInputs![spec.key] : spec.default;
    let value: string;
    if (spec.type === 'number') value = inputValueNumber(spec, rawValue);
    else if (spec.type === 'boolean') value = inputValueBoolean(rawValue);
    else value = inputValueText(rawValue);
    if (spec.required && value === '') throw new HttpError(400, `Заполните обязательный параметр «${spec.label}»`);
    normalized[spec.key] = value;
  }
  return normalized;
}

export function resolveEnv(
  specEnv: Record<string, string> | undefined,
  host: string,
  port: string,
  previousEnv?: Record<string, string>,
  inputs: Record<string, string> = {},
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(specEnv ?? {})) {
    // Секреты не перевыпускаются при переустановке: токены в уже выданных ссылках продолжают работать
    if (previousEnv && previousEnv[key] !== undefined && /\{\{secret:\d+\}\}/.test(rawVal)) {
      resolved[key] = previousEnv[key];
      continue;
    }
    let val = rawVal.replaceAll('{{host}}', host).replaceAll('{{port}}', port);
    val = val.replace(/\{\{input\.([A-Z0-9_]+)\}\}/g, (_, inputKey: string) => inputs[inputKey] ?? '');
    val = val.replace(/\{\{secret:(\d+)\}\}/g, (_, lenStr: string) => {
      const len = Math.min(64, Math.max(8, Number.parseInt(lenStr, 10) || 16));
      return crypto.randomBytes(len).toString('hex').slice(0, len);
    });
    resolved[key] = val;
  }
  // Одноимённый input управляет env-ключом целиком; посторонние input без шаблона в контейнер не попадают
  for (const [key, value] of Object.entries(inputs)) {
    if (Object.prototype.hasOwnProperty.call(resolved, key)) resolved[key] = value;
  }
  return resolved;
}

export interface StoredInstanceConfig {
  env: Record<string, string>;
  inputs: Record<string, string>;
}

function copyStringMap(target: Record<string, string>, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (ENV_KEY_RE.test(key) && typeof value === 'string') target[key] = value;
  }
}

function decryptConfigValue(value: string): string {
  if (!value) return '';
  try {
    return decryptSecret(value) ?? '';
  } catch {
    return '';
  }
}

function copyEncryptedMap(target: Record<string, string>, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (ENV_KEY_RE.test(key) && typeof value === 'string') target[key] = decryptConfigValue(value);
  }
}

function encryptConfigMap(values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    result[key] = value === '' ? '' : encryptSecret(value) ?? '';
  }
  return result;
}

export function readInstanceConfig(configJson: string): StoredInstanceConfig {
  const result: StoredInstanceConfig = { env: {}, inputs: {} };
  try {
    const parsed = JSON.parse(configJson) as Record<string, unknown>;
    // env/inputs без суффикса — совместимость с установками до SDK v4
    copyStringMap(result.env, parsed.env);
    copyStringMap(result.inputs, parsed.inputs);
    copyEncryptedMap(result.env, parsed.env_enc);
    copyEncryptedMap(result.inputs, parsed.inputs_enc);
  } catch {
    // повреждённый config_json трактуется как пустой; при следующей установке он будет перезаписан
  }
  return result;
}

export function writeInstanceConfig(config: StoredInstanceConfig): string {
  return JSON.stringify({
    env_enc: encryptConfigMap(config.env),
    inputs_enc: encryptConfigMap(config.inputs),
  });
}
