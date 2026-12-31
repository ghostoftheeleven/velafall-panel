import {
  PLUGIN_PERMISSIONS, SDK6_PERMISSIONS,
  type DockerInputSpec,
  type DockerServiceSpec,
  type PluginCatalogDocument,
  type PluginCategory,
  type PluginChangelogEntry,
  type PluginKind,
  type PluginManifest,
  type PluginPermission,
  type PluginModuleSpec,
  type PluginRuntimeSpec,
  type PluginDeclaredService,
  type PluginSettingField,
} from '../plugins/official-catalog.js';
import { HttpError } from '../utils/http.js';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const VERSION_RE = /^\d+\.\d+\.\d+([-.][a-zA-Z0-9.]+)?$/;
const DOCKER_IMAGE_RE = /^[a-z0-9][a-z0-9._/:@-]{1,180}$/i;
export const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}:\/[a-zA-Z0-9._/-]{1,120}$/;
const MEMORY_LIMIT_RE = /^\d+[kmg]$/i;
const CPUS_RE = /^\d+(\.\d+)?$/;
const CAP_DROP_RE = /^[A-Z_]{2,32}$/;
const CATEGORIES: ReadonlySet<string> = new Set(['vpn', 'service', 'network', 'utility']);
const KINDS: ReadonlySet<string> = new Set(['builtin', 'docker-service', 'runtime']);
const KNOWN_PERMISSIONS: ReadonlySet<string> = new Set(PLUGIN_PERMISSIONS);
const SDK6_ONLY_PERMISSIONS: ReadonlySet<string> = new Set(SDK6_PERMISSIONS);
interface PluginVersionParts {
  core: [number, number, number];
  prerelease: string[];
}

function parsePluginVersion(version: string): PluginVersionParts | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-.]([a-zA-Z0-9.]+))?$/.exec(version);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

function compareNumericIdentifier(a: string, b: string): number {
  const na = a.replace(/^0+/, '') || '0';
  const nb = b.replace(/^0+/, '') || '0';
  if (na.length !== nb.length) return na.length - nb.length;
  return na === nb ? 0 : na > nb ? 1 : -1;
}

function comparePrerelease(a: string[], b: string[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] as string | undefined;
    const right = b[i] as string | undefined;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = compareNumericIdentifier(left, right);
      if (diff !== 0) return diff;
      continue;
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return left > right ? 1 : -1;
  }
  return 0;
}

export function compareVersions(a: string, b: string): number {
  const pa = parsePluginVersion(a);
  const pb = parsePluginVersion(b);
  if (!pa || !pb) return a === b ? 0 : a > b ? 1 : -1;
  for (let i = 0; i < 3; i++) {
    const diff = pa.core[i] - pb.core[i];
    if (diff !== 0) return diff;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function validateDockerInputs(raw: unknown): DockerInputSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) {
    throw new HttpError(400, 'Поле docker.inputs должно быть массивом (до 16 полей)');
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, 'Некорректный элемент docker.inputs');
    const input = item as Record<string, unknown>;
    const key = typeof input.key === 'string' ? input.key : '';
    if (!ENV_KEY_RE.test(key)) throw new HttpError(400, `Некорректный ключ параметра docker.inputs: ${key || '(пустой)'}`);
    if (seen.has(key)) throw new HttpError(400, `Дублирующийся ключ параметра docker.inputs: ${key}`);
    seen.add(key);
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > 80) throw new HttpError(400, `У параметра ${key} должна быть подпись до 80 символов`);
    const type = input.type;
    if (type !== 'text' && type !== 'number' && type !== 'password' && type !== 'boolean') {
      throw new HttpError(400, `Неизвестный тип параметра ${key}`);
    }
    if (input.default !== undefined && (typeof input.default !== 'string' || input.default.length > 512)) {
      throw new HttpError(400, `Некорректное значение по умолчанию параметра ${key}`);
    }
    if (input.placeholder !== undefined && (typeof input.placeholder !== 'string' || input.placeholder.length > 128)) {
      throw new HttpError(400, `Некорректный placeholder параметра ${key}`);
    }
    if (input.required !== undefined && typeof input.required !== 'boolean') {
      throw new HttpError(400, `required параметра ${key} должен быть boolean`);
    }
    const hasMin = input.min !== undefined;
    const hasMax = input.max !== undefined;
    if ((hasMin || hasMax) && type !== 'number') throw new HttpError(400, `min/max допустимы только для числового параметра (${key})`);
    const min = hasMin ? Number(input.min) : undefined;
    const max = hasMax ? Number(input.max) : undefined;
    if ((hasMin && !Number.isFinite(min)) || (hasMax && !Number.isFinite(max))) {
      throw new HttpError(400, `min/max параметра ${key} должны быть числами`);
    }
    if (min !== undefined && max !== undefined && min > max) {
      throw new HttpError(400, `min больше max у параметра ${key}`);
    }
    return {
      key,
      label,
      type,
      default: input.default as string | undefined,
      placeholder: input.placeholder as string | undefined,
      required: input.required === true ? true : undefined,
      min,
      max,
    };
  });
}

