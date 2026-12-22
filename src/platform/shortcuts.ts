import { existsSync, realpathSync } from 'node:fs';
import { readFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { atomicJson } from '../files.js';
import { withProcessLease } from '../process-lock.js';
import { isInsidersPathForPlatform } from './paths.js';
import { sanitizeHostPaths } from './security.js';
import type {
  ShortcutEntry,
  ShortcutApplyResult,
  ShortcutLaunchMode,
  ShortcutRestoreResult,
  WinHelperClientLike,
} from './types.js';

export const SHORTCUT_BACKUPS_FILE = 'shortcut-backups.json';
export const SHORTCUT_LOCK_FILE = 'shortcuts.lock';
export const DEBUG_PORT_ARG = '--remote-debugging-port=0';
export const DEBUG_PORT_RE = /(?:^|\s)--remote-debugging-port(?:=\d+|\s+\d+)(?=\s|$)/i;
export const COMPANION_LAUNCH_FLAG = '--launch-antigravity';
export const COMPANION_TARGET_FLAG = '--target';
export const MAX_SHORTCUT_ARGUMENTS_LENGTH = 900;

export interface ShortcutBackupEntry {
  path: string;
  location: 'desktop' | 'start-menu' | 'taskbar' | 'custom';
  mode?: 'debug-port' | 'companion';
  targetPath: string;
  originalTargetPath?: string;
  originalArguments: string;
  originalWorkingDirectory?: string;
  originalIconPath?: string;
  originalIconIndex?: number;
  appliedTargetPath?: string;
  appliedArguments: string;
  originalSha256: string;
  appliedAt: string;
}

export interface ShortcutBackupDocument {
  schema: 1 | 2;
  updatedAt: string;
  entries: ShortcutBackupEntry[];
}

function normalizeWinPath(p: string): string {
  const raw = String(p || '').trim();
  if (!raw) return '';
  let resolved = raw;
  if (process.platform === 'win32') {
    try {
      resolved = realpathSync.native(raw);
    } catch {}
  }
  return resolved.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isUncOrDevicePath(raw: string): boolean {
  return raw.startsWith('\\\\') || raw.startsWith('//');
}

function hasParentTraversal(raw: string): boolean {
  return raw.split(/[\\/]+/).some(seg => seg === '..');
}

function stripDebugPortZero(originalArguments?: string): string {
  if (!originalArguments) return '';
  return String(originalArguments)
    .replace(/(?:^|\s+)--remote-debugging-port(?:=0|\s+0)(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeWindowsArgs(commandLine: string): string[] {
  const tokens: string[] = [];
  if (!commandLine || !commandLine.trim()) return tokens;

  let current = '';
  let inQuotes = false;
  let started = false;
  let i = 0;

  while (i < commandLine.length) {
    const ch = commandLine.charAt(i);
    if (/\s/.test(ch) && !inQuotes) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      i++;
      continue;
    }

    if (ch === '\\') {
      let count = 0;
      while (i < commandLine.length && commandLine[i] === '\\') {
        count++;
        i++;
      }
      if (i < commandLine.length && commandLine[i] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 0) {
          inQuotes = !inQuotes;
        } else {
          current += '"';
        }
        i++;
      } else {
        current += '\\'.repeat(count);
      }
      started = true;
      continue;
    }

    if (ch === '"') {
      inQuotes = !inQuotes;
      started = true;
      i++;
      continue;
    }

    current += ch;
    started = true;
    i++;
  }

  if (started) {
    tokens.push(current);
  }
  return tokens;
}

export function parseCompanionShortcutArgs(
  targetPath: string,
  argumentsText: string,
): { isCompanion: boolean; targetPath: string } {
  const targetNorm = String(targetPath || '').trim().replace(/\//g, '\\');
  if (!/(?:^|\\)gravitybox\.exe$/i.test(targetNorm)) {
    return { isCompanion: false, targetPath: '' };
  }

  const tokens = tokenizeWindowsArgs(String(argumentsText || ''));
  let hasFlag = false;
  let parsedTarget = '';

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok === '--') break;
    if (tok.toLowerCase() === COMPANION_LAUNCH_FLAG) {
      hasFlag = true;
      continue;
    }
    if (tok.toLowerCase() === COMPANION_TARGET_FLAG) {
      const next = tokens[i + 1];
      if (next !== undefined && next !== '--') {
        parsedTarget = next.trim();
        i++;
      }
      continue;
    }
    if (tok.toLowerCase().startsWith(`${COMPANION_TARGET_FLAG}=`)) {
      parsedTarget = tok.slice(COMPANION_TARGET_FLAG.length + 1).trim();
    }
  }

  if (!hasFlag) {
    return { isCompanion: false, targetPath: '' };
  }
  return { isCompanion: true, targetPath: parsedTarget };
}

export function isValidCompanionExePath(candidatePath?: string): boolean {
  const raw = String(candidatePath ?? '').trim();
  if (!raw || raw.includes('"')) return false;
  if (isUncOrDevicePath(raw) || hasParentTraversal(raw)) return false;
  if (isInsidersPathForPlatform('win32', raw)) return false;
  if (!/(?:^|[\\/])gravitybox\.exe$/i.test(raw)) return false;
  if (process.platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return false;
    return existsSync(raw);
  }
  return /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/');
}

export function buildCompanionShortcutArguments(officialExePath: string, originalArguments?: string): string {
  const raw = String(officialExePath ?? '').trim();
  if (!raw || raw.includes('"')) {
    throw new Error('Invalid official Antigravity executable path');
  }
  if (isUncOrDevicePath(raw) || hasParentTraversal(raw)) {
    throw new Error('UNC or traversal paths are not allowed for companion shortcuts');
  }
  if (isInsidersPathForPlatform('win32', raw)) {
    throw new Error('Insiders executable paths are not allowed');
  }
  if (!/(?:^|[\\/])antigravity\.exe$/i.test(raw)) {
    throw new Error('Companion target must be official Antigravity.exe');
  }

  const cleaned = stripDebugPortZero(originalArguments);
  const built = cleaned
    ? `${COMPANION_LAUNCH_FLAG} ${COMPANION_TARGET_FLAG} "${raw}" -- ${cleaned}`
    : `${COMPANION_LAUNCH_FLAG} ${COMPANION_TARGET_FLAG} "${raw}" --`;

  if (built.length > MAX_SHORTCUT_ARGUMENTS_LENGTH) {
    throw new Error(`Companion shortcut arguments exceed maximum length (${MAX_SHORTCUT_ARGUMENTS_LENGTH})`);
  }
  return built;
}

export function isOfficialShortcutTarget(
  shortcutPath: string,
  targetPath: string,
  officialExePath?: string,
): boolean {
  if (!shortcutPath || !targetPath) return false;
  if (isUncOrDevicePath(targetPath.trim())) return false;
  if (isInsidersPathForPlatform('win32', shortcutPath) || isInsidersPathForPlatform('win32', targetPath)) {
    return false;
  }
  if (officialExePath && officialExePath.trim()) {
    return normalizeWinPath(targetPath) === normalizeWinPath(officialExePath);
  }
  return /(?:^|\\)antigravity\.exe$/i.test(targetPath.replace(/\//g, '\\'));
}

export function isOfficialOrCompanionShortcut(input: {
  shortcutPath: string;
  targetPath: string;
  arguments: string;
  officialExePath?: string;
  isCompanionLaunch?: boolean;
  companionTargetPath?: string;
}): { matched: boolean; isCompanion: boolean; companionTargetPath: string } {
  const { shortcutPath, targetPath, arguments: argsText, officialExePath } = input;
  if (!shortcutPath || !targetPath) {
    return { matched: false, isCompanion: false, companionTargetPath: '' };
  }
  if (isInsidersPathForPlatform('win32', shortcutPath) || isInsidersPathForPlatform('win32', targetPath)) {
    return { matched: false, isCompanion: false, companionTargetPath: '' };
  }

  if (isOfficialShortcutTarget(shortcutPath, targetPath, officialExePath)) {
    return { matched: true, isCompanion: false, companionTargetPath: '' };
  }

  const parsed = parseCompanionShortcutArgs(targetPath, argsText);
  const targetIsGravityBox = /(?:^|\\)gravitybox\.exe$/i.test(targetPath.trim().replace(/\//g, '\\'));
  const isCompanion = targetIsGravityBox && (parsed.isCompanion || input.isCompanionLaunch === true);
  if (!isCompanion) {
    return { matched: false, isCompanion: false, companionTargetPath: '' };
  }

  const resolvedCompanionTarget = (input.companionTargetPath && input.companionTargetPath.trim())
    ? input.companionTargetPath.trim()
    : parsed.targetPath;

  if (!isOfficialShortcutTarget(shortcutPath, resolvedCompanionTarget, officialExePath)) {
    return { matched: false, isCompanion: false, companionTargetPath: '' };
  }

  return { matched: true, isCompanion: true, companionTargetPath: resolvedCompanionTarget };
}

export function computeRestoredArguments(
  originalArguments: string,
  appliedArguments?: string,
  currentArguments?: string,
): string {
  const orig = String(originalArguments ?? '').trim();
  const applied = String(appliedArguments ?? '').trim();
  if (currentArguments === undefined || currentArguments === null) {
    return orig;
  }
  const current = String(currentArguments).trim();
  if (!current || (applied && current === applied)) {
    return orig;
  }
  // 用户在补参后手动新增或调整了其他参数：剥离 --remote-debugging-port=0，保留其余参数
  return stripDebugPortZero(current);
}

function normalizeBackupEntry(raw: any): ShortcutBackupEntry {
  const targetPath = String(raw?.targetPath ?? '');
  const originalTargetPath = typeof raw?.originalTargetPath === 'string' && raw.originalTargetPath.trim()
    ? raw.originalTargetPath
    : targetPath;
  const mode: 'debug-port' | 'companion' = raw?.mode === 'companion' ? 'companion' : 'debug-port';
  return {
    path: String(raw?.path ?? ''),
    location: raw?.location ?? 'custom',
    mode,
    targetPath,
    originalTargetPath,
    originalArguments: String(raw?.originalArguments ?? ''),
    ...(typeof raw?.originalWorkingDirectory === 'string' ? { originalWorkingDirectory: raw.originalWorkingDirectory } : {}),
    ...(typeof raw?.originalIconPath === 'string' ? { originalIconPath: raw.originalIconPath } : {}),
    ...(typeof raw?.originalIconIndex === 'number' ? { originalIconIndex: raw.originalIconIndex } : {}),
    ...(typeof raw?.appliedTargetPath === 'string' && raw.appliedTargetPath.trim() ? { appliedTargetPath: raw.appliedTargetPath } : {}),
    appliedArguments: String(raw?.appliedArguments ?? ''),
    originalSha256: String(raw?.originalSha256 ?? ''),
    appliedAt: String(raw?.appliedAt ?? new Date().toISOString()),
  };
}

async function readShortcutBackups(stateDir?: string): Promise<ShortcutBackupDocument> {
  if (!stateDir) {
    return { schema: 2, updatedAt: new Date().toISOString(), entries: [] };
  }
  try {
    const raw = JSON.parse(await readFile(join(stateDir, SHORTCUT_BACKUPS_FILE), 'utf8'));
    if (raw && Array.isArray(raw.entries)) {
      return {
        schema: 2,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        entries: raw.entries.map(normalizeBackupEntry),
      };
    }
  } catch {}
  return { schema: 2, updatedAt: new Date().toISOString(), entries: [] };
}

async function computeShortcutDigest(lnkPath: string, fallbackArgs: string): Promise<string> {
  try {
    const bytes = await readFile(lnkPath);
    return createHash('sha256').update(bytes).digest('hex');
  } catch {
    return createHash('sha256').update(`${lnkPath}\0${fallbackArgs}`, 'utf8').digest('hex');
  }
}

export async function scanShortcuts(options: {
  helper: WinHelperClientLike | null | undefined;
  officialExePath?: string;
  stateDir?: string;
  companionExePath?: string;
}): Promise<ShortcutEntry[]> {
  const { helper, officialExePath = '', stateDir, companionExePath } = options;
  if (!helper) return [];
  const res = await helper.request<{
    shortcuts?: Array<Omit<ShortcutEntry, 'hasDebugPort' | 'hasBackup'> & { hasDebugPort?: boolean; hasBackup?: boolean }>;
  }>('shortcut_scan', { officialExePath }).catch(() => ({ shortcuts: [] }));

  const backupDoc = await readShortcutBackups(stateDir);
  const backupByNorm = new Map<string, ShortcutBackupEntry>();
  for (const entry of backupDoc.entries) {
    const norm = normalizeWinPath(entry?.path);
    if (norm) backupByNorm.set(norm, entry);
  }

  const rawList = Array.isArray(res?.shortcuts) ? res.shortcuts : [];
  const out: ShortcutEntry[] = [];
  for (const item of rawList) {
    const lnkPath = String(item?.path || '');
    const targetPath = String(item?.targetPath || officialExePath || '');
    const args = String(item?.arguments ?? '');
    const match = isOfficialOrCompanionShortcut({
      shortcutPath: lnkPath,
      targetPath,
      arguments: args,
      officialExePath,
      isCompanionLaunch: item?.isCompanionLaunch,
      companionTargetPath: item?.companionTargetPath,
    });
    if (!match.matched) {
      continue;
    }

    const normLnk = normalizeWinPath(lnkPath);
    const backup = backupByNorm.get(normLnk);
    const hasDebugPort = typeof item.hasDebugPort === 'boolean' ? item.hasDebugPort : DEBUG_PORT_RE.test(args);
    const mode: ShortcutLaunchMode = match.isCompanion
      ? 'companion'
      : (hasDebugPort ? 'debug-port' : 'official');
    const companionExeStale = Boolean(
      match.isCompanion
      && companionExePath
      && companionExePath.trim()
      && normalizeWinPath(targetPath) !== normalizeWinPath(companionExePath)
    );
    const hostResetDetected = mode === 'official' && backup?.mode === 'companion';

    out.push({
      path: lnkPath,
      location: item.location ?? 'custom',
      name: item.name ?? 'Antigravity',
      targetPath,
      arguments: args,
      ...(item.workingDirectory !== undefined ? { workingDirectory: item.workingDirectory } : {}),
      hasDebugPort,
      hasBackup: typeof item.hasBackup === 'boolean' ? item.hasBackup : Boolean(backup),
      mode,
      ...(typeof item.iconPath === 'string' ? { iconPath: item.iconPath } : {}),
      ...(typeof item.iconIndex === 'number' ? { iconIndex: item.iconIndex } : {}),
      isCompanionLaunch: match.isCompanion,
      ...(match.companionTargetPath ? { companionTargetPath: match.companionTargetPath } : {}),
      companionExeStale,
      hostResetDetected,
    });
  }
  return out;
}

export async function applyShortcutDebugPort(options: {
  helper: WinHelperClientLike | null | undefined;
  stateDir: string;
  officialExePath?: string;
  paths?: string[];
  mode?: 'debug-port' | 'companion';
  companionExePath?: string;
}): Promise<ShortcutApplyResult> {
  const { helper, stateDir, officialExePath = '', paths, mode = 'debug-port', companionExePath } = options;
  if (!helper) return { updated: [], skipped: [], failed: [] };

  if (mode === 'companion' && !isValidCompanionExePath(companionExePath)) {
    throw new Error('Invalid companion GravityBox.exe path');
  }

  await mkdir(stateDir, { recursive: true });

  return withProcessLease(join(stateDir, SHORTCUT_LOCK_FILE), async () => {
    const scanned = await scanShortcuts({ helper, officialExePath, stateDir, companionExePath });
    const scannedByNorm = new Map<string, ShortcutEntry>();
    for (const item of scanned) {
      scannedByNorm.set(normalizeWinPath(resolve(item.path)), item);
      scannedByNorm.set(normalizeWinPath(item.path), item);
    }

    const updated: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    const targets: ShortcutEntry[] = [];

    if (Array.isArray(paths) && paths.length > 0) {
      for (const reqPath of paths) {
        const norm = normalizeWinPath(resolve(reqPath));
        const direct = scannedByNorm.get(norm) ?? scannedByNorm.get(normalizeWinPath(reqPath));
        if (direct) {
          targets.push(direct);
        } else {
          failed.push({
            path: reqPath,
            error: 'Rejected non-official or Insiders shortcut target',
          });
        }
      }
    } else {
      targets.push(...scanned);
    }

    const backupFile = join(stateDir, SHORTCUT_BACKUPS_FILE);
    const backupDoc = await readShortcutBackups(stateDir);
    backupDoc.schema = 2;

    for (const item of targets) {
      const normPath = normalizeWinPath(item.path);
      const existingIdx = backupDoc.entries.findIndex(e => normalizeWinPath(e.path) === normPath);
      const existing = existingIdx >= 0 ? backupDoc.entries[existingIdx] : undefined;

      if (mode === 'companion') {
        const targetOfficialExe = existing?.originalTargetPath
          || existing?.targetPath
          || (item.isCompanionLaunch ? (item.companionTargetPath || officialExePath) : item.targetPath);
        const origArgs = existing ? existing.originalArguments : String(item.arguments || '');
        const origWorkDir = existing?.originalWorkingDirectory ?? item.workingDirectory;
        const origIconPath = existing?.originalIconPath ?? item.iconPath ?? '';
        const origIconIndex = existing?.originalIconIndex ?? item.iconIndex ?? 0;

        let nextArgs: string;
        try {
          nextArgs = buildCompanionShortcutArguments(targetOfficialExe, origArgs);
        } catch (err) {
          failed.push({
            path: item.path,
            error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
          });
          continue;
        }

        if (
          item.mode === 'companion'
          && normalizeWinPath(item.targetPath) === normalizeWinPath(companionExePath!)
          && item.arguments === nextArgs
        ) {
          skipped.push(item.path);
          continue;
        }

        const effectiveIconPath = origIconPath && origIconPath.trim().length > 0 ? origIconPath : targetOfficialExe;
        const effectiveIconIndex = origIconPath && origIconPath.trim().length > 0 ? origIconIndex : 0;
        const nowIso = new Date().toISOString();

        if (!existing) {
          const originalSha256 = await computeShortcutDigest(item.path, origArgs);
          backupDoc.entries.push({
            path: item.path,
            location: item.location,
            mode: 'companion',
            targetPath: targetOfficialExe,
            originalTargetPath: targetOfficialExe,
            originalArguments: origArgs,
            ...(item.workingDirectory !== undefined ? { originalWorkingDirectory: item.workingDirectory } : {}),
            ...(item.iconPath !== undefined ? { originalIconPath: item.iconPath } : {}),
            ...(item.iconPath !== undefined ? { originalIconIndex: item.iconIndex ?? 0 } : {}),
            appliedTargetPath: companionExePath!,
            appliedArguments: nextArgs,
            originalSha256,
            appliedAt: nowIso,
          });
        } else {
          // 严禁覆盖首次备份记录的 original* 字段
          existing.mode = 'companion';
          existing.appliedTargetPath = companionExePath!;
          existing.appliedArguments = nextArgs;
          existing.appliedAt = nowIso;
          if (!existing.originalTargetPath) {
            existing.originalTargetPath = targetOfficialExe;
          }
          if (!existing.targetPath) {
            existing.targetPath = targetOfficialExe;
          }
          if (existing.originalWorkingDirectory === undefined && item.workingDirectory !== undefined && !item.isCompanionLaunch) {
            existing.originalWorkingDirectory = item.workingDirectory;
          }
          if (existing.originalIconPath === undefined && item.iconPath !== undefined && !item.isCompanionLaunch) {
            existing.originalIconPath = item.iconPath;
            existing.originalIconIndex = item.iconIndex ?? 0;
          }
        }

        try {
          backupDoc.updatedAt = nowIso;
          await atomicJson(backupFile, backupDoc);
          const updateParams: Record<string, unknown> = {
            path: item.path,
            targetPath: companionExePath!,
            arguments: nextArgs,
            iconPath: effectiveIconPath,
            iconIndex: effectiveIconIndex,
          };
          if (origWorkDir !== undefined) {
            updateParams.workingDirectory = origWorkDir;
          }
          const res = await helper.request<{ ok: boolean }>('shortcut_update', updateParams);
          if (res?.ok) {
            updated.push(item.path);
          } else {
            failed.push({ path: item.path, error: 'shortcut_update failed' });
          }
        } catch (err) {
          failed.push({
            path: item.path,
            error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
          });
        }
        continue;
      }

      // mode === 'debug-port'
      if (item.mode === 'companion') {
        const origTarget = existing?.originalTargetPath
          || existing?.targetPath
          || item.companionTargetPath
          || officialExePath;
        const origArgs = existing ? existing.originalArguments : '';
        const origWorkDir = existing?.originalWorkingDirectory ?? item.workingDirectory;
        const hasExistingIconBackup = existing?.originalIconPath !== undefined;
        const nextArgs = origArgs.trim()
          ? (DEBUG_PORT_RE.test(origArgs) ? origArgs.trim() : `${origArgs.trim()} ${DEBUG_PORT_ARG}`)
          : DEBUG_PORT_ARG;
        const nowIso = new Date().toISOString();

        if (!existing) {
          const originalSha256 = await computeShortcutDigest(item.path, origArgs);
          backupDoc.entries.push({
            path: item.path,
            location: item.location,
            mode: 'debug-port',
            targetPath: origTarget,
            originalTargetPath: origTarget,
            originalArguments: origArgs,
            ...(origWorkDir !== undefined ? { originalWorkingDirectory: origWorkDir } : {}),
            appliedArguments: nextArgs,
            originalSha256,
            appliedAt: nowIso,
          });
        } else {
          existing.mode = 'debug-port';
          delete existing.appliedTargetPath;
          existing.appliedArguments = nextArgs;
          existing.appliedAt = nowIso;
        }

        try {
          backupDoc.updatedAt = nowIso;
          await atomicJson(backupFile, backupDoc);
          const updateParams: Record<string, unknown> = {
            path: item.path,
            targetPath: origTarget,
            arguments: nextArgs,
          };
          if (origWorkDir !== undefined) {
            updateParams.workingDirectory = origWorkDir;
          }
          if (hasExistingIconBackup) {
            updateParams.iconPath = existing!.originalIconPath;
            updateParams.iconIndex = existing!.originalIconIndex ?? 0;
          }
          const res = await helper.request<{ ok: boolean }>('shortcut_update', updateParams);
          if (res?.ok) {
            updated.push(item.path);
          } else {
            failed.push({ path: item.path, error: 'shortcut_update failed' });
          }
        } catch (err) {
          failed.push({
            path: item.path,
            error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
          });
        }
        continue;
      }

      if (DEBUG_PORT_RE.test(item.arguments || '')) {
        skipped.push(item.path);
        continue;
      }
      const origArgs = String(item.arguments || '');
      const nextArgs = origArgs.trim()
        ? `${origArgs.trim()} ${DEBUG_PORT_ARG}`
        : DEBUG_PORT_ARG;

      const originalSha256 = await computeShortcutDigest(item.path, origArgs);

      if (existingIdx < 0) {
        backupDoc.entries.push({
          path: item.path,
          location: item.location,
          mode: 'debug-port',
          targetPath: item.targetPath,
          originalTargetPath: item.targetPath,
          originalArguments: origArgs,
          ...(item.workingDirectory !== undefined ? { originalWorkingDirectory: item.workingDirectory } : {}),
          ...(item.iconPath !== undefined ? { originalIconPath: item.iconPath } : {}),
          ...(item.iconPath !== undefined ? { originalIconIndex: item.iconIndex ?? 0 } : {}),
          appliedArguments: nextArgs,
          originalSha256,
          appliedAt: new Date().toISOString(),
        });
      }

      try {
        backupDoc.updatedAt = new Date().toISOString();
        await atomicJson(backupFile, backupDoc);
        const res = await helper.request<{ ok: boolean }>('shortcut_set_args', {
          path: item.path,
          arguments: nextArgs,
        });
        if (res?.ok) {
          updated.push(item.path);
        } else {
          failed.push({ path: item.path, error: 'shortcut_set_args failed' });
        }
      } catch (err) {
        failed.push({
          path: item.path,
          error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
        });
      }
    }

    return { updated, skipped, failed };
  });
}

export async function restoreShortcutDebugPort(options: {
  helper: WinHelperClientLike | null | undefined;
  stateDir: string;
  paths?: string[];
}): Promise<ShortcutRestoreResult> {
  const { helper, stateDir, paths } = options;
  if (!helper) return { restored: [], skipped: [], failed: [] };
  await mkdir(stateDir, { recursive: true });

  return withProcessLease(join(stateDir, SHORTCUT_LOCK_FILE), async () => {
    const backupFile = join(stateDir, SHORTCUT_BACKUPS_FILE);
    const backupDoc = await readShortcutBackups(stateDir);
    backupDoc.schema = 2;

    const filterSet = Array.isArray(paths) && paths.length > 0
      ? new Set(paths.flatMap(p => [normalizeWinPath(p), normalizeWinPath(resolve(p))]))
      : null;

    const entriesToRestore = filterSet
      ? backupDoc.entries.filter(e =>
          filterSet.has(normalizeWinPath(e.path)) || filterSet.has(normalizeWinPath(resolve(e.path))),
        )
      : [...backupDoc.entries];

    const restored: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    const restoredNorm = new Set<string>();

    if (filterSet) {
      const matchedReq = new Set(entriesToRestore.map(e => normalizeWinPath(e.path)));
      for (const reqPath of paths!) {
        if (!matchedReq.has(normalizeWinPath(reqPath)) && !matchedReq.has(normalizeWinPath(resolve(reqPath)))) {
          skipped.push(reqPath);
        }
      }
    }

    for (const entry of entriesToRestore) {
      const lnkPath = String(entry.path || '');
      if (!lnkPath) continue;

      if (entry.mode === 'companion' || Boolean(entry.appliedTargetPath)) {
        const targetToRestore = entry.originalTargetPath || entry.targetPath;
        const updateParams: Record<string, unknown> = {
          path: lnkPath,
          arguments: entry.originalArguments ?? '',
        };
        if (targetToRestore) {
          updateParams.targetPath = targetToRestore;
        }
        if (entry.originalWorkingDirectory !== undefined) {
          updateParams.workingDirectory = entry.originalWorkingDirectory;
        }
        if (entry.originalIconPath !== undefined) {
          updateParams.iconPath = entry.originalIconPath;
          updateParams.iconIndex = entry.originalIconIndex ?? 0;
        }
        try {
          const res = await helper.request<{ ok: boolean }>('shortcut_update', updateParams);
          if (res?.ok) {
            restored.push(lnkPath);
            restoredNorm.add(normalizeWinPath(lnkPath));
          } else {
            failed.push({ path: lnkPath, error: 'shortcut_update failed' });
          }
        } catch (err) {
          failed.push({
            path: lnkPath,
            error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
          });
        }
        continue;
      }

      let currentArguments: string | undefined;
      try {
        const inspected = await helper.request<{ arguments?: string }>('shortcut_inspect', { path: lnkPath });
        if (typeof inspected?.arguments === 'string') {
          currentArguments = inspected.arguments;
        }
      } catch {}

      const targetArguments = computeRestoredArguments(
        entry.originalArguments,
        entry.appliedArguments,
        currentArguments,
      );

      try {
        const res = await helper.request<{ ok: boolean }>('shortcut_set_args', {
          path: lnkPath,
          arguments: targetArguments,
        });
        if (res?.ok) {
          restored.push(lnkPath);
          restoredNorm.add(normalizeWinPath(lnkPath));
        } else {
          failed.push({ path: lnkPath, error: 'shortcut_set_args failed' });
        }
      } catch (err) {
        failed.push({
          path: lnkPath,
          error: sanitizeHostPaths((err as Error)?.message ?? String(err)),
        });
      }
    }

    if (restoredNorm.size > 0) {
      backupDoc.entries = backupDoc.entries.filter(e => !restoredNorm.has(normalizeWinPath(e.path)));
      backupDoc.updatedAt = new Date().toISOString();
      await atomicJson(backupFile, backupDoc);
    }

    return { restored, skipped, failed };
  });
}
