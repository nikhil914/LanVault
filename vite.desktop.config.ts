import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: path.resolve('src/desktop'),
  base: './',
  build: {
    outDir: path.resolve('dist/desktop'),
    emptyOutDir: true
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:47821',
      '/ws': {
        target: 'ws://127.0.0.1:47821',
        ws: true
      }
    }
  }
});
