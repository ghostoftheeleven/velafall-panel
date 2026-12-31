import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const triggers = [
  /^scripts\/(modules|build-core|check-core|prepare-extensions|extension-package|extensions)\.mjs$/,
  /\.ps1$/i,
  /^(install\.sh|\.nvmrc|\.gitattributes)$/,
  /^(client|server)\/(package(-lock)?\.json|tsconfig[^/]*\.json|\.npmrc|vite\.config\.ts)$/,
  /^server\/(test\/install\/|src\/(cli|db)\/)/,
  /^server\/src\/plugins\/(modules|module-host|catalog\.snapshot)\./,
  /^server\/src\/(config|utils\/env|scripts\/update-panel)\./,
  /^server\/src\/services\/(sirena-store|panel-archive)([.-]|$)/,
  /^server\/src\/(services|routes|middleware|utils)\/(([^/]*-)?backups?|restore|migration|secrets|version|update)([.-]|$)/,
];

export function mode(base, head = 'HEAD', cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (!/^[0-9a-f]{40}$/.test(base)) return 'full';
  try {
    const changed = git('diff', '--no-renames', '--name-only', '-z', base, head).split('\0');
    if (changed.some(file => triggers.some(re => re.test(file)))) return 'full';
    if (changed.includes('package.json')) {
      // Номер повышается при каждом релизе. Установка зависит от остальных полей.
      const manifest = ref => {
        const pkg = JSON.parse(git('show', ref + ':package.json'));
        delete pkg.version;
        return JSON.stringify(pkg);
      };
      if (manifest(base) !== manifest(head)) return 'full';
    }
    return 'quick';
  } catch {
    // При неполной истории или ошибке git нельзя пропускать установку.
    return 'full';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_BASE, PUSH_BASE, GITHUB_OUTPUT } = process.env;
  let result = mode(PR_BASE || PUSH_BASE);
  // Следующий push не должен выпустить изменения установщика, если предыдущий CI упал.
  if (result === 'quick' && !PR_BASE) {
    try {
      const tag = execFileSync('git', ['describe', '--tags', '--match', 'v[0-9]*.[0-9]*.[0-9]*', '--abbrev=0'], { encoding: 'utf8' }).trim();
      const released = execFileSync('git', ['rev-parse', tag + '^{commit}'], { encoding: 'utf8' }).trim();
      if (released !== PUSH_BASE) result = mode(released);
    } catch {
      result = 'full';
    }
  }
  console.log('Windows:', result);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, 'mode=' + result + '\n');
}
