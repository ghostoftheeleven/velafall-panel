import * as repositories from '../plugins/repositories.js';
import * as catalog from '../plugins/catalog.js';
import * as installation from '../plugins/installation.js';
import * as docker from '../plugins/docker.js';

export { validateCatalog, validateManifest } from './plugin-manifest.js';
export { runPluginExclusive } from './provision-queue.js';
export { CURRENT_PLUGIN_SDK_VERSION } from '../plugins/catalog.js';
export type { PluginRepoRow, PluginRepoInfo } from '../plugins/repositories.js';
export type { InstalledPluginRow } from '../plugins/installed.js';
export type { CatalogPluginItem } from '../plugins/catalog.js';
export type { PluginVersionHistoryItem } from '../plugins/installation.js';
export type { ServerPluginInstanceRow, ServerPluginInstanceInfo } from '../plugins/docker.js';

// Сохраняем точки входа HTTP API и внешних расширений. Модули не зависят от фасада.
export const PluginService = {
  fetchRemoteCatalog: repositories.fetchRemoteCatalog,
  listRepos: repositories.listRepos,
  addRepo: repositories.addRepo,
  syncRepo: repositories.syncRepo,
  syncOfficialQuietly: repositories.syncOfficialQuietly,
  deleteRepo: repositories.deleteRepo,
  checkRequirements: catalog.checkRequirements,
  getCatalog: catalog.getCatalog,
  getCatalogOverview: catalog.getCatalogOverview,
  getPlugin: catalog.getPlugin,
  getInstalledIds: catalog.getInstalledIds,
  isEnabled: catalog.isEnabled,
  ...installation,
  ...docker,
};