function validateDockerSpec(raw: unknown, allowHostNetwork = false): DockerServiceSpec {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Для docker-service плагина обязателен блок docker');
  const d = raw as Record<string, unknown>;
  if (typeof d.image !== 'string' || !DOCKER_IMAGE_RE.test(d.image.trim())) {
    throw new HttpError(400, 'Некорректное имя Docker-образа в манифесте плагина');
  }
  const ports = Array.isArray(d.ports)
    ? d.ports.map((p) => {
        if (!p || typeof p !== 'object') throw new HttpError(400, 'Некорректное описание порта');
        const po = p as Record<string, unknown>;
        const host = Number(po.host);
        const container = Number(po.container);
        const protocol = po.protocol === undefined ? 'tcp' : po.protocol;
        if (!Number.isInteger(host) || host < 1 || host > 65535 || !Number.isInteger(container) || container < 1 || container > 65535) {
          throw new HttpError(400, 'Порты плагина должны быть в диапазоне 1–65535');
        }
        if (protocol !== 'tcp' && protocol !== 'udp') {
          throw new HttpError(400, 'Протокол порта должен быть tcp или udp');
        }
        return { host, container, protocol: protocol as 'tcp' | 'udp' };
      })
    : undefined;

  let env: Record<string, string> | undefined;
  if (d.env !== undefined) {
    if (!d.env || typeof d.env !== 'object' || Array.isArray(d.env)) {
      throw new HttpError(400, 'Поле docker.env должно быть объектом');
    }
    env = {};
    for (const [k, v] of Object.entries(d.env as Record<string, unknown>)) {
      if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 512) {
        throw new HttpError(400, `Некорректная переменная окружения ${k}`);
      }
      env[k] = v;
    }
  }

  let volumes: string[] | undefined;
  if (d.volumes !== undefined) {
    if (!Array.isArray(d.volumes)) throw new HttpError(400, 'Поле docker.volumes должно быть массивом');
    volumes = d.volumes.map((v) => {
      if (typeof v !== 'string' || !VOLUME_RE.test(v)) {
        throw new HttpError(400, `Некорректный том Docker: ${String(v)} (ожидается имя_тома:/путь)`);
      }
      return v;
    });
  }

  const network_mode = d.network_mode === undefined ? 'bridge' : d.network_mode;
  if (network_mode !== 'bridge' && network_mode !== 'host') {
    throw new HttpError(400, 'docker.network_mode должен быть bridge или host');
  }
  if (network_mode === 'host' && !allowHostNetwork) {
    throw new HttpError(400, 'Режим docker.network_mode: "host" запрещён для сторонних репозиториев');
  }

  const command = Array.isArray(d.command)
    ? d.command.map((arg) => {
        if (typeof arg !== 'string' || arg.length > 256) throw new HttpError(400, 'Некорректный аргумент docker.command');
        return arg;
      })
    : undefined;

  const output = Array.isArray(d.output)
    ? d.output.map((item) => {
        if (!item || typeof item !== 'object') throw new HttpError(400, 'Некорректный элемент docker.output');
        const o = item as Record<string, unknown>;
        if (typeof o.label !== 'string' || !o.label.trim() || typeof o.value !== 'string' || !o.value.trim()) {
          throw new HttpError(400, 'docker.output требует непустые label и value');
        }
        return { label: o.label.trim().slice(0, 64), value: o.value.trim().slice(0, 512) };
      })
    : undefined;

  const script_url = d.script_url !== undefined ? validateRepoUrl(d.script_url) : undefined;
  let script_sha256: string | undefined;
  if (d.script_sha256 !== undefined) {
    if (typeof d.script_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(d.script_sha256)) {
      throw new HttpError(400, 'docker.script_sha256 должен быть SHA-256 в hex (64 символа)');
    }
    script_sha256 = d.script_sha256.toLowerCase();
  }
  const read_only = d.read_only === true ? true : undefined;
  const inputs = validateDockerInputs(d.inputs);

  let memory_limit: string | undefined;
  if (d.memory_limit !== undefined) {
    if (typeof d.memory_limit !== 'string' || !MEMORY_LIMIT_RE.test(d.memory_limit.trim())) {
      throw new HttpError(400, 'docker.memory_limit должен иметь формат 128m, 512k или 2g');
    }
    memory_limit = d.memory_limit.trim().toLowerCase();
  }

  let cpus: string | undefined;
  if (d.cpus !== undefined) {
    if (typeof d.cpus !== 'string' || !CPUS_RE.test(d.cpus.trim())) {
      throw new HttpError(400, 'docker.cpus должен быть числом от 0.1 до 32');
    }
    const cpuValue = Number(d.cpus.trim());
    if (!Number.isFinite(cpuValue) || cpuValue < 0.1 || cpuValue > 32) {
      throw new HttpError(400, 'docker.cpus должен быть в диапазоне 0.1–32');
    }
    cpus = d.cpus.trim();
  }

  let cap_drop: string[] | undefined;
  if (d.cap_drop !== undefined) {
    if (!Array.isArray(d.cap_drop) || d.cap_drop.length > 16) {
      throw new HttpError(400, 'docker.cap_drop должен быть массивом (до 16 capabilities)');
    }
    const seenCaps = new Set<string>();
    cap_drop = d.cap_drop.map((cap) => {
      if (typeof cap !== 'string' || !CAP_DROP_RE.test(cap)) {
        throw new HttpError(400, `Некорректная capability в docker.cap_drop: ${String(cap)}`);
      }
      if (seenCaps.has(cap)) throw new HttpError(400, `Дублирующаяся capability в docker.cap_drop: ${cap}`);
      seenCaps.add(cap);
      return cap;
    });
  }

  return { image: d.image.trim(), ports, env, volumes, network_mode, command, script_url, script_sha256, read_only, inputs, memory_limit, cpus, cap_drop, output };
}

