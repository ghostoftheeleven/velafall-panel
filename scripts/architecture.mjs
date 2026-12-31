// Run from the panel checkout. This tool never publishes or reads private notes.
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, basename, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const pos = args.indexOf('--' + name);
  if (pos < 0) return fallback;
  assert(args[pos+1] && !args[pos+1].startsWith('--'), 'Нужен путь после --' + name);
  return resolve(args[pos+1]);
};
const panel = fileURLToPath(new URL('../', import.meta.url));
const roots = {
  panel, agent: option('agent', resolve(panel, '../Agent')), plugins: option('plugins', resolve(panel, '../Plugins')),
};
const vault = option('vault');
const files = new Map();
for (const root of Object.values(roots)) {
  const dir = join(root, 'docs/obsidian');
  for (const name of readdirSync(dir).filter(p => /\.(md|canvas)$/.test(p))) {
    assert(!files.has(name), 'Повтор файла ' + name);
    files.set(name, readFileSync(join(dir, name), 'utf8').replaceAll('\r\n', '\n'));
  }
}
const canvasName = 'Velafall — карта.canvas';
const canvas = JSON.parse(files.get(canvasName));
const ids = new Set();
const sides = ['top','right','bottom','left'];
for (const item of [...canvas.nodes, ...canvas.edges]) {
  assert(/^[0-9a-f]{16}$/.test(item.id) && !ids.has(item.id), 'ID Canvas ' + item.id);
  ids.add(item.id);
}
for (const [i,n] of canvas.nodes.entries()) {
  assert(n.type === 'text' && n.text?.trim() && [n.x,n.y,n.width,n.height].every(Number.isInteger) && n.width>0 && n.height>0);
  assert(/^#[0-9a-f]{6}$/i.test(n.color) || /^[1-6]$/.test(n.color));
  for (const other of canvas.nodes.slice(i+1)) {
    assert(n.x+n.width<=other.x || other.x+other.width<=n.x || n.y+n.height<=other.y || other.y+other.height<=n.y,
      'Пересечение ' + n.id + ' и ' + other.id);
  }
}
for (const edge of canvas.edges) {
  for (const end of ['from','to']) {
    assert(canvas.nodes.some(n => n.id === edge[end+'Node']) && sides.includes(edge[end+'Side']));
    assert(['none','arrow',undefined].includes(edge[end+'End']));
  }
}
const links = new Map();
let codeLinks = 0;
for (const [name, content] of files) {
  const targets = [];
  for (const [, ref, heading] of content.matchAll(/\[\[([^\]|#]+)(?:#([^|\]]+))?(?:\|[^\]]+)?\]\]/g)) {
    const target = ref.endsWith('.canvas') ? ref : ref + '.md';
    assert(files.has(target), name + ' → ' + target);
    if (heading) assert(files.get(target).split('\n').some(line => line.replace(/^#+ /,'') === heading), name + ' → ' + heading);
    targets.push(target);
  }
  links.set(name, targets);
  for (const [,repo,source] of content.matchAll(/github\.com\/ghostoftheeleven\/velafall-(\w+)\/(?:blob|tree)\/main\/([^#)]+)/g)) {
    const path = resolve(roots[repo], source);
    const local = relative(roots[repo],path);
    assert(!local.startsWith('..') && !isAbsolute(local) && existsSync(path), name + ' → ' + path);
    codeLinks++;
  }
}
const reached = new Set([canvasName]);
for (const file of reached) for (const target of links.get(file)) reached.add(target);
assert.equal(reached.size, files.size, 'Есть недоступные из карты страницы');
console.log('Проверено страниц и схем ' + files.size + ', карточек ' + canvas.nodes.length + ', ссылок на код ' + codeLinks);

if (vault) {
  assert(statSync(join(vault,'.obsidian')).isDirectory(), 'Выберите корневую папку хранилища Obsidian');
  const dir = join(vault, 'Velafall');
  mkdirSync(dir, { recursive:true });
  assert(!lstatSync(dir).isSymbolicLink());
  const manifest = join(dir,'.velafall-managed.json');
  if (existsSync(manifest)) assert(!lstatSync(manifest).isSymbolicLink());
  const previous = existsSync(manifest) ? JSON.parse(readFileSync(manifest,'utf8')) : {};
  // Obsidian rewrites whitespace and object key order on opening a Canvas.
  // Preserve array order, positions, labels and every other user-visible edit.
  const checksum = (name, value) => {
    const data = name.endsWith('.canvas')
      ? JSON.stringify(JSON.parse(value), (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(key => [key,v[key]])) : v)
      : value.replaceAll('\r\n','\n');
    return createHash('sha256').update(data).digest('hex');
  };
  const next = {};
  const pending = new Map();
  for (const [name, content] of files) {
    const file = join(dir, basename(name));
    const local = content.replace(/https:\/\/github\.com\/ghostoftheeleven\/velafall-(\w+)\/(?:blob|tree)\/main\/([^#)]+)/g,
      (_,repo,path) => pathToFileURL(join(roots[repo],path)).href)
      .replace('Ссылки на код открывают соответствующие файлы GitHub.', 'Ссылки на код открывают файлы на этом компьютере.');
    next[name] = checksum(name, local);
    if (existsSync(file)) {
      assert(!lstatSync(file).isSymbolicLink());
      const current = checksum(name, readFileSync(file, 'utf8'));
      if (current === next[name]) continue;
      assert(current === previous[name], 'Локальные правки в ' + name + '. Сначала объедините их с исходником.');
    }
    pending.set(file,local);
  }
  for (const [file, text] of pending) writeFileSync(file,text);
  if (JSON.stringify(previous) !== JSON.stringify(next)) writeFileSync(manifest, JSON.stringify(next,null,2)+'\n');
  for (const [name,hash] of Object.entries(next)) assert.equal(checksum(name, readFileSync(join(dir,name),'utf8')),hash);
  console.log('Обновлено файлов ' + pending.size + '. ' + dir);
}
