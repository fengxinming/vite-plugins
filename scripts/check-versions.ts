#!/usr/bin/env node
/*
 * check-versions — 检查 plugins / packages 下各包的导出配置与版本号
 * check-versions — Validates exports and version bumps for plugins / packages
 *
 * 版本号规则 / Version rule:
 *   1. 取 git diff（含未跟踪的新文件），只看会影响 npm 上那份包的内容：
 *        - plugins/<name>/src/** 与 packages/<name>/src/**（源码）；
 *        - 包根目录的 README.md（会被打进步包里）；
 *        - 包根目录的 package.json，但只在"发布相关字段"真的变了时才算
 *          （exports / files / dependencies / engines … 变了要升；scripts、devDependencies 变了不算）。
 *   2. 上面任意一项有改动，就把该包 package.json 的版本号和 npm 上已发布的 latest 比：
 *        - 相同  → 没升版本，报错；
 *        - 高于  → 通过；
 *        - 低于  → 报错（本地版本落后于线上）；
 *   3. 测试、示例、CI、文档站这类不会进包的内容，不要求升版本。
 *
 * 导出配置规则 / Exports rule:
 *   exports（以及 main / module / types）里的每个路径必须是包内相对路径、后缀合法、
 *   被 files 字段覆盖，且（dist 已存在时）文件真的存在。
 *
 * 用法 / Usage:
 *   node scripts/check-versions.ts                   # 默认：当前分支 upstream 的合并基点 → 工作区
 *   node scripts/check-versions.ts --since HEAD       # 只比工作区未提交的改动
 *   node scripts/check-versions.ts --since dev        # 指定基线 → 工作区
 *   node scripts/check-versions.ts --exports         # 只查导出配置
 *   node scripts/check-versions.ts --versions        # 只查版本号
 *   node scripts/check-versions.ts --registry <url>  # 换 registry（默认 npmmirror）
 *   node scripts/check-versions.ts --staged          # 只看暂存区（pre-commit 用）
 *
 * 退出码 / Exit code: 有 error 时为 1，只有 warning 时为 0。
 *
 * 依赖 Node 原生类型擦除（22.18+ / 24+）直接执行，不需要 tsx / ts-node。
 * Runs on Node's native type stripping, so no tsx / ts-node is required.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Manifest {
  name?: string;
  version: string;
  exports?: unknown;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  files?: string[];
  [key: string]: unknown;
}

interface Pkg {
  /** 仓库内相对路径，如 plugins/vite-plugin-cp */
  dir: string;
  /** 包目录绝对路径 */
  abs: string;
  json: Manifest;
}

interface Target {
  target: string;
  condition?: string;
}

interface VersionProblem {
  pkg: Pkg;
  /** 触发检查的发布内容改动（仓库内相对路径） */
  files: string[];
  level: 'error' | 'warning' | 'info' | 'ok';
  message: string;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 只看这些目录下的包
const PACKAGE_GROUPS = ['plugins', 'packages'];

/*
 * 会进 npm 包的内容：src 下的源码、包根 README、包根 package.json（后者再按字段细筛）。
 * Anything that ends up inside the published tarball.
 */
const PUBLISHED_FILE = /^(?:plugins|packages)\/([^/]+)\/(?:src\/.+|README\.md|package\.json)$/;

/*
 * package.json 里"会被发布出去"的字段。version 单独处理；scripts / devDependencies
 * 这类只在本地生效的字段不在名单里 —— 改它们不该逼着升版本。
 * Fields that travel with the published tarball. Local-only fields (scripts,
 * devDependencies) are deliberately absent: changing them must not force a bump.
 */
const PUBLISHED_FIELDS = [
  'name',
  'description',
  'keywords',
  'license',
  'author',
  'homepage',
  'bugs',
  'repository',
  'type',
  'main',
  'module',
  'types',
  'typings',
  'exports',
  'imports',
  'files',
  'bin',
  'browser',
  'sideEffects',
  'engines',
  'dependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
  'publishConfig',
];

const SCRIPT_EXT = /\.(?:[cm]?js|json)$/;
const DTS_EXT = /\.d\.[cm]?ts$/;
const DECLARATION_KEYS = new Set(['types', 'typings']);

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, text: string): string =>
  (COLOR ? `\u001B[${code}m${text}\u001B[39m` : text);
