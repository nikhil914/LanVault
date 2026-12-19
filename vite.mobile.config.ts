import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  root: path.resolve('src/mobile'),
  base: './',
  publicDir: path.resolve('src/mobile/public'),
  build: {
    outDir: path.resolve('dist/mobile'),
    emptyOutDir: true
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true
  }
});
