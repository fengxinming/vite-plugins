/*
 * vite-plugin-combine — 把一组源文件组合成一个统一入口，并接入 Vite 构建
 * vite-plugin-combine — Combines a set of source files into one entry for Vite builds
 *
 * 整体流程 / Overall flow:
 *   1. 解析 cwd、target（纯路径计算，不碰文件系统）
 *   2. config 钩子（插件唯一落盘的地方）：
 *        - glob 出源文件列表（排序 + 排除 target 自身与 .d.ts）
 *        - 渲染组合代码并写入 target（磁盘上真实文件）
 *        - lib 模式：合并进 build.lib.entry
 *        - app 模式：作为额外 input 追加，并显式保留 index.html
 *   3. configResolved：记录 outDir
 *   4. outputOptions：按最终 output 判断"没有声明"是否值得告警
 *   5. buildStart：重扫源文件 + 幂等补写 target（watch 下每轮都跑，新增/删除源文件能跟上）
 *   6. closeBundle：dts 开启时用 tsdown 生成声明、对齐扩展名，然后删除 target
 *
 * 为什么扫描放在 config 里而不是插件工厂 / Why scanning lives in `config`, not the factory:
 *   插件工厂在 vite.config 加载期间执行，此时配置还没解析、cwd 也可能被其它插件改写；
 *   放在 config 里，扫描与写盘发生在同一时刻，看到的是同一份最终配置，也不会在
 *   "只是 import 了插件"的场景下提前产生文件副作用。
 *   The factory runs while the config file is being loaded, before config resolution. Doing the
 *   scan inside `config` keeps scan and write at the same instant, on the same resolved config,
 *   and avoids filesystem side effects just from importing the plugin.
 *
 * 为什么必须落盘 / Why a real file on disk:
 *   Vite / Rolldown 的 entry 必须是磁盘上真实存在的路径，虚拟模块无法作为构建入口；
 *   而声明生成（tsdown / TS）只分析真实文件，所以组合代码必须写入 target。
 *   Vite/Rolldown entries must be real on-disk paths, and declaration emit (tsdown / TS)
 *   only analyses real files, so the combined code has to be written to `target`.
 *
 * 为什么声明在 closeBundle 里单独跑一趟 tsdown / Why tsdown runs as a separate pass:
 *   tsdown 不是 Vite 插件，没有 writeBundle 之类的生命周期钩子可挂，它接受源码入口、
 *   自己建 program 后落盘。放在 closeBundle 里有个额外好处：JS 产物此时已经写完，
 *   watch 每轮都会重新生成声明，不会出现"首轮之后声明不更新"的旧问题。
 *   tsdown is not a Vite plugin — it takes source entries, builds its own program and writes
 *   files, so it cannot join the Vite lifecycle. Running it in closeBundle also fixes the old
 *   "declarations are only emitted on the first build" behaviour under watch.
 */
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { parse, relative, resolve, sep } from 'node:path';

import { globSync } from 'tinyglobby';
import { build as tsdownBuild, type InlineConfig as TsdownConfig } from 'tsdown';
import type { Plugin, Rolldown } from 'vite';
import { banner, toAbsolutePath } from 'vp-runtime-helper';

import {
  appendEntry,
  applyBeforeWrite,
  getCommonParent,
  rebuildInput,
  spliceCode,
  syncDeclarations,
} from './common';
import { logger, PLUGIN_NAME } from './logger';
import type { Options } from './types';

/*
 * 自动生成标记 — 写在 target 首行
 * Auto-generation marker — written as the target's first line
 *
 * 它的唯一作用是让 writeTarget 能区分「自己上次生成的残留」和「用户自己写的同名文件」。
 * 构建被 SIGKILL 强杀时退出钩子也拦不住，残留会留在源码目录；有标记就可以安全覆盖，
 * 没有标记才中断构建。它也顺便告诉用户这个文件不要手改。
 * Its only job: let writeTarget tell its own leftovers apart from user-owned files, so a
 * SIGKILLed build self-heals instead of blocking the next one.
 */
