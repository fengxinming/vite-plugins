import { builtinModules } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';

import figlet from 'figlet';
import { normalizePath } from 'vite';

const escapeRegexRE = /[-/\\^$*+?.()|[\]{}]/g;
export function escapeRegex(str: string): string {
  return str.replace(escapeRegexRE, '\\$&');
}

/**
 * 模块名 → 「自身 + 任意子路径」匹配正则。
 *
 * nodePrefix 为 true 时额外容许 `node:` 前缀（Node 内置模块两种写法都存在）。
 */
function toModuleRegExp(name: string, nodePrefix = false): RegExp {
  const prefix = nodePrefix ? '(?:node:)?' : '';
  return new RegExp(`^${prefix}${escapeRegex(name)}(?:/.+)*$`);
}

/**
 * Node 内置模块列表转正则数组：`fs` / `node:fs` / `fs/promises` / `node:fs/promises` 均命中。
 */
export function toBuiltinModuleRegExps(): RegExp[] {
  return builtinModules.map((builtinModule) => toModuleRegExp(builtinModule, true));
}

/**
 * 依赖名转正则数组，子路径一并命中（`antd` → `antd/es/button`）。
 * 已经是正则的条目原样返回，不再包裹。
 */
export function toDependencyRegExps(deps: Array<string | RegExp>): RegExp[] {
  return deps.map((dep) => (types.isRegExp(dep) ? dep : toModuleRegExp(dep)));
}


export function banner(text: string, opts?: any): void {
  // eslint-disable-next-line no-console
  console.log(figlet.textSync(text, opts));
}

export function toAbsolutePath(pth: string, cwd: string): string {
  if (!isAbsolute(pth)) {
    pth = join(cwd, pth);
  }
  return normalizePath(pth);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export * from './colorful';
export * from './depsCache';
export * from './devServer';
export * from './getValue';
export * from './hash';
export * from './logger';
export * from './time';
export * from './version';
export type { Logger, LogLevel } from 'base-log-factory';