function validateSdk5Permissions(raw: unknown, pluginId: string, sdkVersion: number): PluginPermission[] {
  if (raw === undefined) {
    throw new HttpError(400, `Runtime-плагин ${pluginId} на Plugin SDK v${sdkVersion} должен объявить permissions (можно пустой массив)`);
  }
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `Поле permissions плагина ${pluginId} должно быть массивом строк`);
  }
  const seen = new Set<string>();
  const result: PluginPermission[] = [];
  for (const permission of raw) {
    if (typeof permission !== 'string' || permission.length === 0) {
      throw new HttpError(400, `Элементы permissions плагина ${pluginId} должны быть непустыми строками`);
    }
    if (!KNOWN_PERMISSIONS.has(permission)) {
      throw new HttpError(400, `Неизвестное разрешение плагина ${pluginId}: ${permission}`);
    }
    if (sdkVersion < 6 && SDK6_ONLY_PERMISSIONS.has(permission)) {
      throw new HttpError(400, `Разрешение ${permission} плагина ${pluginId} требует Plugin SDK v6`);
    }
    if (seen.has(permission)) {
      throw new HttpError(400, `Дублирующееся разрешение плагина ${pluginId}: ${permission}`);
    }
    seen.add(permission);
    result.push(permission as PluginPermission);
  }
  return result;
}