const red = (text: string): string => paint('31', text);
const yellow = (text: string): string => paint('33', text);
const green = (text: string): string => paint('32', text);
const gray = (text: string): string => paint('90', text);

/* ---------------------------- 参数 / CLI args ---------------------------- */

const argv = process.argv.slice(2);

function flagValue(name: string, fallback: string): string {
  const index = argv.indexOf(name);

  return index >= 0 ? (argv[index + 1] ?? fallback) : fallback;
}

// --since 传了才用；没传由 resolveBase() 顺着 upstream 找
// Only used when passed; resolveBase() falls back to the branch upstream otherwise.
const sinceFlag = flagValue('--since', '');
// --staged：只看即将提交的内容（git index vs HEAD），pre-commit 钩子用
const stagedOnly = argv.includes('--staged');
const registry = flagValue('--registry', process.env.NPM_REGISTRY ?? 'https://registry.npmmirror.com');
const onlyExports = argv.includes('--exports');
const onlyVersions = argv.includes('--versions');
// 一个都不传时两件事都查；两个都传等价于都不传
const checkExports = onlyExports || !onlyVersions;
const checkVersions = onlyVersions || !onlyExports;

/* ------------------------------ git 辅助 ------------------------------ */

function git(args: string[], fallback?: string): string {
  try {
    // stderr 静默：历史提交里有已删除的目录时，git 会刷一堆 could not open directory
    // Silence stderr: git litters "could not open directory" for paths deleted in history.
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024
    }).trim();
  }
  catch (error) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw error;
  }
}

/**
 * 解析对比基线，返回实际用于 diff 的提交。
 * 优先 --since 指定的 ref，否则依次尝试当前分支的 upstream（@{upstream}）、origin/HEAD、HEAD。
 * 取 merge-base 而不是 ref 本身：分支落后于上游时，直接 diff ref 会把上游独有的提交也算进来。
 * 写死 origin/main 不行——在 dev 之类的分支上，和 main 的差异会把两条历史混在一起。
 * Resolves the diff base: --since if given, else the branch upstream, then origin/HEAD, then HEAD.
 * The merge-base with HEAD is used, so an out-of-date branch does not pull in the upstream-only
 * commits. Hardcoding origin/main breaks on any other branch.
 */
function resolveBase(): { ref: string; label: string; commit: string } {
  const candidates = sinceFlag ? [sinceFlag] : ['@{upstream}', 'origin/HEAD', 'HEAD'];

  for (const ref of candidates) {
    const commit = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], '');

    if (!commit) {
      continue;
    }

    const mergeBase = git(['merge-base', 'HEAD', commit], '');
    // @{upstream} 显示成真实分支名，表头才看得懂
    // Show @{upstream} as the concrete branch name so the header is readable.
    const label = ref === '@{upstream}'
      ? git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], '') || ref
      : ref;

    return { ref: label, label, commit: mergeBase || commit };
  }

  return { ref: 'HEAD', label: 'HEAD', commit: git(['rev-parse', 'HEAD'], '') };
}

const baseRefInfo = resolveBase();
// 后续所有 diff / show / log 都用这个提交号，不再引用具体分支名
// Every later diff / show / log uses this commit, never a branch name.
const since = baseRefInfo.commit;

/*
 * 变动文件 = 与基线的差异（含暂存）+ 未跟踪的新文件。
 * 少了后面这批，新加的源文件不会被算作"有改动"，等于漏检。
 * Changed files = diff against the base (staged included) plus untracked files.
 */
function collectChangedFiles(): string[] {
  // 暂存区模式：未跟踪文件本来就不会进这次提交，不该参与判断
  if (stagedOnly) {
    return git(['diff', '--cached', '--name-only'], '').split('\n').filter(Boolean);
  }

  return [
    ...git(['diff', '--name-only', since], '').split('\n'),
    ...git(['ls-files', '--others', '--exclude-standard'], '').split('\n')
  ].filter(Boolean);
}