const GENERATED_MARKER = `/* ${PLUGIN_NAME}: auto-generated, do not edit */`;

/*
 * 判断 output 是否可能产生可与声明配对的同名 JS 文件。
 *
 * 这里只用于 closeBundle 里「没有声明时是否告警」：app 默认产物带 hash，
 * 没有同名 '<stem>.js'，不应因为开了 dts 就误报。真正的扩展名对齐仍由
 * syncDeclarations 按 outDir 里的实际文件完成，所以即使这里的模式判断偏保守，
 * 只会在自定义 entryFileNames/chunkFileNames 下少一次告警，不会漏对齐。
 *
 * This only gates the "no declaration emitted" warning. Actual pairing is done by
 * syncDeclarations against real files in outDir, so a conservative pattern check here
 * can only suppress a warning — it cannot skip declaration alignment.
 */
function hasPairableJsOutput(outputOptions: Rolldown.OutputOptions): boolean {
  const patterns = [outputOptions.file, outputOptions.entryFileNames, outputOptions.chunkFileNames];

  for (const pattern of patterns) {
    if (typeof pattern === 'function') {
      return true;
    }
    if (typeof pattern !== 'string') {
      continue;
    }

    const fileName = parse(pattern).base;
    if (!/\.(?:c|m)?js$/i.test(fileName)) {
      continue;
    }
    if (/\[[^\]]*hash[^\]]*\]|\{[^}]*hash[^}]*\}/i.test(fileName)) {
      continue;
    }
    return true;
  }
  return false;
}

export * from './types';