function validateDependencies(raw: unknown, pluginId: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) {
    throw new HttpError(400, `Поле dependencies плагина ${pluginId} должно быть массивом (до 16 идентификаторов)`);
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (typeof item !== 'string' || !PLUGIN_ID_RE.test(item)) {
      throw new HttpError(400, `Некорректная зависимость плагина ${pluginId}: ${String(item)}`);
    }
    if (item === pluginId) {
      throw new HttpError(400, `Плагин ${pluginId} не может зависеть сам от себя`);
    }
    if (seen.has(item)) {
      throw new HttpError(400, `Дублирующаяся зависимость плагина ${pluginId}: ${item}`);
    }
    seen.add(item);
    return item;
  });
}

const SETTING_FIELD_TYPES: ReadonlySet<string> = new Set(['text', 'number', 'boolean', 'select', 'password']);
const SERVICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function validateSettingsSchema(raw: unknown, pluginId: string): PluginSettingField[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new HttpError(400, `Поле settings_schema плагина ${pluginId} должно быть массивом (до 32 полей)`);
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `Некорректное поле settings_schema плагина ${pluginId}`);
    }
    const field = item as Record<string, unknown>;
    const key = typeof field.key === 'string' ? field.key.trim() : '';
    if (!key || key.length > 64) {
      throw new HttpError(400, `Некорректный ключ настройки плагина ${pluginId}`);
    }
    if (seen.has(key)) {
      throw new HttpError(400, `Дублирующийся ключ настройки плагина ${pluginId}: ${key}`);
    }
    seen.add(key);
    const label = typeof field.label === 'string' ? field.label.trim() : '';
    if (!label || label.length > 80) {
      throw new HttpError(400, `У настройки ${key} плагина ${pluginId} должна быть подпись до 80 символов`);
    }
    if (typeof field.type !== 'string' || !SETTING_FIELD_TYPES.has(field.type)) {
      throw new HttpError(400, `Неизвестный тип настройки ${key} плагина ${pluginId}`);
    }
    const type = field.type as PluginSettingField['type'];
    if (field.required !== undefined && typeof field.required !== 'boolean') {
      throw new HttpError(400, `required настройки ${key} плагина ${pluginId} должен быть boolean`);
    }
    if (field.description !== undefined && (typeof field.description !== 'string' || field.description.length > 300)) {
      throw new HttpError(400, `Некорректное описание настройки ${key} плагина ${pluginId}`);
    }
    if (field.default !== undefined) {
      const validDefault =
        (type === 'number' && typeof field.default === 'number' && Number.isFinite(field.default)) ||
        (type === 'boolean' && typeof field.default === 'boolean') ||
        ((type === 'text' || type === 'password' || type === 'select') && typeof field.default === 'string' && field.default.length <= 512);
      if (!validDefault) {
        throw new HttpError(400, `Значение по умолчанию настройки ${key} плагина ${pluginId} не соответствует типу`);
      }
    }
    let options: string[] | undefined;
    if (field.options !== undefined) {
      if (type !== 'select' || !Array.isArray(field.options) || field.options.length === 0 || field.options.length > 32) {
        throw new HttpError(400, `Некорректные options настройки ${key} плагина ${pluginId}`);
      }
      options = field.options.map((option) => {
        if (typeof option !== 'string' || !option.trim() || option.length > 128) {
          throw new HttpError(400, `Некорректный вариант настройки ${key} плагина ${pluginId}`);
        }
        return option.trim();
      });
    }
    return {
      key,
      label,
      type,
      default: field.default as string | number | boolean | undefined,
      options,
      required: field.required === true ? true : undefined,
      description: typeof field.description === 'string' ? field.description.trim().slice(0, 300) : undefined,
    };
  });
}

