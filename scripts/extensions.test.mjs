import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('both production projects install from npm without plugin sources or lifecycle generation', () => {
  for (const part of ['server','client']) {
    const read = file => JSON.parse(readFileSync(new URL('../'+part+'/'+file,import.meta.url), 'utf8'));
    const pkg = read('package.json');
    assert.equal(pkg.scripts.postinstall, undefined);
    for (const file of [pkg,read('package-lock.json')]) {
      assert(!JSON.stringify(file).includes('@velafall/plugin-extensions'));
      assert(!JSON.stringify(file).includes('codeload.github.com/ghostoftheeleven/velafall-plugins'));
    }
  }
});

test('obsolete CLI cannot swap project directories or silently rebuild the application', () => {
  const script = fileURLToPath(new URL('./modules.mjs',import.meta.url));
  for (const command of ['update','rollback','recover','builtin']) {
    const result = spawnSync(process.execPath,[script,command],{encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/каталог плагинов/);
  }
});
