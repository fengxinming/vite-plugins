# read-cfg-file

[![npm package](https://nodei.co/npm/read-cfg-file.png?downloads=true&downloadRank=true&stars=true)](https://www.npmjs.com/package/read-cfg-file)

[![NPM version](https://img.shields.io/npm/v/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)
[![NPM Downloads](https://img.shields.io/npm/dm/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)
[![Node version](https://img.shields.io/node/v/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)

> 按扩展名读取并解析配置文件的小工具。调用方不需要关心配置文件是 JS、TS 还是 YAML，传路径进去就能拿到解析后的对象。

## 安装

::: code-group

```bash [npm]
npm add read-cfg-file
```
```bash [pnpm]
pnpm add read-cfg-file
```
```bash [yarn]
yarn add read-cfg-file
```

:::

## 使用示例

```ts
import { readCfgFile } from 'read-cfg-file';

// 相对路径以 process.cwd() 为基准
const workspace = await readCfgFile<{ packages: string[] }>('pnpm-workspace.yaml');
console.log(workspace?.packages);

// 也可以直接读 TypeScript 配置文件
const viteConfig = await readCfgFile<Record<string, unknown>>('vite.config.ts');
```

## 支持的格式

| 扩展名 | 解析方式 |
| --- | --- |
| `.js` / `.cjs` | 用 `require()` 加载 |
| `.ts` / `.mts` | 用 `tsx` 的 `tsImport()` 加载，可直接读 TS 语法 |
| `.mjs` | 动态 `import()` 加载 |
| `.json` / `.jsonc` / `.json5` | `json5.parse()`，允许注释和尾逗号 |
| `.yaml` / `.yml` | `js-yaml` 的 `load()` |

## API

```ts
declare function readCfgFile<T = unknown>(configFile: string): Promise<T | undefined>;
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `configFile` | `string` | 配置文件路径。相对路径会基于 `process.cwd()` 补全为绝对路径 |

返回值为解析后的配置对象。扩展名不在上表范围内时返回 `undefined`。

## 返回值的细节

**ES 模块取 default 导出。** 对 `.mjs`、`.ts`、`.mts` 这类模块，如果文件是 `export default { ... }`，返回的就是那个对象本身；如果没有 default 导出，返回整个模块命名空间，此时按需取具名导出：

```ts
// config.mjs
export default { name: 'demo' };
```

```ts
const cfg = await readCfgFile<{ name: string }>('config.mjs');
console.log(cfg?.name); // 'demo'
```

**CommonJS 直接返回 `module.exports`。** `.js` / `.cjs` 走 `require()`，不做 default 兼容处理，因为它们本来就没有 ESM 的 default 语义。

## 注意事项

- `.ts` / `.mts` 依赖 `tsx`，它是 `dependencies` 里的运行时依赖，装完包即可用，无需额外配置 loader 或 `--import` 参数
- `.js` 走 `require()`。在 `"type": "module"` 的包里，如果该文件是 ESM 语法，需要 Node 22 及以上的 `require(esm)` 支持，否则请改用 `.mjs`
- 只做一次性读取与解析，不缓存结果，也不监听文件变化；需要热更新请自行配合 `fs.watch`
- Node 版本要求：`^18.0.0 || ^20.0.0 || >=22.0.0`

## 典型场景

读取 monorepo 根目录的 workspace 配置，用于在脚本里动态决定要处理哪些子包：

```ts
import { readCfgFile } from 'read-cfg-file';

const workspace = await readCfgFile<{ packages: string[] }>('pnpm-workspace.yaml');
const patterns = workspace?.packages ?? [];

for (const pattern of patterns) {
  // 按 pattern 展开子包目录……
  console.log(pattern);
}
```