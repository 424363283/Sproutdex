import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const proxy = { '/admin-api': { target: process.env.SPROUT_OPS_URL || 'http://127.0.0.1:8081' } };

export default defineConfig({
  plugins: [react()],
  server: { proxy },
  preview: { proxy },
  build: { rollupOptions: { output: { manualChunks: { react: ['react-dom/client'] } } } },
});
