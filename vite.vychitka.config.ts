import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Страница вычитки для обычного браузера: только vychitka.html, в dist-vychitka рядом с проектом.
// Без плагина bridgeDev (vite.config.ts) — мост секретаря и ключ базы сюда не попадают.
// Собрать: npx vite build --config vite.vychitka.config.ts
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist-vychitka',
    emptyOutDir: true,
    rollupOptions: { input: 'vychitka.html' },
  },
})
