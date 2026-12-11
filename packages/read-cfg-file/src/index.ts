import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, parse as parsePath, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { load as parseYaml } from 'js-yaml';
import json5 from 'json5';
import { tsImport } from 'tsx/esm/api';

const __require = createRequire(import.meta.url);

function interopDefaultCompat(e: unknown): unknown {
  return e && typeof e === 'object' && 'default' in e ? e.default : e;
}

export async function readCfgFile<T = unknown>(configFile: string): Promise<T | undefined> {
  if (!isAbsolute(configFile)) {
    configFile = resolve(configFile);
  }
  const { ext } = parsePath(configFile);
  let result: T | undefined;

  switch (ext) {
    case '.js':
    case '.cjs':
      result = __require(configFile);
      break;
    case '.ts':
    case '.mts':
      result = interopDefaultCompat(
        await tsImport(pathToFileURL(configFile).href, import.meta.url),
      ) as T;
      break;
    case '.mjs':
      result = interopDefaultCompat(await import(pathToFileURL(configFile).href)) as T;
      break;
    case '.json':
    case '.jsonc':
    case '.json5':
      result = json5.parse(await readFile(configFile, 'utf8'));
      break;
    case '.yaml':
    case '.yml':
      result = parseYaml(await readFile(configFile, 'utf8')) as T;
      break;
  }

  return result;
}