/**
 * 标注每个改动文件的来源：还在工作区没提交，还是来自 `<since>..HEAD` 里已有的提交。
 * 基线之后已有本地提交时，那些提交的改动会一并算进来，
 * 不标出来就分不清"这次改的"和"之前提交过的"。
 * Tags each changed file as uncommitted, or as coming from commits already in
 * `<since>..HEAD`. Local commits made after the base get counted too,
 * and without a tag there is no telling which change the current commit is responsible for.
 */
function tagChangedFiles(files: string[]): Map<string, string> {
  const tags = new Map<string, string>();

  if (stagedOnly) {
    return tags;
  }

  // 一次 git log 收全量：每个提交改过的文件 —— 比逐文件 log 快几十倍
  // One git log pass collects every commit's touched files; per-file log is far slower.
  const byFile = new Map<string, string[]>();
  let current = '';

  for (const raw of git(['log', '--format=@@%h', '--name-only', `${since}..HEAD`], '').split('\n')) {
    const line = raw.trim();

    if (!line) {
      continue;
    }

    if (line.startsWith('@@')) {
      current = line.slice(2);
      continue;
    }

    const list = byFile.get(line) ?? [];

    list.push(current);
    byFile.set(line, list);
  }

  // 一次 git status 收全量未提交文件（含未跟踪），renames 取箭头右侧的新路径
  // One git status pass for uncommitted files (untracked included); renames keep the new path.
  const dirty = new Set<string>();

  for (const raw of git(['status', '--porcelain'], '').split('\n')) {
    if (!raw.trim()) {
      continue;
    }

    const path = raw.slice(3).trim();
    const arrow = path.lastIndexOf(' -> ');

    dirty.add(arrow === -1 ? path : path.slice(arrow + 4));
  }

  for (const file of files) {
    const marks: string[] = [];
    const commits = byFile.get(file) ?? [];

    if (dirty.has(file)) {
      marks.push('工作区');
    }

    if (commits.length) {
      const head = commits.slice(0, 2).join('/');
      marks.push(commits.length > 2 ? `提交 ${head} 等 ${commits.length} 个` : `提交 ${head}`);
    }

    if (marks.length) {
      tags.set(file, marks.join(' + '));
    }
  }

  return tags;
}

/*
 * 读"这次要提交/当前"的文件内容：--staged 下取索引里的版本，其余取工作区。
 * Read the content under review: the index copy for --staged, the working tree otherwise.
 */
function readCurrentFile(file: string): string {
  // 删除的文件（diff 里带 D）在工作区已经不存在，交给调用方按"内容没了"处理
  // Deleted files are gone from the working tree; callers treat the empty string as removal.
  if (!existsSync(join(ROOT, file))) {
    return '';
  }

  if (stagedOnly) {
    const staged = git(['show', `:${file}`], '');

    if (staged) {
      return staged;
    }
  }

  return readFileSync(join(ROOT, file), 'utf-8');
}

/*
 * 读基线版本的文件内容，取不到（新增文件、基线里没这个包）返回 null。
 * Read the baseline copy; null when the file does not exist at the baseline.
 */
function readBaseFile(file: string): string | null {
  const ref = stagedOnly ? 'HEAD' : since;
  const text = git(['show', `${ref}:${file}`], '');

  return text || null;
}

/*
 * package.json 里有哪些发布字段变了。空数组 = 只有 scripts / devDependencies 这类
 * 本地字段在动；'*' 表示整个文件被新增或删除。
 * Which published fields changed. An empty array means only local-only fields moved;
 * '*' marks a file that was added or removed outright.
 */
function changedPublishedFields(file: string): string[] {
  if (!file.endsWith('package.json')) {
    return [];
  }

  const before = readBaseFile(file);
  const after = readCurrentFile(file);

  // 基线里没有（新增）或工作区里没有（删除）都算变化
  // Missing at the baseline (new file) or missing now (deleted file) both count.
  if (before === null || after === '') {
    return ['*'];
  }

  const prev = JSON.parse(before) as Record<string, unknown>;
  const next = JSON.parse(after) as Record<string, unknown>;

  return PUBLISHED_FIELDS.filter(
    (field) => JSON.stringify(prev[field]) !== JSON.stringify(next[field])
  );
}

