import { defineConfig } from 'vite-plus';

import pkg from './package.json' with { type: 'json' };
import { toBuiltinModuleRegExps, toDependencyRegExps } from './src';

// 运行时依赖 + vite / esbuild + Node 内置模块，构建与声明共用同一份
const externals = [
  ...toDependencyRegExps([...Object.keys(pkg.dependencies), 'vite', 'esbuild']),
  ...toBuiltinModuleRegExps(),
];

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [],
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es', 'cjs'],
      fileName: '[name]',
    },
    minify: false,
    rolldownOptions: {
      external: externals,
    },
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
    deps: { neverBundle: externals },
    dts: { generator: 'tsrs', dtsOnly: true },
  },
});
