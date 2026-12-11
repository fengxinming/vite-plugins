import { defineConfig } from 'vite-plus';
import { toBuiltinModuleRegExps, toDependencyRegExps } from 'vp-runtime-helper';

import pkg from './package.json' with { type: 'json' };

// 构建产物与声明共用同一份外部化清单：依赖 + vite / esbuild + Node 内置模块
const externals = [...toDependencyRegExps([...Object.keys(pkg.dependencies), 'vite', 'esbuild']), ...toBuiltinModuleRegExps()];

// https://vitejs.dev/config/
export default defineConfig({
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: '[name]',
    },
    minify: false,
    rolldownOptions: { external: externals },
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
  test: {
    // Tests live OUTSIDE src/ to keep production code clean.
    // 测试文件独立放在 test/ 下，和生产代码分离。
    include: ['test/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
    },
  },
});
