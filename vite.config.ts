import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const iconsShim = fileURLToPath(new URL('./web/src/components/Icons.tsx', import.meta.url));

export default defineConfig({
  root: 'web',
  base: '/',
  publicDir: false,
  plugins: [react()],
  resolve: {
    alias: {
      react: 'preact/compat',
      'react-dom/test-utils': 'preact/test-utils',
      'react-dom': 'preact/compat',
      'react/jsx-runtime': 'preact/jsx-runtime',
      'lucide-react': iconsShim,
    },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    target: 'es2022',
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/preact')) {
            return 'vendor-preact';
          }
        },
      },
    },
  },
});
