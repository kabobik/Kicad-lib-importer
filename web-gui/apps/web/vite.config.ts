import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function fromRoot(relPath: string): string {
  return new URL(relPath, import.meta.url).pathname;
}

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: '@kicad-web-gui/providers/host-eda-core',
        replacement: fromRoot('../../packages/providers/src/host-eda-core/index.ts'),
      },
      {
        find: '@kicad-web-gui/ui/styles',
        replacement: fromRoot('../../packages/ui/src/styles/workbench.css'),
      },
      {
        find: '@kicad-web-gui/protocol',
        replacement: fromRoot('../../packages/protocol/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/core',
        replacement: fromRoot('../../packages/core/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/engine-wasm',
        replacement: fromRoot('../../packages/engine-wasm/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/providers',
        replacement: fromRoot('../../packages/providers/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/ui',
        replacement: fromRoot('../../packages/ui/src/index.ts'),
      },
    ],
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/react') || id.includes('/node_modules/zustand')) {
            return 'vendor';
          }
          if (id.includes('/node_modules/three')) {
            return 'three';
          }
          if (id.includes('/node_modules/fflate')) {
            return 'archive';
          }
          if (id.includes('/node_modules/sql.js')) {
            return 'sqlite';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  },
  preview: {
    port: 4173,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  },
});
