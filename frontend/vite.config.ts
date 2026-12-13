import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Relatif agar aman dimuat dari WebView Capacitor maupun subpath statis.
  base: './',
  server: { host: true, port: 5173 },
  build: { outDir: 'dist', sourcemap: false },
});
