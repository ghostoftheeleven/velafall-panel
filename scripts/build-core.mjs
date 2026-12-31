// Reproduce the ordinary release build with only the files needed by production.
// Keep both lockfiles authoritative, including native dependencies needed by Vite and tsc.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = join(root, 'build/core');
const env = { ...process.env };
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

if (!process.env.npm_execpath) throw new Error('Выполните npm run build:core');
if (existsSync(join(dest, 'data'))) throw new Error('Сохраните данные вне каталога сборки build/core перед пересборкой');
if (existsSync(dest) && (lstatSync(dest).isSymbolicLink() ||
    !existsSync(join(dest,'package.json')) || json(join(dest,'package.json')).name !== 'velafall-core')) {
  throw new Error('В build/core есть файлы другой сборки. Выберите чистый рабочий каталог');
}
mkdirSync(dest, { recursive: true });
save(join(dest, 'package.json'), {
  name: 'velafall-core', version: json(join(root, 'package.json')).version, private: true,
  scripts: { start: 'node server/dist/index.js' },
});

for (const part of ['server', 'client']) {
  const base = join(root, part);
  const target = join(dest, part);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('Проверьте путь ' + target);
  mkdirSync(target, { recursive: true });
  // Old adapters and alternate tsconfigs must not leak into an incremental check.
  for (const entry of ['src','public','tsconfig.core.json']) {
    rmSync(join(target, entry), { recursive:true, force:true });
  }
  // Exercise exactly the shipping package and lock. Do not strip dependencies for this check.
  for (const file of ['package.json','package-lock.json']) cpSync(join(base,file),join(target,file));
  for (const name of readdirSync(base)) {
    if (!/^(src|public|index\.html|tsconfig(\.[a-z]+)?\.json|vite\.config\.ts|postcss\.config\.\w+)$/.test(name)) continue;
    cpSync(join(base, name), join(target, name), {
      recursive: true,
      filter(file) {
        const path = file.slice(base.length + 1).replaceAll('\\', '/');
        return !/^src\/(extensions|test)(\/|$)/.test(path) && !path.includes('.test.');
      },
    });
  }
  const npm = args => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: target, env, stdio: 'inherit' });
  npm(['ci', '--no-fund', '--no-audit', '--ignore-scripts']);
  npm(['run', 'build']);
}
console.log('Готова отдельная сборка build/core. Для проверки выполните npm run check:core.');