/* ---------------------------- 包发现 / discovery ---------------------------- */

function discoverPackages(): Pkg[] {
  const found: Pkg[] = [];

  /*
   * --staged 时要读"即将提交"的 manifest，而不是工作区的：
   * 只 git add 了 src、版本号改动还留在工作区时，读工作区会看到一个没进提交的版本号。
   * Under --staged read the manifest from the index, not the working tree: a version bump that
   * was never `git add`ed must not count as part of the commit under review.
   */
  for (const group of PACKAGE_GROUPS) {
    const groupDir = join(ROOT, group);

    if (!existsSync(groupDir)) {
      continue;
    }

    for (const name of readdirSync(groupDir).sort()) {
      const abs = join(groupDir, name);
      const manifest = join(abs, 'package.json');

      if (!existsSync(manifest)) {
        continue;
      }

      const dir = `${group}/${name}`;

      found.push({
        dir,
        abs,
        json: JSON.parse(readCurrentFile(`${dir}/package.json`)) as Manifest
      });
    }
  }

  return found;
}

/* ------------------------ 线上版本 / published version ------------------------ */

/** name -> 已发布 latest（null 表示这个包还没发布过） */
const publishedCache = new Map<string, string | null>();

async function fetchPublishedVersion(name: string): Promise<string | null> {
  const cached = publishedCache.get(name);

  if (cached !== undefined) {
    return cached;
  }

  const url = `${registry.replace(/\/+$/, '')}/${encodeURIComponent(name)}`;

  /*
   * 线上查询偶发超时，最多重试 3 次并逐步退避；404/5xx 是确定响应，不重试。
   * Timeouts are transient and retried up to 3 times with increasing delay;
   * deterministic HTTP responses (404/5xx) are never retried.
   */
  const maxTimeoutRetries = 3;

  async function fetchWithRetry(attempt: number): Promise<Response> {
    try {
      return await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000)
      });
    }
    catch (error) {
      // AbortSignal.timeout 抛出 TimeoutError（Node 18+），兼容 AbortError。
      const isTimeout =
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError');

      if (!isTimeout || attempt >= maxTimeoutRetries) {
        throw error;
      }

      await new Promise((done) => setTimeout(done, 200 * (attempt + 1)));
      return fetchWithRetry(attempt + 1);
    }
  }

  const response = await fetchWithRetry(0);

  // 404 = 这个包还没发过，属于正常情况
  if (response.status === 404) {
    publishedCache.set(name, null);
    return null;
  }

  if (!response.ok) {
    throw new Error(`GET ${url} → ${response.status}`);
  }

  const body = (await response.json()) as { 'dist-tags'?: Record<string, string> };
  const latest = body['dist-tags']?.latest ?? null;

  publishedCache.set(name, latest);
  return latest;
}

/* -------------------------- 导出配置校验 -------------------------- */

/*
 * 递归收集 exports 里的所有路径，同时记住它属于哪个条件（types 还是 import）。
 * Collect every path inside `exports`, remembering which condition it belongs to.
 */
function collectTargets(value: unknown, condition: string | undefined, out: Target[]): Target[] {
  if (typeof value === 'string') {
    out.push({ target: value, condition });
    return out;
  }

  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      // 以 '.' 开头的是子路径（'.'、'./axios-adapter'），不是条件名，不能覆盖条件
      const nextCondition = key.startsWith('.') ? condition : key;
      collectTargets(child, nextCondition, out);
    }
  }

  return out;
}

/*
 * 目标路径是否被 files 字段覆盖（'dist' 覆盖 'dist/xxx'，也覆盖 'dist' 本身）。
 * Whether a target is covered by the `files` allowlist.
 */
