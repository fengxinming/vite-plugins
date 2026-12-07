import { defineConfig } from 'vite';
import pluginCombine from 'vite-plugin-combine';

/**
 * 示例 7：非 lib 模式 + 自定义 output
 *
 * 覆盖声明配对不能依赖 build.lib 的场景：这里没有 build.lib，
 * 只有 rolldownOptions.output.entryFileNames 把入口产成 '.mjs'，
 * dts 阶段仍需补出配套的 '.d.mts'。
 */
export default defineConfig({
  plugins: [
    pluginCombine({
      src: ['src/util/*.ts', '!src/util/typings.ts'],
      target: 'src/combine.7.ts',
      nameExport: true,
      dts: true
    })
  ],
  build: {
    outDir: 'dist/7',
    minify: false,
    rolldownOptions: {
      output: {
        entryFileNames: '[name].mjs'
      }
    }
  }
});
