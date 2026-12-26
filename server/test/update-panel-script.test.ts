import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Скрипт обновления панели из интерфейса (src/scripts/update-panel.sh) на настоящих git и bash: настоящий репозиторий с
 * тегами релизов, а вместо install.sh релиза — короткий install.sh, который делает то же, что и настоящий (ff-merge тега,
 * остановка службы, резервная копия БД, изменение БД новой версией, перезапуск). Подменены systemctl, npm и curl.
 * Полный путь с настоящим install.sh проверяет server/test/install/upgrade.sh.
 *
 * Блок PowerShell запускается с powershell.exe на Windows, pwsh при наличии или через TEST_PWSH.
 * На Windows нужен bash из Git for Windows: TEST_BASH=C:/Program Files/Git/bin/bash.exe (иначе тесты пропускаются).
 */

const BASH = process.env.TEST_BASH || (process.platform === 'win32' ? '' : 'bash');
const script = path.resolve(__dirname, '../src/scripts/update-panel.sh');
const slash = (p: string) => p.replace(/\\/g, '/');
const ROLLBACK_TIMEOUT_MS = 120000;

function part(text: string, start: string, end: string) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Нет блока ${start} … ${end}`);
  return text.slice(from, to);
}

const rootDir = path.resolve(__dirname, '../..');
const installer = fs.readFileSync(path.join(rootDir, 'install.sh'), 'utf8');
const dbFunctions = part(installer, '# BEGIN DB SNAPSHOT', 'restore_stopped_service()');
const dbTrap = part(installer, 'restore_stopped_service()', '# EXIT-ловушка в bash одна');
const powershell = process.env.TEST_PWSH || (process.platform === 'win32' ? 'powershell.exe'
  : spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Version'], { timeout: 5000 }).status === 0 ? 'pwsh' : '');
const installerPs = fs.readFileSync(path.join(rootDir, 'install.ps1'), 'utf8');
const updaterPs = fs.readFileSync(path.join(rootDir, 'server/src/scripts/update-panel.ps1'), 'utf8');

// install.sh релиза в тестовом репозитории. Снимок создаёт код настоящего установщика.
const FAKE_INSTALL = `#!/bin/bash
set -e
[ -f "$STUB_DIR/early-fail" ] && { echo "нет сети"; exit 1; }
git -c safe.directory="$PWD" fetch --no-tags origin "+refs/tags/$PANEL_UPDATE_REF:refs/tags/$PANEL_UPDATE_REF"
git -c safe.directory="$PWD" merge --ff-only "refs/tags/$PANEL_UPDATE_REF"
systemctl stop velafall.service
DATA_DIR="$PWD/data"
${dbFunctions}
if [ -f "$STUB_DIR/stale-db-snapshot" ]; then
  # «Будущее» после перевода часов: корректный набор другой попытки выбирать нельзя.
  (date() { echo 20991231-235959; }; VELAFALL_DB_SNAPSHOT_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa save_db_backups)
fi
save_db_backups
stamp=$DB_BACKUP_STAMP
if [ -f "$STUB_DIR/incomplete-db-backup" ]; then rm "data/backups/velafall.db.$stamp.complete"; fi
if [ -f "$STUB_DIR/corrupt-db-backup" ]; then echo corrupted >> "data/backups/velafall.db.$stamp"; fi
if [ -f "$STUB_DIR/missing-set-marker" ]; then rm "data/backups/databases.$stamp.complete"; fi
if [ -f "$STUB_DIR/corrupt-sirena-wal" ]; then echo corrupted >> "data/backups/sirena.db-wal.$stamp"; fi
if [ -f "$STUB_DIR/lost-sirena-manifest" ]; then rm "data/backups/sirena.db.$stamp.complete"; fi
if [ -f "$STUB_DIR/lost-sirena-shm" ]; then
  rm "data/backups/sirena.db-shm.$stamp"
  sed -i '/sirena.db-shm/d' "data/backups/sirena.db.$stamp.complete"
