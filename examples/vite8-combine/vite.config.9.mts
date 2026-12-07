import { defineConfig } from 'vite';
import pluginCombine from 'vite-plugin-combine';

/**
 * 示例 9：.cts target + 普通 .ts 源码
 *
 * TypeScript 对 .cts target 产出 '.d.cts' 声明；syncDeclarations 现在会把它
 * 也纳入统计，并在存在同名 '.js' 产物时补齐 '.d.ts'。
 * 源码保持 .ts，避免 Vite 在 dev/build 中处理 extensionless .cts specifier。
 */
export default defineConfig({
  plugins: [
    pluginCombine({
      src: ['src/util/*.ts', '!src/util/typings.ts'],
      target: 'src/combine.9.cts',
      dts: true
    })
  ],
  build: {
    outDir: 'dist/9',
    minify: false,
    lib: {
      entry: [],
      formats: ['es'],
      fileName: '[name]'
    }
  }
});
