import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '#profile': fileURLToPath(new URL('./src/features/core', import.meta.url)) } },
  build: {
    // Шрифты и прочие файлы — только отдельными файлами: CSP панели (font-src 'self') блокирует data:-ссылки
    assetsInlineLimit: 0,
    // Ленивый чанк Three.js вида «Город» по своей природе весит ~575 КБ — это ожидаемо, предел чуть выше него
    chunkSizeWarningLimit: 650,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/plugin-assets': 'http://localhost:3001',
      '/plugin-modules': 'http://localhost:3001',
      '/sub': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3001',
        ws: true,
      },
    },
  },
});
