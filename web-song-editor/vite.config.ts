import { defineConfig } from 'vitest/config';
export default defineConfig({
  base: './',
  build: { rollupOptions: { input: { index: 'index.html', songbook: 'songbook.html' } } },
  test: { environment: 'jsdom', include: ['tests/**/*.test.ts'] },
});
