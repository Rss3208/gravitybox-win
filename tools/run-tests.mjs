import { existsSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const LOCAL_GIT_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

export function buildSanitizedTestEnv(baseEnv = process.env) {
  const env = { ...baseEnv, GRAVITYBOX_TEST_ISOLATION: '1' };
  for (const key of LOCAL_GIT_ENV_VARS) {
    delete env[key];
  }
  return env;
}

export function selectTestFiles(entries, mode = 'all') {
  if (!['all', 'native', 'fast'].includes(mode)) throw new Error(`未知测试范围：${mode}`);
  return entries.filter(name => name.endsWith('.test.mjs'))
    .filter(name => mode === 'all' || name.startsWith('native-') === (mode === 'native'))
    .sort().map(name => join('test', name));
}

/** 按文件体积降序调度（LPT 装箱），让重型集成测试先占 worker，减少并行尾部空转。 */
export async function orderTestFilesForParallelism(projectRoot, files) {
  if (files.length <= 2) return files;
  const weighted = await Promise.all(
    files.map(async (file) => {
      let size = 0;
      try {
        size = (await stat(resolve(projectRoot, file))).size;
      } catch {}
      const boost = /(?:ipc-contracts|ipc-hardening|usage-ledger|privacy-gate|account-switch|rollback-recovery)/.test(file)
        ? 500_000
        : 0;
      return { file, weight: size + boost };
    }),
  );
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  return weighted.map(item => item.file);
}

async function collectWinTestFiles(baseRoot) {
  const winDir = join(baseRoot, 'test', 'win');
  if (!existsSync(winDir)) return [];
  const winEntries = await readdir(winDir).catch(() => []);
  return winEntries
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => join('test', 'win', name));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--native', '--fast', '--win'].includes(arg))) {
    throw new Error('用法：node tools/run-tests.mjs [--native | --fast | --win]');
  }
  const mode = args[0]?.slice(2) ?? 'all';
  let selected;
  if (mode === 'win') {
    selected = await collectWinTestFiles(root);
  } else if (process.platform === 'win32' && (mode === 'all' || mode === 'fast')) {
    const baseEntries = await readdir(join(root, 'test'));
    const coreSelected = selectTestFiles(baseEntries, 'fast');
    const winSelected = await collectWinTestFiles(root);
    selected = [...coreSelected, ...winSelected];
  } else {
    selected = selectTestFiles(await readdir(join(root, 'test')), mode);
  }
  if (selected.length === 0) throw new Error(`未找到匹配的测试文件（mode=${mode}）`);

  const ordered = await orderTestFilesForParallelism(root, selected);
  const envConcurrency = Number(process.env.GRAVITYBOX_TEST_CONCURRENCY);
  const cpuCount = availableParallelism?.() ?? 4;
  const defaultConcurrency = process.env.CI === 'true'
    ? Math.max(2, Math.min(4, cpuCount))
    : Math.max(4, Math.min(12, cpuCount));
  const concurrency = Number.isInteger(envConcurrency) && envConcurrency > 0
    ? envConcurrency
    : defaultConcurrency;
  const nodeArgs = ['--test'];
  if (ordered.length > 1) {
    nodeArgs.push(`--test-concurrency=${Math.min(concurrency, ordered.length)}`);
  }
  nodeArgs.push(...ordered);

  const child = spawn(process.execPath, nodeArgs, {
    cwd: root,
    stdio: 'inherit',
    env: buildSanitizedTestEnv(process.env),
  });
  process.exitCode = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`测试被 ${signal} 中断`));
      else resolveExit(code ?? 1);
    });
  });
}

const entryPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entryPath && import.meta.url.toLowerCase() === pathToFileURL(entryPath).href.toLowerCase()) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