function validateDeclaredServices(raw: unknown, pluginId: string): PluginDeclaredService[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) {
    throw new HttpError(400, `Поле services плагина ${pluginId} должно быть массивом (до 16 сервисов)`);
  }
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `Некорректное описание сервиса плагина ${pluginId}`);
    }
    const service = item as Record<string, unknown>;
    const id = typeof service.id === 'string' ? service.id.trim() : '';
    if (!SERVICE_ID_RE.test(id)) {
      throw new HttpError(400, `Некорректный идентификатор сервиса плагина ${pluginId}: ${id || '(пустой)'}`);
    }
    if (seen.has(id)) {
      throw new HttpError(400, `Дублирующийся сервис плагина ${pluginId}: ${id}`);
    }
    seen.add(id);
    const name = typeof service.name === 'string' ? service.name.trim() : '';
    if (!name || name.length > 80) {
      throw new HttpError(400, `У сервиса ${id} плагина ${pluginId} должно быть название до 80 символов`);
    }
    const kind = typeof service.kind === 'string' ? service.kind.trim() : '';
    if (!kind || kind.length > 64) {
      throw new HttpError(400, `У сервиса ${id} плагина ${pluginId} должен быть тип до 64 символов`);
    }
    if (service.description !== undefined && (typeof service.description !== 'string' || service.description.length > 300)) {
      throw new HttpError(400, `Некорректное описание сервиса ${id} плагина ${pluginId}`);
    }
    return {
      id,
      name,
      kind,
      description: typeof service.description === 'string' ? service.description.trim().slice(0, 300) : undefined,
    };
  });
}

export function parseSdkVersion(value: unknown, pluginId: string): number | undefined {
  if (value === undefined) return;
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1 || version > 100) {
    throw new HttpError(400, `Некорректное поле sdk_version у плагина ${pluginId}`);
  }
  return version;
}

