// Isolated compatibility fixture for tests exercising URLs issued before dynamic modules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { db, initDatabase } from '../../src/db/index.js';

initDatabase();
const root = join(process.env.VELAFALL_TEST_PLUGINS!, 'shared/modules/vpn');
const spec = JSON.parse(readFileSync(join(root, 'module.json'),'utf8'));
for (const part of ['server','client']) {
  const data = readFileSync(join(root, part + '.mjs'));
  const hash = createHash('sha256').update(data).digest('hex');
  spec[part + '_sha256'] = hash;
  spec[part + '_url'] = 'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/' +
    'f'.repeat(40) + '/shared/modules/vpn/' + part + '.mjs';
  db.prepare('INSERT OR IGNORE INTO plugin_module_cache VALUES(?,?)').run(hash, data);
}
db.prepare("INSERT OR REPLACE INTO plugin_module_legacy VALUES('amneziawg',?)").run(JSON.stringify(spec));
await import('../../src/index.js');
