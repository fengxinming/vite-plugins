import { isAbsolute, join } from 'node:path';

import type { Plugin } from 'vite';
import { build } from 'vite';

import type { Options } from './types';

export * from './types';

/*
 * 二次构建的实际执行体，抽到模块作用域：
 * promise/no-promise-in-callback 会把写在插件钩子（回调位置）里的 Promise.all 判为
 * 混用回调与 Promise。这不是误报的借口，把异步逻辑挪出回调位置是最干净的处理方式，
 * 钩子只保留一次 await 调用。
 *
 * The real work lives at module scope: the lint rule flags promise APIs written inside a
 * function sitting in callback position. Moving the async body out is cleaner than
 * suppressing the rule; the hook keeps a single await.
 */
async function runSecondaryBuilds(
  opts: Options,
  originalOutDir: string | undefined,
  error: unknown,
): Promise<void> {
  if (error) {
    return;
  }
  // closeBundle 之前 configResolved 一定跑过；真拿不到 outDir 说明钩子顺序出了问题，
  // 与其带着 undefined 去 join 出一个错路径，不如直接报错。
  if (!originalOutDir) {
    throw new Error('vite-plugin-build-chunk: build.outDir is unknown (configResolved did not run).');
  }

  let buildOptions = opts.build;
  if (!Array.isArray(buildOptions)) {
    buildOptions = [buildOptions];
  }

  await Promise.all(
    buildOptions.map(
      ({
        chunk,
        format,
        logLevel,
        plugins: legacyPlugin,
        resolve: legacyResolve,
        exports,
        name,
        fileName,
        entry,
        formats,
        cssFileName,
        outDir,
        emptyOutDir,
        output,
        ...rest
      }) => {
        if (!formats) {
          formats = [format ?? 'umd'];
        }
        if (!output) {
          output = { exports };
        }

        const { plugins, resolve } = opts;

        return build({
          logLevel: logLevel ?? 'silent',
          configFile: false,
          plugins: plugins ?? legacyPlugin,
          resolve: resolve ?? legacyResolve,
          build: {
            ...rest,
            outDir: outDir ?? originalOutDir,
            emptyOutDir: emptyOutDir ?? false,
            lib: {
              entry:
                entry ??
                (chunk ? (isAbsolute(chunk) ? chunk : join(originalOutDir, chunk)) : chunk),
              name,
              formats,
              fileName,
              cssFileName,
            },
            rolldownOptions: {
              output,
            },
          },
        });
      },
    ),
  );
}

export default function pluginBuildChunk(opts: Options): Plugin {
  let originalOutDir: string | undefined;

  return {
    name: 'vite-plugin-build-chunk',
    apply: 'build',
    enforce: 'post',

    /*
     * configResolved 钩子 — 捕获 Vite 最终配置，记录主构建的输出目录
     * configResolved hook — Captures final Vite config, stores main build outDir
     *
     * 二次构建时 entry 路径是 `${originalOutDir}/${chunk}`，必须在这里拿到真实 outDir
     * The 2nd build entry resolves to `${originalOutDir}/${chunk}`; we need the real outDir here.
     */
    configResolved(config) {
      originalOutDir = config.build.outDir;
    },

    /*
     * closeBundle 钩子 — 主构建完成后，对每个 chunk 并行执行二次构建（lib 模式）
     * closeBundle hook — After main build finishes, runs parallel 2nd builds (lib mode) per chunk
     *
     * @param error 主构建错误；有错误则跳过，避免产物不一致
     *              Main build error; skip on error to avoid inconsistent artifacts.
     */
    async closeBundle(error) {
      await runSecondaryBuilds(opts, originalOutDir, error);
    },
  };
}
