import { exportSirenaSnapshot } from '../services/sirena-store.js';

try {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith('-')) {
    throw new Error('Укажите путь к новому локальному файлу. Пример команды: npm run sirena-snapshot -- /backup/sirena.db');
  }
  const bytes = exportSirenaSnapshot(args[0]);
  console.log(`Проверенный снимок Сирены сохранён. Размер ${bytes} Б. Снимок содержит незашифрованные данные, храните его в защищённом месте.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Не удалось создать снимок Сирены');
  process.exitCode = 1;
}