export function validateModuleSpec(input: unknown): PluginModuleSpec {
  const spec = input as Record<string, unknown> | null;
  const invalid = new HttpError(400, 'Проверьте версию, источник и контрольные суммы общего модуля');
  if (!spec || spec.abi !== 1 || typeof spec.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(spec.id) ||
      typeof spec.version !== 'string' || !VERSION_RE.test(spec.version)) throw invalid;
  const pair: PluginModuleSpec = { id: spec.id, version: spec.version, abi: 1,
    server_url: '', server_sha256: '', client_url: '', client_sha256: '' };
  let commit = '';
  for (const part of ['server','client'] as const) {
    const url = spec[`${part}_url`];
    const hash = spec[`${part}_sha256`];
    if (typeof url !== 'string' || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw invalid;
    const prefix = 'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/';
    const ref = url.slice(prefix.length, prefix.length + 40);
    if (!/^[a-f0-9]{40}$/.test(ref) || (commit && commit !== ref) ||
      url !== prefix + ref + '/shared/modules/' + spec.id + '/' + part + '.mjs') throw invalid;
    commit = ref;
    pair[`${part}_url`] = url;
    pair[`${part}_sha256`] = hash;
  }
  return pair;
}

export function validateManifest(raw: unknown, allowBuiltin = false): PluginManifest {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Некорректный манифест плагина');
  const m = raw as Record<string, unknown>;

  if (typeof m.id !== 'string' || !PLUGIN_ID_RE.test(m.id)) {
    throw new HttpError(400, `Некорректный идентификатор плагина: ${String(m.id)}`);
  }
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.trim().length > 80) {
    throw new HttpError(400, `У плагина ${m.id} должно быть название (до 80 символов)`);
  }
  if (typeof m.short_description !== 'string' || !m.short_description.trim() || m.short_description.trim().length > 200) {
    throw new HttpError(400, `У плагина ${m.id} должно быть краткое описание`);
  }
  const description = typeof m.description === 'string' && m.description.trim()
    ? m.description.trim().slice(0, 4000)
    : m.short_description.trim();
  const author = typeof m.author === 'string' && m.author.trim() ? m.author.trim().slice(0, 80) : 'Сторонний автор';
  if (typeof m.category !== 'string' || !CATEGORIES.has(m.category)) {
    throw new HttpError(400, `Неизвестная категория плагина ${m.id}`);
  }
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) {
    throw new HttpError(400, `Некорректная версия плагина ${m.id}: ${String(m.version)}`);
  }
  if (typeof m.kind !== 'string' || !KINDS.has(m.kind)) {
    throw new HttpError(400, `Неизвестный тип плагина ${m.id}`);
  }
  if ((m.kind === 'builtin' || m.kind === 'runtime') && !allowBuiltin) {
    throw new HttpError(400, `Сторонний репозиторий не может объявлять ${m.kind === 'runtime' ? 'runtime-плагин' : 'встроенный плагин'} (${m.id})`);
  }

  const changelog: PluginChangelogEntry[] = Array.isArray(m.changelog)
    ? m.changelog.slice(0, 50).map((entry) => {
        if (!entry || typeof entry !== 'object') throw new HttpError(400, `Некорректная запись changelog у ${m.id}`);
        const e = entry as Record<string, unknown>;
        if (typeof e.version !== 'string' || !VERSION_RE.test(e.version)) {
          throw new HttpError(400, `Некорректная версия в changelog у ${m.id}`);
        }
        const date = typeof e.date === 'string' ? e.date.slice(0, 32) : '';
        const changes = Array.isArray(e.changes)
          ? e.changes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim().slice(0, 300))
          : [];
        return { version: e.version, date, changes };
      })
    : [];

  const docker = m.kind === 'docker-service' ? validateDockerSpec(m.docker, allowBuiltin) : undefined;
  const sdk_version = parseSdkVersion(m.sdk_version, m.id);
  let min_panel_version: string | undefined;
  if (m.min_panel_version !== undefined) {
    if (typeof m.min_panel_version !== 'string' || !VERSION_RE.test(m.min_panel_version)) {
      throw new HttpError(400, `Некорректное поле min_panel_version у плагина ${m.id}`);
    }
    min_panel_version = m.min_panel_version;
  }
  const permissions = m.kind === 'runtime' && sdk_version !== undefined && sdk_version >= 5
    ? validateSdk5Permissions(m.permissions, m.id, sdk_version)
    : undefined;
  const dependencies = validateDependencies(m.dependencies, m.id);
  const settings_schema = validateSettingsSchema(m.settings_schema, m.id);
  const services = validateDeclaredServices(m.services, m.id);
  let runtime: PluginRuntimeSpec | undefined;
  if (m.runtime !== undefined) {
    if (!allowBuiltin) {
      throw new HttpError(400, `Сторонний репозиторий не может объявлять runtime-бандлы (${m.id})`);
    }
    if (!m.runtime || typeof m.runtime !== 'object') {
      throw new HttpError(400, `Некорректное поле runtime у плагина ${m.id}`);
    }
    const r = m.runtime as Record<string, unknown>;
    const shaRe = /^[0-9a-f]{64}$/i;
    const server_url = r.server_url !== undefined ? validateRepoUrl(r.server_url) : undefined;
    const server_sha256 = typeof r.server_sha256 === 'string' && shaRe.test(r.server_sha256) ? r.server_sha256.toLowerCase() : undefined;
    if (server_url && !server_sha256) throw new HttpError(400, `Для runtime.server_url у ${m.id} нужен SHA-256`);
    const client_url = r.client_url !== undefined ? validateRepoUrl(r.client_url) : undefined;
    const client_sha256 = typeof r.client_sha256 === 'string' && shaRe.test(r.client_sha256) ? r.client_sha256.toLowerCase() : undefined;
    if (client_url && !client_sha256) throw new HttpError(400, `Для runtime.client_url у ${m.id} нужен SHA-256`);
    if (server_url || client_url) runtime = { server_url, server_sha256, client_url, client_sha256 };
    if (r.module !== undefined) {
      if (!runtime?.server_url || !client_url || !permissions?.includes('protocols') || !permissions.includes('lifecycle') ||
          !permissions.includes('db') || !permissions.includes('ssh') || m.kind !== 'runtime') {
        throw new HttpError(400, 'Общий модуль доступен только официальному провайдеру с полным набором разрешений');
      }
      runtime.module = validateModuleSpec(r.module);
    }
    if (r.worker !== undefined) {
      const pin = r.worker as Record<string,unknown> | null;
      if (!runtime || !pin || pin.abi !== 1 || typeof pin.commit !== 'string' || !/^[0-9a-f]{40}$/.test(pin.commit) ||
          typeof pin.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
        throw new HttpError(400, 'Проверьте закрепление исполнителя');
      }
      runtime.worker = { abi: 1, commit: pin.commit, sha256: pin.sha256 };
    }
  }
  if (m.kind === 'runtime' && !runtime) {
    throw new HttpError(400, `Для runtime-плагина ${m.id} обязателен runtime.server_url или runtime.client_url`);
  }
  const provides = Array.isArray(m.provides)
    ? m.provides.filter((p): p is string => typeof p === 'string').slice(0, 16)
    : undefined;

  return {
    id: m.id,
    name: m.name.trim(),
    short_description: m.short_description.trim(),
    description,
    author,
    category: m.category as PluginCategory,
    version: m.version,
    kind: m.kind as PluginKind,
    provides,
    docker,
    runtime,
    sdk_version,
    permissions,
    dependencies,
    settings_schema,
    services,
    min_panel_version,
    changelog,
  };
}

