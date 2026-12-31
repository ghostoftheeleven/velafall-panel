import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mode } from './windows-scope.mjs';

test('Windows CI проверяет весь диапазон, включая перенос и удаление файлов', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'velafall-ci-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  function commit(file, content = 'test') {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
    git('add', '-A');
    git('commit', '-qm', 'test');
    return git('rev-parse', 'HEAD');
  }
  const base = commit('package.json', '{"version":"1.0.0"}');
  commit('client/src/App.tsx');
  commit('docs/windows.md');
  commit('server/src/services/node-update.service.ts');
  let prev = commit('package.json', '{"version":"1.0.1"}');
  assert.equal(mode(base, prev, cwd), 'quick');
  for (const file of ['install.ps1', 'server/src/scripts/update-panel.sh', 'server/src/services/update.service.ts',
    'server/src/db/index.ts', 'server/src/db/profile-migration.ts', 'server/src/plugins/modules.ts',
    'server/src/plugins/catalog.snapshot.json', 'server/src/services/migration-import.service.ts', 'server/src/services/s3-backup-storage.ts',
    'server/src/services/sirena-store.ts', 'server/src/services/panel-archive.service.ts','server/src/services/panel-archive.worker.ts',
    'server/src/config.ts', 'server/package-lock.json', 'server/test/install/windows.ps1']) {
    const next = commit(file);
    assert.equal(mode(prev, next, cwd), 'full', file);
    prev = next;
  }
  renameSync(join(cwd, 'install.ps1'), join(cwd, 'old.txt'));
  const renamed = commit('README.md');
  assert.equal(mode(prev, renamed, cwd), 'full');
  const changed = commit('package.json', '{"version":"1.0.2","scripts":{"build":"new"}}');
  assert.equal(mode(renamed, changed, cwd), 'full');
  assert.equal(mode('0'.repeat(40), changed, cwd), 'full');
  // Повторный push с документацией не должен скрыть сбой установки с предыдущего push.
  git('tag', 'v1.0.0', base);
  const docs = commit('docs/testing.md');
  assert.equal(mode(changed, docs, cwd), 'quick');
  const run = () => execFileSync(process.execPath, [fileURLToPath(new URL('./windows-scope.mjs', import.meta.url))], {
    cwd, env: { ...process.env, PUSH_BASE: changed, PR_BASE: '', GITHUB_OUTPUT: '' }, encoding: 'utf8',
  });
  assert.match(run(), /full/);
  git('tag', 'v1.0.2', changed);
  assert.match(run(), /quick/);
});

test('Windows PowerShell 5.1 читает временные скрипты Actions без BOM как ANSI', () => {
  const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
  const blocks = [...workflow.matchAll(/^        shell: powershell\r?\n(?:        env:\r?\n(?:          .*\r?\n)+)?        run: \|\r?\n((?:          .*\r?\n)+)/gm)];
  assert.ok(blocks.length >= 2);
  for (const [, script] of blocks) assert.doesNotMatch(script, /[^\x00-\x7f]/);
});