fi
# Тот же контракт, что у настоящего install.sh: прежние dist и server/node_modules сохраняются
# в data/update-runtime до разрушительной части npm ci/сборки и атомарно помечаются complete.
if [ ! -f "$STUB_DIR/no-runtime-backup" ]; then
  rm -rf data/update-runtime.new data/update-runtime.previous
  mkdir -p data/update-runtime.new
  cp -a server/dist data/update-runtime.new/server-dist
  cp -a client/dist data/update-runtime.new/client-dist
  cp -a server/node_modules data/update-runtime.new/server-node_modules
  : > data/update-runtime.new/complete
  if [ -e data/update-runtime ]; then mv data/update-runtime data/update-runtime.previous; fi
  mv data/update-runtime.new data/update-runtime
  rm -rf data/update-runtime.previous
  if [ -f "$STUB_DIR/incomplete-runtime-backup" ]; then rm -f data/update-runtime/complete; fi
fi
# Новая версия при запуске переименовывает файл БД версий до v0.1.4
if [ -f data/demension.db ]; then mv data/demension.db data/velafall.db; fi
echo "migrated by $PANEL_UPDATE_REF" > data/velafall.db
if [ -f data/velafall.db-wal ]; then echo "migrated wal by $PANEL_UPDATE_REF" > data/velafall.db-wal; fi
for suffix in "" "-wal" "-shm"; do echo "NEW_SIRENA$suffix" > "data/sirena.db$suffix"; done
if [ -f "$STUB_DIR/install-fail" ]; then
  # npm ci и сборка могли уйти в офлайн уже после удаления прежних node_modules/dist.
  rm -rf server/dist client/dist server/node_modules
  printf '\\033[0;31mсборка не удалась\\033[0m\\n'
  if [ -f "$STUB_DIR/restart-after-failure" ]; then systemctl start velafall.service; fi
  exit 1
fi
systemctl restart velafall.service
if [ -f "$STUB_DIR/fail-health" ]; then touch "$STUB_DIR/unhealthy"; fi
`;

const STUBS: Record<string, string> = {
  systemctl: `#!/bin/bash
echo "systemctl $*" >> "$STUB_DIR/calls.log"
case "$1" in
  stop) rm -f "$STUB_DIR/up" "$STUB_DIR/unhealthy" ;;
  start|restart) touch "$STUB_DIR/up" ;;
  is-active) [ -f "$STUB_DIR/up" ] ;;
esac
`,
  npm: `#!/bin/bash
echo "npm $*" >> "$STUB_DIR/calls.log"
[ ! -f "$STUB_DIR/npm-fail" ]
`,
  curl: `#!/bin/bash
