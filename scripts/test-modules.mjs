// The integration suite exercises the provider sources. No file is generated
// under src/, no provider is an npm dependency of the panel.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const panel = fileURLToPath(new URL('../', import.meta.url));
const json = name => JSON.parse(readFileSync(join(panel, name), 'utf8'));
const aliases = json('scripts/test-aliases.json');

export function pluginFixtures(area) {
  const sources = [process.env.VELAFALL_TEST_PLUGINS, join(panel,'catalog-source'),
    join(panel,'../Plugins'), join(panel,'../velafall-plugins')].find(dir => dir && existsSync(join(dir,'shared/vpn')));
  if (!sources) throw new Error('Для интеграционных тестов укажите VELAFALL_TEST_PLUGINS с путём к velafall-plugins');
  process.env.VELAFALL_TEST_PLUGINS = resolve(sources);
  const base = join(panel,area,'src');
  const locations = { vpn: 'shared/vpn', amneziawg:'plugins/amneziawg/panel', 'vless-reality':'plugins/vless-reality/panel' };
  const registry = new Map(), contents = new Map();
  const slash = file => file.split(sep).join('/');
  const asset = path => readFileSync(join(sources, path), 'utf8').replaceAll('\r\n','\n');
  const add = (file, read) => {
    const id = slash(join(base, file));
    registry.set(file.replace(/\.tsx?$/,''), id);
    contents.set(id, read);
  };
  for (const [tree, dir] of Object.entries(locations)) {
    const folder = dir + '/' + area + '/';
    for (const file of readdirSync(join(sources,folder), { recursive:true })) {
      if (/\.tsx?$/.test(file)) add('extensions/' + tree + '/' + slash(file), () => asset(folder + file));
    }
  }
  if (area === 'server') {
    add('extensions/workers.ts', () => 'export const workers = ' + JSON.stringify(json('server/src/features/worker-pins.json')));
    add('extensions/vpn/scripts.ts', () =>
      'export const BRIDGE_DEPLOY = '+JSON.stringify(asset('shared/vpn/scripts/deploy-bridge.sh'))+';\n' +
      'export const NODE_UPDATE = '+JSON.stringify(asset('plugins/amneziawg/panel/scripts/update-awg.sh'))+';');
  }
  return {
    name: 'integration-plugin-sources', enforce: 'pre',
    resolveId(input, importer) {
      if (area === 'client' && input === 'virtual:compiled-client') return '\0' + input;
      if (contents.has(input)) return input;
      if (input.startsWith('/src/extensions/')) return registry.get(input.slice(5).replace(/\.[jt]sx?$/,''));
      if (!importer || !input.startsWith('.')) return;
      const logical = slash(relative(base, resolve(dirname(importer),input))).replace(/\.[jt]sx?$/,'');
      const key = aliases[area][logical] ?? logical;
      return registry.get(key);
    },
    load(id) {
      if (id === '\0virtual:compiled-client') return asset('shared/modules/vpn/client.mjs');
      return contents.get(id)?.();
    },
  };
}
