import '../src/features/network.js';
import http from 'node:http';
import { createPanelApp } from '../src/app.js';

// У тестового сервера нет переключаемого TLS-слушателя. Реальный транспорт проверяют тесты процесса.
export function createTestApp() {
  return createPanelApp(undefined, () => false);
}

export async function startTestServer() {
  const app = createTestApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as import('node:net').AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const request = async (path: string, options: RequestInit = {}) => {
    const url = path.startsWith('http') ? path : `${baseUrl}${path}`;
    return fetch(url, options);
  };

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, baseUrl, request, close };
}