echo "curl $*" >> "$STUB_DIR/calls.log"
[ -f "$STUB_DIR/up" ] && [ ! -f "$STUB_DIR/unhealthy" ]
`,
  sleep: '#!/bin/bash\nexit 0\n',
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf-8' }).trim();

describe('изолированные снимки без запуска установщиков и служб', () => {
  it.skipIf(!BASH)('проверяет rollback в install.sh, legacy updater, прерывание и пять комплектов', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'velafall-install-db-rollback-'));
    try {
      fs.writeFileSync(path.join(tmp, 'functions.sh'), dbFunctions + dbTrap);
      const harness = path.join(__dirname, 'install/db-snapshot.sh');
      const r = spawnSync(BASH, [slash(harness), slash(tmp)], { encoding: 'utf8', timeout: ROLLBACK_TIMEOUT_MS });
      expect(r.status, r.stderr + r.stdout).toBe(0);
      expect(r.stdout).toContain('DB SNAPSHOT OK');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, ROLLBACK_TIMEOUT_MS);

  it.skipIf(!powershell)('проверяет rollback в install.ps1 и выбор попытки update-panel.ps1 [PowerShell]', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'velafall-ps-db-rollback-'));
    try {
      const body = part(installerPs, '# BEGIN DB SNAPSHOT', 'function Print-PendingCredentials')
        + part(installerPs, 'function Restore-StoppedService', 'function Stop-PanelService')
        + part(updaterPs, 'function Find-DbSnapshot(', "$oldRev = ''");
      fs.writeFileSync(path.join(tmp, 'functions.ps1'), '\uFEFF' + body);
      const harness = path.join(__dirname, 'install/db-snapshot.ps1');
      const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness, tmp], {
        encoding: 'utf8', timeout: ROLLBACK_TIMEOUT_MS,
      });
      expect(r.status, String(r.error ?? '') + r.stderr + r.stdout).toBe(0);
      expect(r.stdout).toContain('DB SNAPSHOT OK');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, ROLLBACK_TIMEOUT_MS);

  it('одинаковая проверка и восстановление в обоих сценариях каждой платформы', () => {
    for (const [install, update] of [[installer, fs.readFileSync(script, 'utf8')], [installerPs, updaterPs]]) {
      expect(part(install, '# BEGIN DB SNAPSHOT', '# END DB SNAPSHOT')).toEqual(part(update, '# BEGIN DB SNAPSHOT', '# END DB SNAPSHOT'));
    }
  });
});

describe.skipIf(!BASH)('скрипт обновления панели (update-panel.sh)', () => {
  let root: string;
  let origin: string;
  let installDir: string;
  let stateDir: string;
  let stubDir: string;
  const rev: Record<string, string> = {};

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'velafall-update-'));
    origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'init', '-q', '-b', 'main', seed);
    fs.writeFileSync(path.join(seed, '.gitignore'), 'data/\nserver/.env\n');
    fs.writeFileSync(path.join(seed, 'install.sh'), FAKE_INSTALL);
    for (const version of ['1.0.0', '1.1.0']) {
      fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'velafall-panel', version }) + '\n');
      git(seed, 'add', '-A');
      git(seed, 'commit', '-q', '-m', `release ${version}`);
      git(seed, 'tag', `v${version}`);
      rev[`v${version}`] = git(seed, 'rev-parse', 'HEAD');
    }
    git(seed, 'push', '-q', origin, 'main', '--tags');
  });

  afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

  beforeEach(() => {
    const run = fs.mkdtempSync(path.join(root, 'run-'));
    installDir = path.join(run, 'panel');
    stateDir = path.join(installDir, 'data', 'update');
    stubDir = path.join(run, 'stubs');
    git(run, 'clone', '-q', origin, installDir);
    git(installDir, 'reset', '-q', '--hard', 'v1.0.0'); // установлена прежняя версия
    fs.mkdirSync(path.join(installDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(installDir, 'server'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'data', 'velafall.db'), 'ORIGINAL\n');
    fs.writeFileSync(path.join(installDir, 'server', '.env'), 'PORT=3999\nNODE_ENV=production\n');
    fs.mkdirSync(path.join(installDir, 'server', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'server', 'dist', 'index.js'), 'OLD_SERVER_DIST\n');
    fs.mkdirSync(path.join(installDir, 'client', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'client', 'dist', 'index.html'), 'OLD_CLIENT_DIST\n');
    fs.mkdirSync(path.join(installDir, 'server', 'node_modules', 'prod-dep'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'server', 'node_modules', 'prod-dep', 'index.js'), 'OLD_PROD_DEP\n');
    fs.mkdirSync(stubDir);
    for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(stubDir, name), body, { mode: 0o755 });
    fs.writeFileSync(path.join(stubDir, 'up'), ''); // панель работает
  });

  function update(target: string, from = 'v1.0.0') {
    // Подставные systemctl/npm/curl — первыми в PATH (cygpath переводит путь для bash из Git for Windows)
    const wrapper = 'STUB_DIR="$(cygpath -u "$STUB_DIR" 2>/dev/null || printf %s "$STUB_DIR")"; export STUB_DIR; export PATH="$STUB_DIR:$PATH"; exec bash "$@"';
    const result = spawnSync(BASH, ['-c', wrapper, 'update', slash(script), slash(installDir), slash(stateDir), target, from], {
      env: { ...process.env, STUB_DIR: slash(stubDir) },
      encoding: 'utf-8',
      timeout: 120000,
    });
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '');
    return {
      code: result.status,
      status: fs.existsSync(path.join(stateDir, 'status.json')) ? JSON.parse(read(path.join(stateDir, 'status.json'))) : null,
      log: read(path.join(stateDir, 'update.log')),
      calls: read(path.join(stubDir, 'calls.log')),
      head: git(installDir, 'rev-parse', 'HEAD'),
      db: read(path.join(installDir, 'data', 'velafall.db')),
      wal: read(path.join(installDir, 'data', 'velafall.db-wal')),
      legacyDb: read(path.join(installDir, 'data', 'demension.db')),
      serverDist: read(path.join(installDir, 'server', 'dist', 'index.js')),
      clientDist: read(path.join(installDir, 'client', 'dist', 'index.html')),
      prodDep: read(path.join(installDir, 'server', 'node_modules', 'prod-dep', 'index.js')),
      runtimeBackup: fs.existsSync(path.join(installDir, 'data', 'update-runtime')),
      up: fs.existsSync(path.join(stubDir, 'up')),
    };
  }

  it('обновляет до тега релиза: install.sh из нового релиза, состояние «успех», журнал', () => {
    const r = update('v1.1.0');
    expect(r.code).toBe(0);
    expect(r.status).toMatchObject({ state: 'success', from: 'v1.0.0', to: 'v1.1.0', message: 'Панель обновлена до v1.1.0' });
    expect(Date.parse(r.status.finished_at)).not.toBeNaN();
    expect(r.head).toBe(rev['v1.1.0']);
    expect(r.db).toBe('migrated by v1.1.0\n');
    expect(r.up).toBe(true);
    expect(r.log).toContain('=== Панель обновлена до v1.1.0');
    expect(r.calls).toContain('curl -fsS --max-time 2 http://127.0.0.1:3999/api/health');
    // Временная копия install.sh и снимок прежней сборки удалены только после успешной проверки
    expect(fs.existsSync(path.join(stateDir, 'install.sh'))).toBe(false);
    expect(r.runtimeBackup).toBe(false);
  });

  it('сбой после смены кода — offline-откат: прежний коммит, проверенная БД с WAL, прежние dist и production-зависимости', () => {
    fs.writeFileSync(path.join(installDir, 'data', 'velafall.db-wal'), 'ORIGINAL_WAL\n');
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    const r = update('v1.1.0');
    expect(r.code).toBe(1);
    expect(r.status).toMatchObject({ state: 'rolled_back', from: 'v1.0.0', to: 'v1.1.0' });
    expect(r.status.message).toContain('возвращена на v1.0.0');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('ORIGINAL\n');
    expect(r.wal).toBe('ORIGINAL_WAL\n');
    expect(r.serverDist).toBe('OLD_SERVER_DIST\n');
    expect(r.clientDist).toBe('OLD_CLIENT_DIST\n');
    expect(r.prodDep).toBe('OLD_PROD_DEP\n');
    expect(r.calls).not.toContain('npm ci --prefix server');
    expect(r.calls).not.toContain('npm run build');
    expect(r.calls.trim().split('\n').filter((l) => l.startsWith('systemctl')).at(-1)).not.toContain('stop');
    expect(r.up).toBe(true);
    expect(r.runtimeBackup).toBe(false);
    expect(r.log).toContain('сборка не удалась');
    expect(r.log).toContain('без обращения в сеть');
    expect(r.log).toContain('БД восстановлена из проверенной резервной копии');
  }, ROLLBACK_TIMEOUT_MS);

  it('возвращает обе настоящие SQLite с ещё не перенесёнными из WAL данными', () => {
    const dir = path.join(installDir, 'data');
    for (const name of ['velafall.db', 'sirena.db']) {
      const source = path.join(stubDir, name);
      const db = new DatabaseSync(source);
      try {
        db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE evidence(value TEXT)');
        db.prepare('INSERT INTO evidence VALUES (?)').run(name);
        // Снимок остановленного процесса моделируем копией неактивной открытой БД до последнего close.
        for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(source + suffix, path.join(dir, name + suffix));
      } finally {
        db.close();
      }
    }
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    const r = update('v1.1.0');
    expect(r.status.state, r.log).toBe('rolled_back');
    for (const name of ['velafall.db', 'sirena.db']) {
      const db = new DatabaseSync(path.join(dir, name));
      try {
        expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
        expect(db.prepare('SELECT value FROM evidence').get()).toEqual({ value: name });
      } finally {
        db.close();
      }
    }
  }, ROLLBACK_TIMEOUT_MS);

  it('откладывает появившуюся только после миграции Sirena с WAL/SHM, в том числе при позднем сбое health', () => {
    fs.writeFileSync(path.join(stubDir, 'fail-health'), '');
    const r = update('v1.1.0');
    expect(r.status.state, r.log).toBe('rolled_back');
    expect(r.db).toBe('ORIGINAL\n');
    const dir = path.join(installDir, 'data');
    const quarantine = fs.readdirSync(dir).filter((s) => s.startsWith('db-quarantine-'));
    expect(quarantine).toHaveLength(1);
    for (const suffix of ['', '-wal', '-shm']) {
      expect(fs.existsSync(path.join(dir, 'sirena.db' + suffix))).toBe(false);
      expect(fs.readFileSync(path.join(dir, quarantine[0], 'live', 'sirena.db' + suffix), 'utf8')).toBe('NEW_SIRENA' + suffix + '\n');
    }
    expect(r.up).toBe(true);
  }, ROLLBACK_TIMEOUT_MS);

  it.each(['missing-set-marker', 'lost-sirena-manifest', 'corrupt-sirena-wal', 'lost-sirena-shm'])(
    'не подменяет даже основную БД и не запускает службу поверх непроверенных данных при %s', (failure) => {
      const dir = path.join(installDir, 'data');
      for (const suffix of ['', '-wal', '-shm']) fs.writeFileSync(path.join(dir, 'sirena.db' + suffix), 'SIRENA' + suffix);
      for (const flag of ['install-fail', 'stale-db-snapshot', failure]) fs.writeFileSync(path.join(stubDir, flag), '');
      const r = update('v1.1.0');
      expect(r.status.state, r.log).toBe('failed');
      expect(r.up).toBe(false);
      expect(r.db).toBe('migrated by v1.1.0\n');
      for (const suffix of ['', '-wal', '-shm']) {
        expect(fs.readFileSync(path.join(dir, 'sirena.db' + suffix), 'utf8')).toBe('NEW_SIRENA' + suffix + '\n');
      }
      expect(fs.existsSync(path.join(dir, '.db-restore-pending'))).toBe(false);
      expect(r.calls).not.toContain('systemctl restart');
    }, ROLLBACK_TIMEOUT_MS,
  );

  it('незавершённая замена блокирует повторное обновление без удаления карантина', () => {
    const dir = path.join(installDir, 'data', '.db-restore-pending', 'live');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sirena.db'), 'only copy');
    const r = update('v1.1.0');
    expect(r.status.state).toBe('failed');
    expect(r.status.message).toContain('Предыдущий откат');
    expect(r.calls).not.toContain('systemctl');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(fs.readFileSync(path.join(dir, 'sirena.db'), 'utf8')).toBe('only copy');
  }, ROLLBACK_TIMEOUT_MS);

  it('без снимка сборки откат пересобирает прежнюю версию; при сбое npm — состояние «не удалось», служба запускается', () => {
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    fs.writeFileSync(path.join(stubDir, 'no-runtime-backup'), '');
    fs.writeFileSync(path.join(stubDir, 'npm-fail'), '');
    const r = update('v1.1.0');
    expect(r.code).toBe(1);
    expect(r.status.state).toBe('failed');
    expect(r.status.message).toContain('откат не удались');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.calls).toContain('npm ci --prefix server');
    expect(r.calls).toContain('systemctl start velafall.service');
    expect(r.up).toBe(true);
  }, ROLLBACK_TIMEOUT_MS);

  it('неполный снимок прежней сборки отвергается: откат не доверяет дереву без complete-маркера', () => {
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    fs.writeFileSync(path.join(stubDir, 'incomplete-runtime-backup'), '');
    fs.writeFileSync(path.join(stubDir, 'npm-fail'), '');

    const r = update('v1.1.0');

    expect(r.code).toBe(1);
    expect(r.status.state).toBe('failed');
    expect(r.log).toContain('Снимок прежней сборки недоступен');
    expect(r.calls).toContain('npm ci --prefix server'); // неполный снимок не использован — сработал запасной путь пересборки
  }, ROLLBACK_TIMEOUT_MS);

  it('откатывает несобираемый релиз, даже если установщик снова запустил службу', () => {
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    fs.writeFileSync(path.join(stubDir, 'restart-after-failure'), '');

    const r = update('v1.1.0');

    expect(r.code).toBe(1);
    expect(r.status).toMatchObject({ state: 'rolled_back', from: 'v1.0.0', to: 'v1.1.0' });
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('ORIGINAL\n');
    expect(r.calls).toContain('systemctl start velafall.service');
    expect(r.up).toBe(true);
  });

  it('install.sh упал до смены кода — откат не нужен, панель работает на прежней версии', () => {
    fs.writeFileSync(path.join(stubDir, 'early-fail'), '');
    const r = update('v1.1.0');
    expect(r.code).toBe(1);
    expect(r.status).toMatchObject({ state: 'failed', to: 'v1.1.0' });
    expect(r.status.message).toContain('код панели не менялся');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('ORIGINAL\n');
    expect(r.calls).not.toContain('npm');
    expect(r.up).toBe(true);
  });

  it('релиза нет в репозитории — ничего не меняется', () => {
    const r = update('v9.9.9');
    expect(r.code).toBe(1);
    expect(r.status.state).toBe('failed');
    expect(r.status.message).toContain('Не удалось скачать релиз v9.9.9');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('ORIGINAL\n');
    expect(r.calls).not.toContain('systemctl stop');
  });

  it('снимок БД без complete-манифеста не выбирается: живая БД не удаляется и не заменяется частями', () => {
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    fs.writeFileSync(path.join(stubDir, 'incomplete-db-backup'), '');

    const r = update('v1.1.0');

    expect(r.code).toBe(1);
    expect(r.status.state).toBe('failed');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('migrated by v1.1.0\n'); // изменённая живая БД осталась на месте, а не заменена неполной копией
    expect(fs.existsSync(path.join(installDir, 'data', 'velafall.db'))).toBe(true);
    expect(r.log).toContain('Полная проверенная резервная копия БД');
    expect(r.up).toBe(false);
  }, ROLLBACK_TIMEOUT_MS);

  it('снимок БД с повреждённым файлом не проходит проверку SHA-256 и не подменяет живую БД', () => {
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    fs.writeFileSync(path.join(stubDir, 'corrupt-db-backup'), '');

    const r = update('v1.1.0');

    expect(r.code).toBe(1);
    expect(r.status.state).toBe('failed');
    expect(r.head).toBe(rev['v1.0.0']);
    expect(r.db).toBe('migrated by v1.1.0\n');
    expect(fs.existsSync(path.join(installDir, 'data', 'velafall.db'))).toBe(true);
    expect(r.log).toContain('Полная проверенная резервная копия БД');
  }, ROLLBACK_TIMEOUT_MS);

  it('откат с версии, где БД ещё называлась demension.db: восстанавливается файл с прежним именем', () => {
    // Установлена версия до переименования проекта (Demension): её БД — demension.db
    fs.renameSync(path.join(installDir, 'data', 'velafall.db'), path.join(installDir, 'data', 'demension.db'));
    fs.writeFileSync(path.join(stubDir, 'install-fail'), '');
    const r = update('v1.1.0');
    expect(r.status.state).toBe('rolled_back');
    expect(r.legacyDb).toBe('ORIGINAL\n');
    expect(fs.existsSync(path.join(installDir, 'data', 'velafall.db'))).toBe(false);
    expect(r.log).toContain('БД восстановлена из проверенной резервной копии databases.');
  }, ROLLBACK_TIMEOUT_MS);

  it('успешное обновление с версии, где БД называлась demension.db', () => {
    fs.renameSync(path.join(installDir, 'data', 'velafall.db'), path.join(installDir, 'data', 'demension.db'));
    const r = update('v1.1.0');
    expect(r.status.state).toBe('success');
    expect(r.db).toBe('migrated by v1.1.0\n');
    expect(r.legacyDb).toBe('');
  });

  it('версия не формата vX.Y.Z не принимается', () => {
    const r = update('main;touch pwned');
    expect(r.code).toBe(2);
    expect(r.status).toBeNull();
    expect(r.head).toBe(rev['v1.0.0']);
  });
});

describe('зеркальный Windows-контракт install.ps1/update-panel.ps1', () => {
  const root = path.resolve(__dirname, '../..');
  const installSh = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  const installPs1 = fs.readFileSync(path.join(root, 'install.ps1'), 'utf8');
  const updatePs1 = fs.readFileSync(path.join(root, 'server/src/scripts/update-panel.ps1'), 'utf8');

  it('содержит тот же атомарный манифест БД, проверку SHA-256 и управляемый режим обновления', () => {
    for (const text of [installPs1, updatePs1]) {
      expect(text).toContain('dementia-db-backup-v1');
      expect(text).toContain('SHA256');
    }
    expect(installPs1).toContain('($files + $manifests + $marker)');
    expect(installPs1).toContain('VELAFALL_UPDATE_MANAGED');
    expect(updatePs1).toContain('Restore-DbBackup');
    expect(updatePs1).toContain('Служба оставлена остановленной');
  });

  it('содержит тот же complete-маркер снимка dist/server-node_modules и offline-откат без npm', () => {
    for (const text of [installPs1, updatePs1]) {
      // Каталог данных может быть вынесен (VELAFALL_DATA_DIR), поэтому путь строится от $DataDir
      expect(text).toContain("$RuntimeBackupDir = Join-Path $DataDir 'update-runtime'");
      expect(text).toContain('server-dist\\index.js');
      expect(text).toContain('client-dist\\index.html');
      expect(text).toContain('server-node_modules');
      expect(text).toContain('Test-RuntimeBackupComplete');
    }
    expect(installPs1).toContain('Save-RuntimeBackup');
    expect(updatePs1).toContain('production-зависимости восстановлены из снимка без обращения в сеть');
  });

  it('ручной откат install.sh/install.ps1 восстанавливает БД из проверенного снимка текущего запуска', () => {
    expect(installSh).toContain('restore_db_backups "$DB_BACKUP_STAMP" "$DB_SNAPSHOT_ID"');
    expect(installPs1).toContain('Restore-DbBackups $script:DbBackupStamp $script:DbSnapshotId');
    for (const text of [installSh, installPs1]) {
      expect(text).toContain('Прежняя служба не запущена автоматически');
      expect(text).toContain('VELAFALL_DB_SNAPSHOT_ID');
      expect(text).toContain('sirena.db');
    }
  });
});
