import { defineConfig } from 'vitest/config';

function fromTests(relPath: string): string {
  return new URL(relPath, import.meta.url).pathname;
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@kicad-web-gui/providers/host-eda-core',
        replacement: fromTests('../packages/providers/src/host-eda-core/index.ts'),
      },
      {
        find: '@kicad-web-gui/ui/styles',
        replacement: fromTests('../packages/ui/src/styles/workbench.css'),
      },
      {
        find: '@kicad-web-gui/protocol',
        replacement: fromTests('../packages/protocol/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/core',
        replacement: fromTests('../packages/core/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/engine-wasm',
        replacement: fromTests('../packages/engine-wasm/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/providers',
        replacement: fromTests('../packages/providers/src/index.ts'),
      },
      {
        find: '@kicad-web-gui/ui',
        replacement: fromTests('../packages/ui/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
  },
});
