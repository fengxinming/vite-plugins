import pluginExternal from 'vite-plugin-external';
import { defineConfig } from 'vite-plus';

import pkg from './package.json' with { type: 'json' };

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    pluginExternal({
      apply: 'build',
      nodeBuiltins: true,
      externalizeDeps: Object.keys(pkg.dependencies).concat('vite'),
    }),
  ],
  build: {
    lib: {
      entry: 'src/index.ts',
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
