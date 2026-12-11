import { defineConfig } from 'vite-plus';
import { toBuiltinModuleRegExps, toDependencyRegExps } from 'vp-runtime-helper';

import pkg from './package.json' with { type: 'json' };

const externals = toDependencyRegExps(Object.keys(pkg.dependencies).concat('vite')).concat(
  toBuiltinModuleRegExps(),
);

// https://vitejs.dev/config/
export default defineConfig({
  pack: {
    entry: ['src/**/*.ts'],
    format: 'esm',
    unbundle: true,
    clean: false,
    target: 'esnext',
    tsconfig: './tsconfig.dts.json',
    outExtensions: () => ({ dts: '.d.ts' }),
    // vite 的类型会牵出 esbuild 等内建声明，必须整体外部化，否则 tsrs 会去内联它们
    deps: { neverBundle: externals },
    dts: { generator: 'tsrs', dtsOnly: true },
  },
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: '[name]',
    },
    minify: false,
    rolldownOptions: {
      external: externals,
    },
  },
});