export function validateCatalog(raw: unknown, allowBuiltin = false): PluginCatalogDocument {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Каталог должен быть JSON-объектом');
  const c = raw as Record<string, unknown>;
  if (c.schema_version !== 1) throw new HttpError(400, 'Поддерживается только schema_version: 1');
  if (typeof c.name !== 'string' || !c.name.trim() || c.name.trim().length > 100) {
    throw new HttpError(400, 'У каталога должно быть название');
  }
  const description = typeof c.description === 'string' ? c.description.trim().slice(0, 400) : '';
  if (!Array.isArray(c.plugins) || c.plugins.length > 200) {
    throw new HttpError(400, 'Поле plugins должно быть массивом (до 200 плагинов)');
  }
  const seen = new Set<string>();
  const plugins = c.plugins.map((item) => {
    const manifest = validateManifest(item, allowBuiltin);
    if (seen.has(manifest.id)) throw new HttpError(400, `Дублирующийся плагин в каталоге: ${manifest.id}`);
    seen.add(manifest.id);
    return manifest;
  });
  return { schema_version: 1, name: c.name.trim(), description, plugins };
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host)) {
    return host.split('.').every((part) => Number(part) <= 255);
  }
  return false;
}

export function validateRepoUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'Укажите URL каталога плагинов (catalog.json)');
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'Некорректный URL репозитория плагинов');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new HttpError(400, 'URL репозитория должен использовать https:// (http:// разрешён только для loopback-адресов)');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError(400, 'URL репозитория должен начинаться с https://');
  }
  return parsed.toString();
}
