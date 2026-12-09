import pluginExternal from 'vite-plugin-external';
import { defineConfig } from 'vite-plus';

import pkg from './package.json' with { type: 'json' };

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    // pluginExternal is only needed for `vite build` (to keep runtime deps
    // out of the published bundle). Restricting it to apply:'build' keeps
    // it from hijacking module resolution under vitest (which runs in
    // 'serve' mode) — otherwise it rewrites the bare `vite` import to the
    // dev-server virtual id /@id/vite and breaks test loading.
    // pluginExternal 只在 `vite build` 时需要（把运行时依赖排除出发布产物）。
    // 限制为 apply:'build' 避免它在 vitest（serve 模式）下劫持模块解析——
    // 否则会把裸 `vite` import 改写成 dev server 虚拟 id /@id/vite，导致
    // 测试加载失败。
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
