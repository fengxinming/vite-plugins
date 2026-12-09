import pluginExternal from 'vite-plugin-external';
import { defineConfig } from 'vite-plus';

import pkg from './package.json' with { type: 'json' };

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    pluginExternal({
      apply: 'build',
      nodeBuiltins: true,
      // 'vite' is a dev-only peer that must stay external when building the
      // dist, but resolvable at runtime during tests. 'externalizeDeps' is
      // wired only for the 'build' command, so listing 'vite' here keeps it
      // out of the bundle WITHOUT externalising it in vitest's dev server
      // (vp-runtime-helper imports `vite` at runtime, so externalising it
      // would break loading src/ under tests).
      // vite 是 dev 依赖，构建 dist 时必须外部化，但测试时需要可解析。
      // externalizeDeps 仅在 build 命令生效，把 vite 放这里既能避免打包进
      // 产物，又不会在 vitest 的 dev server 阶段把它标成 external
      // （vp-runtime-helper 运行时 import vite，external 化会导致 src 无法加载）。
      externalizeDeps: [...Object.keys(pkg.dependencies), 'vite'],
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