function coveredByFiles(target: string, files: string[]): boolean {
  const clean = target.replace(/^\.\//, '');

  return files.some((entry) => {
    const base = entry.replace(/^\.\//, '').replace(/\/+$/, '');
    return clean === base || clean.startsWith(`${base}/`);
  });
}

function validateManifest(pkg: Pkg): { errors: string[]; warnings: string[] } {
  const { json } = pkg;
  const errors: string[] = [];
  const warnings: string[] = [];
  const filesField = Array.isArray(json.files) ? json.files : undefined;
  const exportsField = json.exports;

  const fail = (message: string): void => {
    errors.push(message);
  };
  const warn = (message: string): void => {
    warnings.push(message);
  };

  if (!exportsField) {
    fail('缺少 `exports` 字段');
    return { errors, warnings };
  }

  if (typeof exportsField !== 'object' || exportsField === null || !('.' in exportsField)) {
    fail("`exports` 缺少根入口 `'.'`");
  }

  const targets = collectTargets(exportsField, undefined, []);
  const distBuilt = existsSync(join(pkg.abs, 'dist'));

  for (const { target, condition } of targets) {
    if (!target.startsWith('./')) {
      fail(`导出路径 '${target}' 必须以 './' 开头（包内相对路径）`);
      continue;
    }

    if (target.includes('..')) {
      fail(`导出路径 '${target}' 不能跳出包目录`);
      continue;
    }

    const isDeclaration = condition !== undefined && DECLARATION_KEYS.has(condition);

    if (isDeclaration && !DTS_EXT.test(target)) {
      fail(`声明入口 '${target}' 的后缀必须是 .d.ts / .d.mts / .d.cts`);
    }
    else if (!isDeclaration && !SCRIPT_EXT.test(target)) {
      fail(`导出路径 '${target}' 的后缀应为 .js / .mjs / .cjs / .json`);
    }

    if (filesField && !coveredByFiles(target, filesField)) {
      warn(`导出路径 '${target}' 未被 files 字段覆盖，发布包里可能不存在`);
    }

    // dist 已经构建过时，顺手确认文件真的在；没构建就跳过，避免误报
    if (distBuilt && !existsSync(join(pkg.abs, target))) {
      fail(`导出路径 '${target}' 在磁盘上不存在（dist 已存在，导出配置可能过期）`);
    }
  }

  /*
   * main / module / types 与 exports 必须指向同一套产物：
   * 老工具链只认这几个字段，指错了会出现"TS 找得到类型、运行时找不到文件"。
   * Legacy fields must agree with exports: older toolchains only read these.
   */
  const legacy: [keyof Manifest, string][] = [
    ['main', 'require'],
    ['module', 'import'],
    ['types', 'types'],
    ['typings', 'types']
  ];

  for (const [field, condition] of legacy) {
    const value = json[field];

    if (typeof value !== 'string') {
      continue;
    }

    if (!value.startsWith('./')) {
      fail(`\`${String(field)}\` 必须以 './' 开头（当前 '${value}'）`);
      continue;
    }

    const expected = targets
      .filter((item) => item.condition === condition)
      .map((item) => item.target);

    if (expected.length && !expected.includes(value)) {
      warn(`\`${String(field)}\` '${value}' 与 exports 的 '${condition}' 条件不一致（${expected.join(', ')}）`);
    }

    if (distBuilt && !existsSync(join(pkg.abs, value))) {
      fail(`\`${String(field)}\` 指向的 '${value}' 不存在`);
    }
  }

  if (!filesField) {
    warn('缺少 `files` 字段，npm 会按 .gitignore 推导发布内容，容易漏产物');
  }

  return { errors, warnings };
}

/* ---------------------------- 版本号校验 ---------------------------- */

function compareVersions(a: string, b: string): number {
  const parse = (v: string): { core: number[]; pre: string[] } => {
    // build metadata（+...）不参与版本优先级，先剥掉再解析
    const withoutBuild = v.trim().split('+')[0] ?? '';
    const [corePart, ...rest] = withoutBuild.split('-');

    return {
      core: corePart.split('.').map((part) => Number.parseInt(part, 10) || 0),
      pre: rest.join('-').split('.').filter(Boolean),
    };
  };

  const left = parse(a);
  const right = parse(b);

  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);

    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }

  // 核心版本相同：正式版高于任何预发布版（1.0.0 > 1.0.0-beta.1）
  if (!left.pre.length && !right.pre.length) {
    return 0;
  }
  if (!left.pre.length) {
    return 1;
  }
  if (!right.pre.length) {
    return -1;
  }

  // 两边都是预发布版：逐段比较，短序列更低；数字段按数值、非数字段按字典序，
  // 且数字段优先级低于非数字段（semver 规范）。
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const l = left.pre[i];
    const r = right.pre[i];

    if (l === undefined) {
      return -1;
    }
    if (r === undefined) {
      return 1;
    }
    if (l === r) {
      continue;
    }

    const lNum = /^\d+$/.test(l);
    const rNum = /^\d+$/.test(r);

    if (lNum && rNum) {
      const diff = Number(l) - Number(r);

      if (diff !== 0) {
        return diff > 0 ? 1 : -1;
      }
    }
    else if (lNum) {
      return -1;
    }
    else if (rNum) {
      return 1;
    }
    else {
      return l < r ? -1 : 1;
    }
  }

  return 0;
}

