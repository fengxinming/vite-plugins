# read-cfg-file

[![npm package](https://nodei.co/npm/read-cfg-file.png?downloads=true&downloadRank=true&stars=true)](https://www.npmjs.com/package/read-cfg-file)

[![NPM version](https://img.shields.io/npm/v/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)
[![NPM Downloads](https://img.shields.io/npm/dm/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)
[![Node version](https://img.shields.io/node/v/read-cfg-file.svg?style=flat)](https://npmjs.org/package/read-cfg-file)

> A tiny utility that reads and parses a config file by its extension. The caller does not need to care whether the file is JS, TS or YAML — pass the path and get a parsed object back.

## Installation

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

## Usage

```ts
import { readCfgFile } from 'read-cfg-file';

// Relative paths are resolved against process.cwd()
const workspace = await readCfgFile<{ packages: string[] }>('pnpm-workspace.yaml');
console.log(workspace?.packages);

// It can also read a TypeScript config directly
const viteConfig = await readCfgFile<Record<string, unknown>>('vite.config.ts');
```

## Supported formats

| Extension | How it is parsed |
| --- | --- |
| `.js` / `.cjs` | Loaded with `require()` |
| `.ts` / `.mts` | Loaded with `tsx`'s `tsImport()`, so TS syntax works directly |
| `.mjs` | Loaded with dynamic `import()` |
| `.json` / `.jsonc` / `.json5` | `json5.parse()`, so comments and trailing commas are allowed |
| `.yaml` / `.yml` | `js-yaml`'s `load()` |

## API

```ts
declare function readCfgFile<T = unknown>(configFile: string): Promise<T | undefined>;
```

| Parameter | Type | Description |
| --- | --- | --- |
| `configFile` | `string` | Path to the config file. A relative path is resolved to an absolute one against `process.cwd()` |

Returns the parsed config object. Returns `undefined` when the extension is not in the table above.

## Return value details

**ES modules are unwrapped from `default`.** For `.mjs`, `.ts` and `.mts` files that use `export default { ... }`, the returned value is that object itself. If there is no default export, the module namespace is returned, and you read the named export from it:

```ts
// config.mjs
export default { name: 'demo' };
```

```ts
const cfg = await readCfgFile<{ name: string }>('config.mjs');
console.log(cfg?.name); // 'demo'
```

**CommonJS returns `module.exports` as-is.** `.js` / `.cjs` go through `require()` without default-export interop, because those files never had ESM default semantics.

## Notes

- `.ts` / `.mts` rely on `tsx`, which is a runtime `dependency` of this package — installing the package is enough, no loader or `--import` flag needed
- `.js` goes through `require()`. Inside a `"type": "module"` package, if that file uses ESM syntax you need Node 22+ (`require(esm)` support), otherwise use `.mjs` instead
- It only reads and parses once: no caching and no file watching. Pair it with `fs.watch` yourself if you need live reload
- Node requirement: `^18.0.0 || ^20.0.0 || >=22.0.0`

## Typical use case

Reading the workspace config at the root of a monorepo to decide which packages a script should process:

```ts
import { readCfgFile } from 'read-cfg-file';

const workspace = await readCfgFile<{ packages: string[] }>('pnpm-workspace.yaml');
const patterns = workspace?.packages ?? [];

for (const pattern of patterns) {
  // Expand the pattern into package directories...
  console.log(pattern);
}
```