import pluginExternal from 'vite-plugin-external';
import { defineConfig } from 'vite-plus';

import pkg from './package.json' with { type: 'json' };
import { VIRTUAL_MOCK_ROUTES } from './src/lib/constants.ts';

export default defineConfig({
  plugins: [
    pluginExternal({
      apply: 'build',
      nodeBuiltins: true,
      externalizeDeps: Object.keys(pkg.dependencies).concat(
        'vite',
        'axios',
        pkg.name,
        VIRTUAL_MOCK_ROUTES,
      ),
    }),
  ],
  build: {
    lib: {
      entry: {
        index: 'src/index.ts',
        'axios-adapter': 'src/axios-adapter.ts',
        'mock-client': 'src/mock-client.ts',
      },
      formats: ['es'],
      fileName: '[name]',
    },
    minify: false,
  },

  // JS 由 vp build 产出，pack 只负责生成声明
  pack: {
    entry: ['src/**/*.ts'],
    format: 'esm',
    unbundle: true,
    clean: false,
    target: 'esnext',
    tsconfig: './tsconfig.dts.json',
    outExtensions: () => ({ dts: '.d.ts' }),
    // vite 的类型会牵出 esbuild 等内建声明，必须整体外部化，否则 tsrs 会去内联它们
    deps: { neverBundle: [/^vite(\/|$)/, /^esbuild(\/|$)/, /^node:/] },
    dts: { generator: 'tsrs', dtsOnly: true },
  },
});
