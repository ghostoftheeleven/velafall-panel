import type { ClientModuleDescriptor } from '../types';
import { importModule } from './module-source';
import { api } from '../api';
import { profile } from '../features/core';
import { replaceGuide } from '../features/core/guide';
import { replaceViews } from '../features/core/views';

type Contribution = {
  api: Record<string, unknown>;
  profile: typeof profile;
  views: Parameters<typeof replaceViews>[0];
  guide: Parameters<typeof replaceGuide>[0];
};
type BrowserModule = { abi: number; imports: string[]; styles?: string; activate: (host: object, enabled: (id: string) => boolean) => Contribution };

let current: { key: string; apiKeys: string[]; style?: HTMLStyleElement } | undefined;

export function clearClientModule() {
  if (!current) return;
  for (const key of current.apiKeys) Reflect.deleteProperty(api, key);
  for (const key of Object.keys(profile)) Reflect.deleteProperty(profile, key);
  replaceViews({});
  replaceGuide([]);
  current.style?.remove();
  current = undefined;
}

/** One checked same-origin entry per revision. No inline JS, eval, or arbitrary catalog imports. */
export async function syncClientModule(descriptor: ClientModuleDescriptor | undefined, live: () => boolean) {
  if (!live()) return;
  if (!descriptor) {
    if (!current) return;
    clearClientModule();
    return 'cleared';
  }
  const { digest, owners } = descriptor;
  if (!/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(owners)) throw new Error('Проверьте описание модуля');
  const key = digest + ':' + owners.join(',');
  if (current?.key === key) return;
  const [entry, { moduleHost }] = await Promise.all([
    importModule(digest) as Promise<BrowserModule>,
    import('./module-host'),
  ]);
  if (!live()) return;
  if (entry.abi !== 1 || typeof entry.activate !== 'function' ||
      !entry.imports.every(name => Object.hasOwn(moduleHost, name))) throw new Error('Несовместимый модуль интерфейса');
  const enabled = new Set(owners);
  const next = entry.activate(moduleHost, id => enabled.has(id));
  if (!Array.isArray(next.guide) || !next.views || !next.profile) throw new Error('Проверьте интерфейс модуля');
  const apiKeys = Object.keys(next.api);
  if (apiKeys.some(name => name in api && !current?.apiKeys.includes(name))) {
    throw new Error('Модуль не может заменить метод панели');
  }
  const style = entry.styles ? document.createElement('style') : undefined;
  if (style) {
    // Module utilities must stay below the host's responsive variants. Unlayered
    // display rules such as .hidden would otherwise override lg:flex globally.
    style.dataset.pluginModule = digest;
    style.textContent = '@layer components.plugin-utilities {\n' + entry.styles + '\n}';
  }
  const extension = next.profile.extensionFor;
  const menu = next.profile.providerMenu;
  clearClientModule();
  Object.assign(api, next.api);
  Object.assign(profile, next.profile, {
    extensionFor: (id?: string) => id && enabled.has(id) ? extension?.(id) : undefined,
    providerMenu: (id: string) => enabled.has(id) ? menu?.(id) : undefined,
  });
  replaceViews(next.views);
  replaceGuide(next.guide);
  if (style) document.head.append(style);
  current = { key, apiKeys, style };
  return 'loaded';
}
