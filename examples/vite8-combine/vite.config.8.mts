import { defineConfig } from 'vite';
import pluginCombine from 'vite-plugin-combine';

/**
 * 示例 8：.mts 源码 + lib 模式
 *
 * TypeScript 对 .mts 源码产出 '.d.mts' 声明；syncDeclarations 现在会把它
 * 也纳入统计，并在存在同名 '.js' 产物时补齐 '.d.ts'。
 */
export default defineConfig({
  plugins: [
    pluginCombine({
      src: ['src/mts-util/*.mts'],
      target: 'src/combine.8.mts',
      dts: true
    })
  ],
  build: {
    outDir: 'dist/8',
    minify: false,
    lib: {
      entry: [],
      formats: ['es'],
      fileName: '[name]'
    }
  }
});