export default function pluginCombine(opts: Options): Plugin | Plugin[] | undefined {
  if (!opts) {
    opts = {} as Options;
  }

  if (opts.enableBanner) {
    banner(PLUGIN_NAME);
  }

  const { src, logLevel } = opts;
  if (logLevel) {
    logger.level = logLevel;
  }

  const cwd = opts.cwd || process.cwd();

  /*
   * 默认值必须是 .ts：vite-plugin-dts 只对 TypeScript 源文件产声明，
   * 默认成 .js 会出现"开了 dts 却拿不到入口声明"，而且不报错。
   * The default must be a .ts path: vite-plugin-dts only emits declarations for TypeScript
   * sources, so a .js default silently yields no entry declaration even with dts enabled.
   */
  const target = opts.target || 'index.ts';
  const absTarget = toAbsolutePath(target, cwd);
  const targetStem = parse(absTarget).name;

  /*
   * 源文件列表 — 由 scan() 填充，工厂阶段为空
   * Source list — filled by scan(), empty during the factory call
   *
   * 排序 + 过滤，保证同一份配置每次产出的顺序一致：
   *   - sort():         glob 底层顺序不稳定，会让产物 hash 与 diff 抖动
   *   - 排除 absTarget: target 由本插件生成，若被 glob 命中会指向自己
   *
   * scan() 不记忆化：config 与每一轮 buildStart 都会重新扫一遍，watch 期间新增 / 删除
   * 源文件才能反映到组合入口。真正的去重交给拼接缓存（文件集合没变就不重拼）。
   * scan() is deliberately not memoised: config and every buildStart round rescan, so files
   * added or removed during watch reach the combined entry; de-duplication happens in the
   * splice cache instead (nothing is re-rendered while the file set is unchanged).
   */
  let files: string[] = [];
  let disabled = false;
  let warnedEmpty = false;

  // src 允许传数组，日志里统一展示成一行，避免模板字面量里塞 string | string[]
  const srcLabel = Array.isArray(src) ? src.join(', ') : src;

  /*
   * glob 的静态目录 — 截到第一个通配符之前，作为 watch 的目录根
   * Static base of each glob — everything before the first magic char, used as the watch root
   *
   * 'src/*.ts' -> <cwd>/src、'src/**\/*.ts' -> <cwd>/src；纯文件路径则回退到它的所在目录。
   * 'src/*.ts' -> <cwd>/src, 'src/**\/*.ts' -> <cwd>/src; a literal path falls back to its dir.
   */
  function watchBaseDirs(): string[] {
    const patterns = Array.isArray(src) ? src : [src];

    return patterns.map((pattern) => {
      const staticPart = pattern.split(/[*?[\]{}]/)[0].replace(/[/\\]+$/, '');
      const abs = resolve(cwd, staticPart || '.');
      return /\.(?:[cm]?[jt]sx?)$/i.test(abs) ? parse(abs).dir : abs;
    });
  }

  function scan(): boolean {
    const next = globSync(src, { cwd, absolute: true, ignore: [absTarget, '**/*.d.ts'] });

    if (!next.length) {
      // watch 下每轮都会扫，空结果只提醒一次，避免刷屏。
      if (!warnedEmpty) {
        logger.warn(`No files found in '${srcLabel}'.`);
        warnedEmpty = true;
      }
      files = [];
      disabled = true;
      return false;
    }

    warnedEmpty = false;
    disabled = false;

    if (next.length !== files.length || next.some((file, i) => file !== files[i])) {
      logger.debug(`Found ${next.length} files in '${srcLabel}':`, next);
    }

    files = next;
    return true;
  }

  /*
   * 拼接结果缓存 — 只缓存 spliceCode，不缓存 beforeWrite 的结果
   * Splice cache — only spliceCode is cached, never the beforeWrite output
   *
   * 分工是刻意的：
   *   - spliceCode 是纯函数，输入只有文件集合与导出策略，缓存它是安全的；
   *   - beforeWrite 是用户函数，可能带副作用，它必须永远跟在拼接之后执行，
   *     所以不进缓存：调用几次就要跑几次，而不是"整份代码只渲染一次"。
   * The split is intentional: spliceCode is pure (file set + export strategy only), so caching
   * it is safe; beforeWrite is user code that may carry side effects, so it always runs right
   * after the splice instead of being frozen into a one-shot rendered string.
   */
  let spliceCache: { key: string; code: string } | undefined;

  // entryRoot 由文件集合决定，文件集合一变就作废，所以跟着 spliceCache 一起维护
  let dtsRoot: string | undefined;

  function spliceModule(): string {
    // 文件集合签名：顺序已在 glob 后排序，直接拼起来比较即可
    const key = files.join('\n');

    if (spliceCache?.key !== key) {
      spliceCache = {
        key,
        code: spliceCode(files, absTarget, opts.exports || 'named', opts.nameExport),
      };
      // 文件集合变了，entryRoot 要跟着重算
      dtsRoot = undefined;
    }

    return spliceCache.code;
  }

  /*
   * 渲染最终代码 — 拼接 + beforeWrite + 生成标记，每次调用都完整走一遍
   * Render final code — splice, beforeWrite and the marker, on every call
   *
   * 不能缓存最终字符串：缓存会让 beforeWrite 与拼接结果脱钩（改了文件集合还写旧文本），
   * 而它本该是"拼接之后立刻执行"的一步。重复调用是允许的、也是预期的。
   * The final string must not be cached: that would detach beforeWrite from the splice result.
   * Repeated calls are allowed and expected.
   */
  function renderCode(): string {
    return `${GENERATED_MARKER}\n${applyBeforeWrite(spliceModule(), opts.beforeWrite)}`;
  }

  /*
   * 进程退出清理 — 写入 target 后绑定，删除 target 后解绑
   * Exit cleanup — bound after writing the target, unbound after removing it
   *
   * 为什么需要：构建被 Ctrl+C / SIGTERM 中断时 closeBundle 不会执行，target 会残留在
   * 源码目录里；下一次构建读到它（内容与本次不同）会被误判成"用户文件"并中断。
   * 这里监听进程退出，在退出前同步删掉。
   * Why: an interrupted build never reaches closeBundle, so the entry stays behind and the
   * next build mistakes it for a user file.
   *
   * 为什么绑之前先解绑：watch 每轮都会重写 target，重复 process.on 会累积监听器
   * （MaxListenersExceededWarning），旧闭包也会一直持有上一轮的 absTarget。
   * Unbind first: watch rewrites the target every round; repeated process.on leaks listeners.
   */
  let exitCleanup:
    | {
        onExit: () => void;
        onSignal: (signal: NodeJS.Signals) => void;
      }
    | undefined;

  function unbindExitCleanup(): void {
    const fn = exitCleanup;

    if (!fn) {
      return;
    }

    process.off('exit', fn.onExit);
    process.off('SIGINT', fn.onSignal);
    process.off('SIGTERM', fn.onSignal);
    exitCleanup = undefined;
  }

  function bindExitCleanup(): void {
    unbindExitCleanup();

    const onExit = (): void => {
      try {
        rmSync(absTarget, { force: true });
      } catch {
        // 退出阶段尽力而为：清理失败不能改变退出码。
      }
    };

    /*
     * 信号事件必须用独立 handler：
     *   1. 注册 SIGINT / SIGTERM 监听会移除 Node 的默认退出行为
     *      （文档：its default behavior will be removed, Node.js will no longer exit），
     *      所以必须自己调 process.exit；
     *   2. 'exit' 事件的参数是退出码（number），与信号无关 —— 两者共用一个签名
     *      会把退出码当成 signal 处理。
     * Separate handlers: a signal listener disables Node's default exit, so we must exit
     * ourselves; 'exit' receives an exit code, not a signal.
     */
    const onSignal = (signal: NodeJS.Signals): void => {
      onExit();
      process.exit(signal === 'SIGINT' ? 130 : 143);
    };

    exitCleanup = { onExit, onSignal };
    process.once('exit', onExit);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  /*
   * writeTarget — 幂等写入组合入口
   * writeTarget — Idempotently writes the combined entry
   *
   * 两条规则：
   *   1. 只拒绝"不是本插件生成的文件"：内容一致说明是上次中断留下的残留，直接复用，
   *      否则一次残留会让插件永久起不来；
   *   2. 内容一致就不写：watch 每轮都会调用它，无条件 writeFileSync 会更新 mtime，
   *      被 watcher 当成源码变更触发下一轮，形成无限重建。
   * Two rules:
   *   1. Only reject files NOT generated by us — identical content means a leftover from an
   *      interrupted build, which is reused so a single leftover cannot block startup forever;
   *   2. Never write when content is unchanged: it runs every watch round, and an unconditional
   *      write bumps mtime, which the watcher reports as a change and loops forever.
   */
  function writeTarget(): string {
    const code = renderCode();

    if (existsSync(absTarget)) {
      const previous = readFileSync(absTarget, 'utf-8');

      if (previous === code) {
        bindExitCleanup();
        return code;
      }

      /*
       * 上一次构建被 SIGKILL 强杀（退出钩子也拦不住）时留下的残留：
       * 只要带我们的生成标记，就是自己的产物，可以安全覆盖。
       * 没有标记的才可能是用户文件，必须中断构建而不是覆盖。
       * A leftover from a SIGKILLed build still carries our marker, so it is safe to
       * overwrite; anything without the marker may be user code and must abort.
       */
      if (!previous.includes(GENERATED_MARKER)) {
        throw new Error(
          `File '${absTarget}' already exists and was not generated by ${PLUGIN_NAME}. ` +
            'Choose a different `target` or remove that file.',
        );
      }
    }

    writeFileSync(absTarget, code, 'utf-8');
    bindExitCleanup();
    return code;
  }

  let outDir = 'dist';
  let hasPairableOutput = false;

  /*
   * 声明入口 — 以"源文件 + 组合入口"的公共父目录为根，保留源码目录结构
   * Declaration entries — rooted at the common parent of sources + combined entry
   *
   * tsdown 的 entry 是"输出名 -> 源文件"的映射，键决定产物落在 outDir 的哪个位置。
   * 直接传文件数组会让 src/util/a.ts 变成 dist/a.d.ts，与 JS 产物的目录结构错位；
   * 以公共父目录为根算相对路径，等价于 vite-plugin-dts 的 entryRoot 推断。
   * tsdown's `entry` maps output name -> source file. Passing a bare array flattens
   * src/util/a.ts into dist/a.d.ts, which no longer sits next to its JS output; deriving keys
   * from the common parent reproduces what vite-plugin-dts inferred as `entryRoot`.
   *
   * 只能在 scan() 之后算，所以延迟到第一次用到时求值。
   * It can only be computed after scan(), so it is resolved lazily on first use.
   */
  function getDtsRoot(): string {
    dtsRoot ??= getCommonParent(files.concat(absTarget));
    return dtsRoot;
  }

  /*
   * .cts 不能直接作为 rolldown 入口：扩展名让它被当成 CJS 模块解析，
   * 而组合代码是 ESM 语法，两种 format 下都会报 "Cannot use export statement outside a module"。
   * 声明趟改用同目录下的 .ts 代理文件（内容完全一致），产出 .d.ts 后再由 syncDeclarations
   * 复制成 .d.cts / .d.mts，与 apply 时的扩展名配对规则保持一致。
   * `.cts` cannot be a rolldown entry: the extension makes rolldown parse it as CJS while the
   * combined code is ESM, which fails under both formats. The declaration pass uses an
   * identically-named `.ts` proxy next to it, and syncDeclarations derives the other suffixes.
   */
  const proxyFiles: string[] = [];

  function toEntryKey(file: string): string {
    return relative(getDtsRoot(), file)
      .split(sep)
      .join('/')
      .replace(/\.(?:[cm]?ts|tsx)$/i, '');
  }

  function createProxy(file: string): string {
    const proxy = file.replace(/\.cts$/i, '.__combine_dts.ts');

    /*
     * 代理文件是我们自己生成的中间产物，同名文件已存在说明它是用户的东西：
     * 覆盖会毁掉用户源码，而静默复用会拿到过期内容，两种都不能接受，直接报错。
     * The proxy is our own scratch file, so an existing file with that name belongs to the
     * user: overwriting destroys source, reusing it risks stale content, so refuse loudly.
     */
    if (existsSync(proxy)) {
      throw new Error(
        `Proxy file '${proxy}' already exists and blocks declaration emit for '${file}'. ` +
          'Rename or remove it.',
      );
    }

    writeFileSync(proxy, readFileSync(file, 'utf-8'), 'utf-8');
    proxyFiles.push(proxy);
    return proxy;
  }

  /*
   * 按源文件扩展名分组：声明后缀由源文件类型决定（.ts -> .d.ts / .mts -> .d.mts / .cts -> .d.cts），
   * 而 tsdown 的 outExtensions 是整趟生效的，所以每类各跑一趟。
   * tsdown's outExtensions applies to the whole pass, so entries are grouped by source
   * extension and each group gets its own pass.
   */
  const dtsPasses = [
    { match: /\.tsx?$/i, extension: '.d.ts' },
    { match: /\.mts$/i, extension: '.d.mts' },
    { match: /\.cts$/i, extension: '.d.cts' },
  ];

  function collectEntries(match: RegExp, extension: string): Record<string, string> {
    const entries: Record<string, string> = {};
    const owners = new Map<string, string>();

    for (const file of files.concat(absTarget)) {
      if (!match.test(file)) {
        continue;
      }

      const key = toEntryKey(file);
      // 键去掉了扩展名，src/a.ts 与 src/a.tsx 会撞成同一个产物名，后者静默覆盖前者。
      // Keys drop the extension, so src/a.ts and src/a.tsx collide and the latter wins silently.
      const owner = owners.get(key);

      if (owner !== undefined) {
        throw new Error(
          `Declaration entries collide: '${owner}' and '${file}' both emit '${key}'. ` +
            'Rename one of them.',
        );
      }
      owners.set(key, file);

      const source = extension === '.d.cts' ? createProxy(file) : file;
      // 键永远取自原文件：代理文件名只用于绕过 rolldown 的 .cts 解析限制，
      // 不能漏进产物名，否则会生成 'x.__combine_dts.d.cts' 这种错位声明。
      // The key always comes from the original file; the proxy name only exists to dodge
      // rolldown's `.cts` parsing, so it must never leak into the emitted file name.
      entries[key] = source;
    }
    return entries;
  }

  /*
   * emitDeclarations — 用 tsdown 逐组跑"只出声明"的构建
   * emitDeclarations — Runs one declaration-only tsdown build per group
   *
   * format 固定 'esm'：cjs 格式下 rolldown-plugin-dts 直接拒绝打包声明。
   * 顶层 outExtensions 钉住声明后缀，且 esm 趟不会顺手吐出 JS。
   * format is pinned to 'esm' (cjs format rejects dts bundling), and the top-level
   * outExtensions pins the declaration suffix while the esm pass emits no JS.
   */
  async function emitDeclarations(): Promise<void> {
    const userOptions = opts.dts === true ? {} : { ...opts.dts };
    const nested = userOptions.dts;

    try {
      for (const { match, extension } of dtsPasses) {
        const entry = collectEntries(match, extension);

        if (!Object.keys(entry).length) {
          continue;
        }

        const options: TsdownConfig = {
          logLevel: 'silent',
          // 用户配置先展开，固定项在后面覆盖：cwd / outDir / clean / format / unbundle
          // 由本插件接管，用户传同名键不能反向关掉 clean:false 或换成 cjs 导致声明失败。
          // User options spread first so the pinned fields below win: clean:false keeps the
          // main build's JS, and format:esm is required for declaration bundling.
          ...userOptions,
          cwd,
          outDir,
          clean: false,
          format: 'esm',
          unbundle: true,
          entry,
          // 声明后缀由分组决定，其余后缀由 syncDeclarations 复制产生，避免两套内容不一致。
          outExtensions: () => ({ dts: extension }),
          // entry 与 dtsOnly 由插件接管，用户配置只能补充其余 dts 选项。
          dts: { ...(typeof nested === 'object' ? nested : {}), dtsOnly: true },
        };

        logger.debug(`tsdown (${extension}) entry:`, entry);
        await tsdownBuild(options);
      }
    } finally {
      for (const proxy of proxyFiles) {
        rmSync(proxy, { force: true });
      }
      proxyFiles.length = 0;
    }
  }

  /*
   * viteCombine 插件对象 — 核心执行逻辑
   * viteCombine plugin object — Core execution logic
   *
   * enforce 默认 'post'：确保在其它改写 lib.entry 的插件之后再合并
   *                      Defaults to 'post' to merge after other plugins modify lib.entry
   */
  const viteCombine = {
    name: PLUGIN_NAME,
    enforce: 'enforce' in opts ? opts.enforce : 'post',
    apply: opts.apply,

    /*
     * config 钩子 — 扫描源文件 + 落盘组合入口 + 注册构建入口
     * config hook — Scans sources, writes the combined entry and registers build entries
     *
     * 扫描与写盘都放在这里：
     *   - config 是配置解析阶段，此时 cwd / root 已确定，比工厂阶段更可靠；
     *   - config 又是所有 buildStart 之前唯一一定会执行的钩子，只有此刻文件已在磁盘上，
     *     后续的声明生成（tsdown / TS）才能在它自己的构建里读到组合入口。
     * Scan and write both live here: config is the first hook with a settled cwd/root, and it is
     * the only hook guaranteed to run before every buildStart, so the entry exists on disk in
     * time for the declaration pass.
     */
    async config(config) {
      /*
       * 即使此刻没有源文件也要注册入口：config 在 watch 下只跑一次，若此时早退，
       * 后续 buildStart 才发现的新文件永远进不了 input（构建入口已固定）。
       * 先写入占位的空模块即可让 target 留在模块图里，新增源文件后 buildStart
       * 重写 target，Vite 检测到变化触发重建，新文件随之进入构建。
       * scan() 内部已对空结果告警一次。
       * Always register the entry even with no sources yet: config runs once under watch,
       * so an early return here would keep later-added files out of the fixed input.
       * A placeholder empty module keeps target in the graph until buildStart rewrites it.
       */
      scan();

      const code = writeTarget();
      logger.debug(`Result:\n${code}`);

      const inputs = files.concat(absTarget);
      const build = config.build;
      const lib = build?.lib;

      /*
       * lib 模式：合并进 build.lib.entry，保留用户已有的 key 与顺序
       * Lib mode: merge into build.lib.entry, preserving the user's keys and order
       */
      if (lib) {
        const original = typeof lib === 'object' ? lib.entry : undefined;
        logger.debug('Original `lib.entry`:', original);

        const entry = rebuildInput(original, inputs);
        logger.debug('New `lib.entry`:', entry);
        return { build: { lib: { entry } } };
      }

      /*
       * app 模式：作为额外 input 追加，绝不碰 build.lib
       * App mode: append as an extra input, never touch build.lib
       *
       * 一旦设置了 input，vite 就不再回退到默认的 index.html，所以必须显式带上它；
       * 但 index.html 不存在时不能凭空注入，否则整个构建会因为找不到入口而失败。
       * Once `input` is set, Vite no longer falls back to index.html, so it must be included
       * explicitly; but it must not be injected when missing, or the build fails outright.
       */
      const root = config.root ? resolve(cwd, config.root) : cwd;

      let baseInput = build?.rolldownOptions?.input ?? build?.rollupOptions?.input;
      if (!baseInput) {
        const indexHtml = resolve(root, 'index.html');

        if (existsSync(indexHtml)) {
          baseInput = { index: indexHtml };
        }
      }

      const input = appendEntry(baseInput, targetStem, absTarget);

      logger.debug('Build input:', input);
      return { build: { rolldownOptions: { input } } };
    },

    /*
     * configResolved 钩子 — 记录最终 outDir
     * configResolved hook — Captures outDir
     *
     * outDir 只有在配置解析完成后才是最终值。
     * outDir is only final after resolution.
     */
    configResolved(config) {
      outDir = config.build.outDir;
    },

    /*
     * outputOptions 钩子 — 逐个 output 记录是否存在可配对的文件名
     * outputOptions hook — Marks whether any output can be paired with declarations
     *
     * Rolldown 对每个 output 都调用一次（lib.formats 展开或用户 output 数组）；
     * 只要有一个 output 产出同名 '<stem>.js/.mjs/.cjs'，closeBundle 就需要对齐声明。
     */
    outputOptions(outputOptions: Rolldown.OutputOptions) {
      if (opts.dts && hasPairableJsOutput(outputOptions)) {
        hasPairableOutput = true;
      }
      return null;
    },

    /*
     * buildStart 钩子 — 每轮构建前补齐组合入口，并重置本轮 output 标记
     * buildStart hook — Re-creates the combined entry and resets per-round output flag
     *
     * config 在 watch 下只跑一次，若入口文件在两次构建之间被删掉（手动删除、上次中断），
     * 下一轮会因 entry 缺失而失败。buildStart 与 closeBundle 同频，在这里补写即可自愈。
     * `config` runs once under watch, so a deleted entry would break the next round.
     * buildStart runs as often as closeBundle, making the rewrite self-healing.
     */
    buildStart() {
      hasPairableOutput = false;

      /*
       * watch 下必须显式盯住 glob 的静态目录：
       * rolldown 只监听模块图里的文件，新增的源文件还没进图，不盯目录就永远等不到重建，
       * 也就没有机会重新扫描。
       * Under watch the glob's static base must be watched explicitly: rolldown only watches
       * files already in the module graph, so a newly added source would never trigger a rebuild.
       */
      if (this.meta.watchMode) {
        for (const dir of watchBaseDirs()) {
          this.addWatchFile(dir);
        }
      }

      /*
       * 没有源文件时：
       *   - watch：config 写下的占位模块必须留着，否则新增源文件时入口已不在模块图里；
       *   - 一次性构建：glob 写错了就该当场失败。继续往下走只会产出一个空模块，
       *     构建"成功"、产物是空的，反而最难排查，所以先删掉占位文件再抛错。
       * No sources: under watch the placeholder must stay (the entry has to remain in the
       * module graph); for a one-off build a wrong glob must fail here instead of producing an
       * empty module that looks like a successful build.
       */
      if (!scan()) {
        if (this.meta.watchMode) {
          return;
        }

        rmSync(absTarget, { force: true });
        unbindExitCleanup();
        throw new Error(
          `No files found in '${srcLabel}'. ` +
            '`src` matched nothing, so the combined entry would be empty. ' +
            'Fix the glob or remove the plugin.',
        );
      }

      writeTarget();
    },

    /*
     * closeBundle 钩子 — 生成声明、对齐扩展名，并清理组合入口
     * closeBundle hook — Emits declarations, aligns extensions and cleans up the entry
     *
     * 为什么在 closeBundle：tsdown 是独立构建，必须等 JS 产物全部落盘之后再跑，
     *                       这样 syncDeclarations 才能按真实存在的 JS 文件补齐声明后缀。
     * Why closeBundle: tsdown is a separate build and must run after the JS outputs exist,
     * so syncDeclarations can pair declarations with the JS files that are really there.
     */
    async closeBundle() {
      /*
       * 没有源文件时跳过声明生成（无入口可产），但 target 占位模块已经落盘，
       * 仍需走到下面的清理逻辑把它删掉，避免空文件残留。
       * No sources: skip declaration emit (nothing to derive), but the placeholder
       * target is already on disk, so fall through to cleanup below.
       */

      /*
       * 清理放进 finally：tsdown 失败时异常会直接抛出 closeBundle，若清理写在后面，
       * target 就永久留在源码目录里（带标记，下次还能复用，但工作区是脏的）。
       * Cleanup lives in `finally`: when tsdown throws, the rest of closeBundle is skipped and
       * the target would stay behind in the source tree.
       */
      try {
        /*
         * 只要开了 dts 就尝试生成：不依赖 build.lib，手动配置 output 一样覆盖。
         * syncDeclarations 只会在 outDir 里真的存在同名 JS 时才复制声明，
         * 所以 app 默认带 hash 的产物不会因此被误判成"未产出声明"。
         * 只有可配对 output 且确实没有声明时才告警，避免 app 模式的误导提示。
         * Always emit when dts is enabled, regardless of build.lib.
         * syncDeclarations only copies when a matching JS file really exists, so hashed
         * app chunks are unaffected; the warning is limited to pairable outputs.
         */
        if (opts.dts && !disabled) {
          await emitDeclarations();

          const declarations = syncDeclarations(outDir);

          if (declarations.length) {
            logger.debug('Declarations:', declarations);
          } else if (hasPairableOutput) {
            logger.warn(
              `No declaration emitted in '${outDir}'. ` +
                "Check that 'target' has a TypeScript extension ('.ts', '.mts', or '.cts') " +
                'and that tsdown can resolve a tsconfig for it.',
            );
          }
        }
      } finally {
        /*
         * watch 下保留入口：下一轮构建开始时它必须还在，tsdown 建 program 时才能读到。
         * 进程退出后的残留由 writeTarget 的内容比对兜底（内容一致即复用）。
         * Keep it under watch: the next round needs it on disk before the declaration pass.
         * Leftovers after the process exits are covered by writeTarget's content check.
         */
        if (!this.meta.watchMode) {
          /*
           * 同步删除：异步 unlink 在进程先退出时不保证执行，入口会残留在源码目录。
           * Delete synchronously: an async unlink may never run if the process exits first,
           * leaving the entry behind inside the source tree.
           */
          if (existsSync(absTarget)) {
            unlinkSync(absTarget);
            logger.debug(`'${absTarget}' has been removed.`);
          }

          // target 已经删掉，退出清理钩子没有存在意义，解绑避免监听器泄漏。
          unbindExitCleanup();
        }
      }
    },
  } as Plugin;

  /*
   * 只返回本插件：声明不再以 Vite 插件的形式挂在构建里。
   * Return this plugin only: declarations are no longer a plugin inside the build.
   */
  return viteCombine;
}
