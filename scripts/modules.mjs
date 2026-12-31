// Optional offline staging for installations upgrading from the former compiled distribution.
import { readFileSync, mkdirSync, writeFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [action = 'status', path] = process.argv.slice(2);
const catalog = JSON.parse(readFileSync(join(root, 'server/src/plugins/catalog.snapshot.json'), 'utf8'));
const modules = new Map(catalog.plugins.filter(p => p.runtime?.module)
  .map(p => [p.runtime.module.server_sha256, p.runtime.module]));
const hash = data => createHash('sha256').update(data).digest('hex');
const dir = resolve(process.env.VELAFALL_DATA_DIR || process.env.DEMENTIA_DATA_DIR ||
  process.env.DEMENSION_DATA_DIR || join(root,'data'), 'modules');
if (!['cache','status','check'].includes(action)) {
  throw new Error('Для обновления и отката используйте каталог плагинов в интерфейсе. Пересборка больше не нужна.');
}

for (const mod of modules.values()) {
  const verified = [];
  for (const part of ['server','client']) {
    const expected = mod[part + '_sha256'];
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Не указан SHA-256');
    const target = join(dir,expected+'.mjs');
    const cached = existsSync(target) && hash(readFileSync(target)) === expected;
    if (action !== 'cache' || cached) {
      console.log(mod.id,mod.version,part,cached?'в кеше':'нет локальной копии');
      if (action === 'check' && !cached) process.exitCode = 1;
      continue;
    }
    let bytes;
    if (path) {
      bytes = readFileSync(join(resolve(path), 'shared/modules', mod.id, part+'.mjs'));
    } else {
      const url = mod[part+'_url'];
      if (!/^https:\/\/raw\.githubusercontent\.com\/ghostoftheeleven\/velafall-plugins\/[a-f0-9]{40}\/shared\/modules\/[a-z0-9-]+\/(?:server|client)\.mjs$/.test(url)) {
        throw new Error('Недопустимый источник модуля');
      }
      const response = await fetch(url,{ redirect:'error', signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('GitHub HTTP '+response.status);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (bytes.length > 2*1024*1024 || hash(bytes) !== expected) throw new Error('Неверная контрольная сумма '+part);
    verified.push({target,bytes});
  }
  for (const {target,bytes} of verified) {
    mkdirSync(dir, {recursive:true, mode:0o700});
    const tmp = target + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, bytes, {mode:0o600,flag:'wx'});
      renameSync(tmp, target);
    } finally { rmSync(tmp,{force:true}); }
    console.log(mod.id, mod.version, 'проверен', target);
  }
}
