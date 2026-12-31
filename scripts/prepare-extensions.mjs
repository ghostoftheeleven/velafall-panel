// Both workspaces compile the same immutable revision, including on Windows.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash } from 'node:crypto';
import { bundled, root as project, selected, state, withPackage } from './extension-package.mjs';

const modules = new Map([
  ['vpn', 'shared/vpn'],
  ['amneziawg', 'plugins/amneziawg/panel'],
  ['vless-reality', 'plugins/vless-reality/panel'],
]);

function copySources(src, dest) {
  const entries = readdirSync(src, { withFileTypes: true });
  if (!entries.length) throw new Error('Empty extension directory ' + src);
  mkdirSync(dest, { recursive: true });
  for (const entry of entries) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) copySources(from, to);
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) copyFileSync(from, to);
    else throw new Error('Unexpected extension source ' + from);
  }
}

export function prepare(root, workspace, pkg, commit) {
  const generated = join(root, 'src', 'extensions');
  rmSync(generated, { recursive: true, force: true });
  for (const [name, path] of modules) {
    copySources(join(pkg, path, workspace), join(generated, name));
  }
  const contract = JSON.parse(readFileSync(join(project, 'server/src/features/worker-contract.json'), 'utf8'));
  if (contract.abi !== 1) throw new Error('Unsupported worker ABI');
  if (workspace === 'client') {
    writeFileSync(join(generated, 'workers.ts'),
      'export const workerProfiles = ' + JSON.stringify(contract.profiles) + ' as const;\n');
  }
  if (workspace === 'server') {
    for (const [name, script] of [['vpn', 'deploy-bridge.sh'], ['amneziawg', 'update-awg.sh']]) {
      const src = join(pkg, modules.get(name), 'scripts', script);
      if (!lstatSync(src).isFile()) throw new Error('Invalid extension script ' + src);
      const dest = join(root, 'src', 'scripts', script);
      rmSync(dest, { force: true });
      copyFileSync(src, dest);
    }
    const workers = {};
    for (const id of Object.keys(contract.profiles)) {
      const file = join(pkg, 'plugins', id, 'worker.sh');
      if (!existsSync(file)) continue;
      if (!lstatSync(file).isFile()) throw new Error('Invalid worker ' + id);
      workers[id] = { commit, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
    }
    writeFileSync(join(generated, 'workers.ts'),
      'export const workers: Record<string, {commit: string; sha256: string}> = ' + JSON.stringify(workers) + ';\n');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workspace = process.argv[2];
  if (!['client', 'server'].includes(workspace)) throw new Error('Expected client or server');
  const pkg = selected(state().current, bundled());
  withPackage(pkg, workspace, dir => prepare(join(project, workspace), workspace, dir, pkg.commit));
}