/*
 * 先按"改动是否真的会发布出去"筛包，再逐个把本地版本和线上 latest 比一次。
 * Filter changes down to what actually ships, then compare each package's local version
 * with the published one.
 */
async function checkVersionBumps(
  packages: Pkg[],
  changedFiles: string[],
  fileTags: Map<string, string>
): Promise<VersionProblem[]> {
  const byPackage = new Map<string, string[]>();
  /** 只动了 package.json 时，攒下变了哪些发布字段，用于提示文案 */
  const manifestFields = new Map<string, Set<string>>();

  for (const file of changedFiles) {
    const match = PUBLISHED_FILE.exec(file);

    if (!match) {
      continue;
    }

    const dir = `${file.split('/')[0]}/${match[1]}`;
    const fields = changedPublishedFields(file);

    // package.json 只看发布相关字段：只改了 scripts / devDependencies 的不算发布内容
    // package.json only counts when a published field changed, not scripts/devDependencies
    if (file.endsWith('package.json') && !fields.length) {
      continue;
    }

    const list = byPackage.get(dir) ?? [];

    list.push(file);
    byPackage.set(dir, list);

    if (fields.length) {
      const bucket = manifestFields.get(dir) ?? new Set<string>();

      for (const field of fields) {
        bucket.add(field);
      }
      manifestFields.set(dir, bucket);
    }
  }

  const problems: VersionProblem[] = [];

  for (const pkg of packages) {
    const files = byPackage.get(pkg.dir);

    if (!files?.length) {
      continue;
    }

    const name = pkg.json.name ?? pkg.dir;
    const local = pkg.json.version;

    let published: string | null;

    try {
      published = await fetchPublishedVersion(name);
    }
    catch (error) {
      problems.push({
        pkg,
        files,
        level: 'warning',
        message: `有 ${files.length} 处改动，但查询线上版本失败，跳过版本检查（${(error as Error).message}）`
      });
      continue;
    }

    if (published === null) {
      problems.push({
        pkg,
        files,
        level: 'info',
        message: `线上还没有 '${name}'，当前版本 ${local}（首次发布，无需对比）`
      });
      continue;
    }

    /*
     * 只有 src 之外的东西在动（README、package.json 的发布字段）时不拦提交：
     * 这些改动不会改变已经发布出去的运行行为，等下次真发版带上去即可，提示一下就够。
     * 只有 src/** 变了才说明发布出去的行为变了，这时才必须升版本。
     * Changes outside src/ (README, published manifest fields) do not block the commit: they do
     * not change shipped behaviour yet, so a reminder suffices until the next release. Only a
     * src change means the published behaviour moved, and that requires a bump.
     */
    const sources = files.filter((file) => file.includes('/src/'));
    const onlyDocs = sources.length === 0;

    if (local === published) {
      const fields = [...(manifestFields.get(pkg.dir) ?? [])].join(', ');
      const detail = fields || files.join(', ');
      // 有多少处 src 改动其实来自已经提交的历史，而不是还没提交的改动
      const committed = sources.filter((file) => fileTags.get(file)?.includes('提交')).length;

      problems.push({
        pkg,
        files,
        level: onlyDocs ? 'warning' : 'error',
        message: onlyDocs
          ? `只有 README / package.json 改动（${detail}），版本仍是线上已发布的 ${published}；发布前记得升版本`
          : committed
            ? `有 ${sources.length} 处 src 改动（其中 ${committed} 处来自已提交但没推上去的提交），版本仍是线上已发布的 ${published}（需要升版本）`
            : `有 ${sources.length} 处 src 改动，但版本仍是线上已发布的 ${published}（需要升版本）`
      });
      continue;
    }

    if (compareVersions(local, published) < 0) {
      problems.push({
        pkg,
        files,
        level: 'error',
        message: `本地版本 ${local} 低于线上已发布的 ${published}`
      });
      continue;
    }

    problems.push({
      pkg,
      files,
      level: 'ok',
      message: `有 ${files.length} 处改动，版本 ${published} → ${local}`
    });
  }

  return problems;
}

