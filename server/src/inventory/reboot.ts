import { SshService } from '../services/ssh.service.js';
import { getLocalServerOr404 } from '../routes/server-data.js';
import { getServerCredentials } from '../services/server-credentials.js';
import { shellQuote } from '../utils/net.js';
import { EventService } from '../services/event.service.js';
import { runExclusive } from '../services/provision-queue.js';
import { features } from '../features/index.js';

export function rebootServer(serverId: number) {
  return runExclusive(serverId, async () => {
    const server = getLocalServerOr404(serverId);
    if (features.installing?.(serverId)) {
      return { success: false, error: 'Дождитесь окончания установки' };
    }
    try {
      const credentials = getServerCredentials(server);
      const script = [
        'if command -v systemctl >/dev/null 2>&1; then',
        "  nohup sh -c 'sleep 1; systemctl reboot' >/dev/null 2>&1 </dev/null &",
        'elif command -v reboot >/dev/null 2>&1; then',
        "  nohup sh -c 'sleep 1; reboot' >/dev/null 2>&1 </dev/null &",
        'elif command -v shutdown >/dev/null 2>&1; then',
        "  nohup sh -c 'sleep 1; shutdown -r now' >/dev/null 2>&1 </dev/null &",
        'else',
        '  echo "Не найдена команда перезагрузки (systemctl/reboot/shutdown)" >&2',
        '  exit 1',
        'fi',
        'echo "---DEMENTIA_REBOOT_QUEUED---"',
      ].join('\n');
      const result = await SshService.executeCommand(
        credentials,
        `${SshService.sudo(credentials)}sh -c ${shellQuote(script)}`,
        { timeoutMs: 30000 }
      );
      if (result.code !== 0 || !result.stdout.includes('---DEMENTIA_REBOOT_QUEUED---')) {
        throw new Error(result.stderr.trim() || `код ${result.code}`);
      }
      EventService.log('info', 'server.rebooted', `Отправлена команда перезагрузки ноды «${server.name}»`, { kind: 'server', id: serverId });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
