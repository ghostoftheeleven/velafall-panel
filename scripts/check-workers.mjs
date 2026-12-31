import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const [plugins, agent] = process.argv.slice(2);
const sources = resolve(root, plugins || '../Plugins');
const machine = resolve(root, agent || '../Agent');
const snapshot = json(resolve(root,'server/src/features/worker-contract.json'));
const compiled = json(resolve(sources, 'contracts/workers.json'));
const catalog = json(resolve(sources,'catalog.json')).plugins;
const pins = json(resolve(sources,'extensions.json'));
const embedded = json(resolve(machine,'internal/helper/official.json'));
assert.deepEqual(snapshot, compiled, 'Обновите снимок contracts/workers.json в панели');
assert.equal(compiled.abi, 1);
assert.equal(pins.abi, compiled.abi);
assert.equal(embedded.abi, compiled.abi);
const ids = Object.keys(compiled.profiles).sort();
assert.deepEqual(Object.keys(pins.workers).sort(), ids, 'Проверьте состав исполнителей пакета');
const compare = (a,b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  return x[0]-y[0] || x[1]-y[1] || x[2]-y[2];
};
for (const [id, profile] of Object.entries(compiled.profiles)) {
  assert(/^[a-z0-9][a-z0-9-]{0,63}$/.test(id));
  assert(Object.hasOwn(embedded.workers,id), 'Агент не поддерживает ' + id);
  const manifest = catalog.find(plugin => plugin.id === id);
  assert(manifest, id + ' отсутствует в каталоге');
  assert.equal(manifest.kind, profile.installer === 'docker' ? 'docker-service' : 'runtime', id);
  assert(['runtime','docker','collector','protocol'].includes(profile.installer),id);
  assert(['none','domain','address'].includes(profile.input),id);
  if (profile.installer === 'protocol') {
    assert(manifest.permissions.includes('protocols'),id);
    assert(profile.protocol && profile.input==='address',id);
  } else {
    assert.match(profile.minimum, /^\d+\.\d+\.\d+$/);
    assert(compare(manifest.version, profile.minimum)>=0,id+' старее минимальной версии');
  }
  if (manifest.kind === 'runtime') assert(manifest.permissions.includes('ssh'),id);
}
console.log('Совместимость исполнителей · ABI ' + compiled.abi + ' · ' + ids.length + ' профилей');
