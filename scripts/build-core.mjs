// Isolate this build from generated sources, previous installations and the optional archive.
// Keep both lockfiles authoritative, including native dependencies needed by Vite and tsc.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = join(root, 'build/core');
const extension = '@velafall/plugin-extensions';
const env = { ...process.env, VELAFALL_CORE: '1' };
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

if (!process.env.npm_execpath) throw new Error('Выполните npm run build:core');
if (existsSync(join(dest, 'data'))) throw new Error('Сохраните данные вне каталога сборки build/core перед пересборкой');
mkdirSync(dest, { recursive: true });
save(join(dest, 'package.json'), {
  name: 'velafall-core', version: json(join(root, 'package.json')).version, private: true,
  scripts: { start: 'node server/dist/start.js' },
});

for (const part of ['server', 'client']) {
  const base = join(root, part);
  const target = join(dest, part);
  mkdirSync(target, { recursive: true });
  const pack = json(join(base, 'package.json'));
  const lock = json(join(base, 'package-lock.json'));
  for (const manifest of [pack, lock.packages['']]) delete manifest.dependencies[extension];
  delete lock.packages['node_modules/' + extension];
  delete pack.scripts.postinstall;
  delete lock.packages[''].hasInstallScript;
  const server = part === 'server';
  pack.scripts = server
    ? { build: 'tsc -p tsconfig.core.json --outDir dist', start: 'node dist/start.js' }
    : { build: 'tsc -p tsconfig.core.json && vite build' };
  save(join(target, 'package.json'), pack);
  save(join(target, 'package-lock.json'), lock);
  for (const name of readdirSync(base)) {
    if (!/^(src|public|index\.html|tsconfig(\.[a-z]+)?\.json|vite\.config\.ts|postcss\.config\.\w+)$/.test(name)) continue;
    cpSync(join(base, name), join(target, name), {
      recursive: true,
      filter(file) {
        const path = file.slice(base.length + 1).replaceAll('\\', '/');
        return !/^src\/(extensions|features\/(?:network|official)(?:\.ts)?|test)(\/|$)/.test(path)
          && !path.includes('.test.') && !/\/scripts\/(deploy-bridge\.sh|update-awg\.sh|midnight-protocol\.py)$/.test(path);
      },
    });
  }
  const npm = args => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: target, env, stdio: 'inherit' });
  npm(['ci', '--no-fund', '--no-audit', '--ignore-scripts']);
  npm(['run', 'build']);
  if (server) cpSync(join(target, 'src/scripts'), join(target, 'dist/scripts'), { recursive: true });
}
console.log('Готова отдельная сборка build/core. Для проверки выполните npm run check:core.');