/* ------------------------------- 主流程 ------------------------------- */

async function main(): Promise<void> {
  const packages = discoverPackages();

  if (!packages.length) {
    console.error(red('没有找到任何 plugins/* 或 packages/* 下的包。'));
    process.exitCode = 1;
    return;
  }

  let errorCount = 0;
  let warningCount = 0;

  if (checkVersions) {
    const changedFiles = collectChangedFiles();
    const fileTags = tagChangedFiles(changedFiles);
    // 基线落在哪个提交、哪一天，写进表头：本地远程分支很久没 fetch 时一眼能看出来
    // The resolved base commit and date go into the header, so a stale remote ref is obvious.
    const baseRef = stagedOnly ? 'HEAD' : baseRefInfo.label;
    const baseSha = git(['rev-parse', '--short', stagedOnly ? 'HEAD' : since], '');
    const baseDate = git(['log', '-1', '--format=%cs', stagedOnly ? 'HEAD' : since], '');
    const scope = stagedOnly
      ? `git diff --cached，只看暂存区（基线 ${baseSha}）`
      : `git diff ${baseRef} 的合并基点（${baseSha}, ${baseDate}）→ 工作区`;

    console.log(`\n${gray(`版本号 · 发布内容改动对比线上版本（${scope}）`)}`);

    const results = await checkVersionBumps(packages, changedFiles, fileTags);

    if (!results.length) {
      console.log(green('  ✔ 没有会发布出去的改动'));
    }

    for (const item of results) {
      if (item.level === 'error') {
        errorCount++;
        console.log(`  ${red('✖')} ${item.pkg.dir}  ${red(item.message)}`);
        for (const file of item.files.slice(0, 5)) {
          const tag = fileTags.get(file);

          console.log(gray(`      ${file}${tag ? `  (${tag})` : ''}`));
        }
        if (item.files.length > 5) {
          console.log(gray(`      … 另有 ${item.files.length - 5} 个文件`));
        }
      }
      else if (item.level === 'warning') {
        warningCount++;
        console.log(`  ${yellow('!')} ${item.pkg.dir}  ${yellow(item.message)}`);
      }
      else if (item.level === 'info') {
        console.log(`  ${gray('i')} ${item.pkg.dir}  ${gray(item.message)}`);
      }
      else {
        console.log(`  ${green('✔')} ${item.pkg.dir}  ${item.message}`);
      }
    }
  }

  if (checkExports) {
    console.log(`\n${gray('导出配置 · exports / main / module / types')}`);

    for (const pkg of packages) {
      const { errors, warnings } = validateManifest(pkg);

      for (const message of errors) {
        errorCount++;
        console.log(`  ${red('✖')} ${pkg.dir}  ${red(message)}`);
      }

      for (const message of warnings) {
        warningCount++;
        console.log(`  ${yellow('!')} ${pkg.dir}  ${yellow(message)}`);
      }

      if (!errors.length && !warnings.length) {
        console.log(`  ${green('✔')} ${pkg.dir}`);
      }
    }
  }

  const summary = `${errorCount} 个错误 / ${warningCount} 个警告`;

  console.log(`\n${errorCount ? red(summary) : green(summary)}\n`);
  process.exitCode = errorCount ? 1 : 0;
}

await main();