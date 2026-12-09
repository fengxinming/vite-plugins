# Options


> Type definitions copied verbatim from the plugin TypeScript source:
>
```ts
import type { ConfigEnv, UserConfig } from 'vite';
import type { InlineConfig as TsdownConfig } from 'tsdown';
import type { LogLevel } from 'vp-runtime-helper';

export type { LogLevel };

export type NameExport = (name: string, filePath: string) => string;

export interface Options {
  /**
   * Path to the files to be combined, supports glob patterns.
   *
   * 需要合并的文件路径，支持 glob 模式。
   */
  src: string | string[];
  /**
   * Path to the target file after combination.
   *
   * 合并后的目标文件路径。
   *
   * This file is managed by the plugin: written at build start, removed after the build,
   * and kept across rebuilds in watch mode. Its first line carries a generated marker, so a
   * leftover from a killed process is safely overwritten on the next build; if a file with
   * the same path already exists without the marker (i.e. your own file), the build aborts
   * instead of overwriting it.
   *
   * 该文件由插件自动生成：构建开始时写入、构建结束后删除，watch 模式下跨轮保留。
   * 文件首行带生成标记，进程被强杀留下的残留会在下次构建时被识别并覆盖；
   * 若同名文件已存在且不带标记（即用户自己的文件），构建会中断而不是覆盖它。
   *
   * @default 'index.ts'
   */
  target?: string;

  /**
   * Custom function or boolean value for controlling the generation of export names.
   *
   * 自定义导出名称的函数或布尔值，用于控制导出名称的生成方式。
   */
  nameExport?: NameExport | boolean;

  /**
   * Exported module types.
   *
   * 导出的模块类型
   *
   * @default 'named'
   */
  exports?: 'named' | 'default' | 'both' | 'all' | 'none';

  /**
   * The value of enforce can be either `"pre"` or `"post"`, see more at https://vitejs.dev/guide/api-plugin.html#plugin-ordering.
   *
   * 强制执行顺序，`pre` 前，`post` 后，参考 https://cn.vitejs.dev/guide/api-plugin.html#plugin-ordering。
   */
  enforce?: 'pre' | 'post';

  /**
   * Apply the plugin only for serve or build, or on certain conditions.
   *
   * 应用插件仅在 serve 或 build 时，或满足某些条件的情况下。
   */
  apply?: 'serve' | 'build' | ((this: void, config: UserConfig, env: ConfigEnv) => boolean);

  /**
   * Current Working Directory.
   *
   * 当前工作目录
   */
  cwd?: string;

  /**
   * Log level
   *
   * 输出日志等级
   */
  logLevel?: LogLevel;

  /**
   * Handle code before writing to the file.
   *
   * 写入文件前处理代码字符串
   */
  beforeWrite?: (code: string) => string | null | undefined;

  /**
   * Whether to output the banner
   *
   * 是否输出 banner
   */
  enableBanner?: boolean;

  /**
   * Whether to generate d.ts files; an object is used as tsdown options.
   *
   * 是否生成 d.ts 文件；传对象时按 tsdown 的 `InlineConfig` 处理。
   *
   * Declarations are emitted by tsdown as a separate pass after the bundle is written.
   * The object form is spread into the tsdown top-level config, so every option except the
   * ones the plugin pins or fills in (`entry` / `outExtensions` / `dts.dtsOnly` / `cwd` /
   * `outDir` / `format` / `unbundle` / `clean`) can be passed, e.g. `tsconfig`, `external`,
   * `dts.first`. Pinned keys win over the user value, so overriding them has no effect.
   * Options written for `vite-plugin-dts` (`include` / `entryRoot` / `afterBuild` …) no longer
   * apply: entries are read from `entry` only, and the declaration root is derived from the
   * common parent of the sources and the combined entry.
   *
   * 声明由 tsdown 在打包结束后单独生成。对象形式会展开进 tsdown 顶层配置，
   * 因此除插件接管或钉死的 `entry` / `outExtensions` / `dts.dtsOnly` / `cwd` / `outDir` /
   * `format` / `unbundle` / `clean` 外，其余选项都可传，例如 `tsconfig`、`external`、
   * `dts.first`；被钉死的键以插件值为准，传了同名键不生效。
   * `vite-plugin-dts` 时代的 `include` / `entryRoot` / `afterBuild` 等选项不再生效：
   * 入口只认 `entry`，声明根目录由源文件与组合入口的公共父目录推导。
   *
   * 例：`dts: { tsconfig: './tsconfig.dts.json' }`
   */
  dts?: boolean | TsdownConfig;
}
```
