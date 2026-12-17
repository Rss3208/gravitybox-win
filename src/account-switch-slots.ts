/**
 * Antigravity 2.40.0+ 双槽位（Legacy / Unified）凭据与会话标志文件事务辅助模块。
 *
 * 与官方 `codeassistclient.slottedTokenStorage` 保持同构：
 * - Legacy 槽位：Keychain `gemini/antigravity` + `~/.gemini/jetski-standalone-oauth-token`
 * - Unified 槽位：Keychain `gemini/antigravity-unified` + `~/.gemini/jetski-standalone-oauth-token-unified`
 * - 槽位标志文件：`~/.gemini/antigravity-unified-session`（Keyring 模式）与
 *   `~/.gemini/jetski-standalone-oauth-token-unified-session`（文件回退模式）
 */

import { constants } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { bt } from './i18n.js';
import { getPlatform } from './platform/index.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  ANTIGRAVITY_KEYRING_UNAVAILABLE_MARKER,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  encodeKeychainOauthPayload,
  isUnifiedOauthAccount,
  type KeychainAdapter,
  type KeychainSyncAccount,
} from './account-keychain.js';

export type UnifiedFlagSnapshot = {
  path: string;
  existedBefore: boolean;
  existsAfter: boolean;
};

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

function pathsEqual(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

export async function unlinkFileWithRetry(filePath: string): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 6 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await unlink(filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return;
      lastError = error;
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '')) {
        throw error;
      }
      await sleep(25 * (attempt + 1));
    }
  }
  throw lastError;
}

export function digestSecretValue(secret: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(secret, salt, 32).toString('hex');
  return `scrypt:v1:${salt}:${derived}`;
}

export function verifySecretDigest(secret: string, digest: string): boolean {
  if (!digest) return false;
  if (digest.startsWith('scrypt:v1:')) {
    const parts = digest.split(':');
    if (parts.length !== 4) return false;
    const [, , salt, expectedHex] = parts;
    if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) {
      return false;
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const actualBuf = scryptSync(secret, salt, expectedBuf.length);
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  }
  // 向后兼容 v1.1.4 升级前残留的旧版 SHA-256 摘要（仅校验读，所有新写入均使用加盐 scrypt:v1）
  if (/^[0-9a-f]{64}$/i.test(digest)) {
    const expectedBuf = Buffer.from(digest.toLowerCase(), 'hex');
    const actualBuf = createHash('sha256').update(secret).digest();
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  }
  return false;
}

export interface SwitchGeminiDirSource {
  stateDir: string;
  homeDir?: string;
  geminiDir?: string;
}

export function resolveSwitchGeminiDir(ctx: SwitchGeminiDirSource): string | undefined {
  const defaultPaths = getPlatform().getDefaultPaths();
  return ctx.geminiDir
    ?? (ctx.homeDir ? join(ctx.homeDir, '.gemini') : undefined)
    ?? (pathsEqual(ctx.stateDir, defaultPaths.stateDir) ? defaultPaths.defaultGeminiDir : undefined);
}

export function getAllowedUnifiedFlagPaths(ctx: SwitchGeminiDirSource): string[] {
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  if (!baseGeminiDir) return [];
  return [
    join(baseGeminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING),
    join(baseGeminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE),
  ];
}

export function isAllowedUnifiedFlagPath(ctx: SwitchGeminiDirSource, candidatePath: string): boolean {
  return getAllowedUnifiedFlagPaths(ctx).some(allowed => pathsEqual(allowed, candidatePath));
}

export async function isUnifiedSessionFlagPresent(geminiDir: string): Promise<boolean> {
  const candidates = [
    join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING),
    join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE),
  ];
  for (const flagPath of candidates) {
    try {
      await getPlatform().assertOwnedPath(flagPath, 'file');
      return true;
    } catch {}
  }
  return false;
}

async function inspectOptionalRegularOwnedFlag(filePath: string): Promise<boolean> {
  try {
    await getPlatform().assertOwnedPath(filePath, 'file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw new Error(bt('switch.err.invalid_login_file'));
  }
}

async function createUnifiedFlagFile(filePath: string): Promise<void> {
  const alreadyExists = await inspectOptionalRegularOwnedFlag(filePath);
  if (alreadyExists) return;
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    const handle = await open(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const ok = await inspectOptionalRegularOwnedFlag(filePath);
      if (ok) return;
    }
    throw error;
  }
}

async function removeUnifiedFlagFile(filePath: string): Promise<void> {
  const exists = await inspectOptionalRegularOwnedFlag(filePath);
  if (!exists) return;
  await unlinkFileWithRetry(filePath);
}

export async function applyUnifiedFlagSnapshots(
  snapshots: UnifiedFlagSnapshot[] | undefined,
  targetDirection: 'before' | 'after',
): Promise<void> {
  if (!snapshots || snapshots.length === 0) return;
  let firstError: unknown = null;
  for (const snap of snapshots) {
    const shouldExist = targetDirection === 'after' ? snap.existsAfter : snap.existedBefore;
    try {
      if (shouldExist) await createUnifiedFlagFile(snap.path);
      else await removeUnifiedFlagFile(snap.path);
    } catch (error) {
      if (firstError === null) firstError = error;
    }
  }
  if (firstError !== null) throw firstError;
}

export interface KeychainSlotTransitionPlan {
  targetUnified: boolean;
  /** Legacy -> Legacy 且无任何 unified 状态残留时为 false，保持旧 journal 格式零变动 */
  hasUnifiedTransition: boolean;
  legacyKeychainUntouched: boolean;
  keychainBefore: string | null;
  keychainAfter: string;
  keychainAfterDigest?: string;
  unifiedKeychainBefore: string | null;
  unifiedKeychainAfter: string | null;
  unifiedKeychainAfterDigest?: string;
  unifiedFlagSnapshots: UnifiedFlagSnapshot[];
}

export async function planKeychainSlotTransition(
  ctx: SwitchGeminiDirSource,
  keychain: KeychainAdapter,
  acc: KeychainSyncAccount,
): Promise<KeychainSlotTransitionPlan> {
  const targetUnified = isUnifiedOauthAccount(acc);
  const encoding = keychain.payloadEncoding ?? 'go-keyring-base64';
  const encodedPayload = encodeKeychainOauthPayload(acc, encoding);
  const unifiedKeychainBefore = await keychain.readPassword(
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  );
  const baseGeminiDir = resolveSwitchGeminiDir(ctx);
  const unifiedFlagSnapshots: UnifiedFlagSnapshot[] = [];

  if (baseGeminiDir) {
    const keyringFlagPath = join(baseGeminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING);
    const fileFlagPath = join(baseGeminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE);
    const keyringFlagExists = await inspectOptionalRegularOwnedFlag(keyringFlagPath);
    const fileFlagExists = await inspectOptionalRegularOwnedFlag(fileFlagPath);

    if (targetUnified) {
      const keyringUnavailablePath = join(baseGeminiDir, 'cache', ANTIGRAVITY_KEYRING_UNAVAILABLE_MARKER);
      const unifiedTokenFilePath = join(baseGeminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
      const fileModeActive = fileFlagExists
        || await inspectOptionalRegularOwnedFlag(keyringUnavailablePath).catch(() => false)
        || await inspectOptionalRegularOwnedFlag(unifiedTokenFilePath).catch(() => false);

      unifiedFlagSnapshots.push({
        path: keyringFlagPath,
        existedBefore: keyringFlagExists,
        existsAfter: true,
      });
      if (fileModeActive) {
        unifiedFlagSnapshots.push({
          path: fileFlagPath,
          existedBefore: fileFlagExists,
          existsAfter: true,
        });
      }
    } else {
      if (keyringFlagExists) {
        unifiedFlagSnapshots.push({
          path: keyringFlagPath,
          existedBefore: true,
          existsAfter: false,
        });
      }
      if (fileFlagExists) {
        unifiedFlagSnapshots.push({
          path: fileFlagPath,
          existedBefore: true,
          existsAfter: false,
        });
      }
    }
  }

  if (targetUnified) {
    return {
      targetUnified: true,
      hasUnifiedTransition: true,
      legacyKeychainUntouched: true,
      keychainBefore: null,
      keychainAfter: '',
      keychainAfterDigest: undefined,
      unifiedKeychainBefore,
      unifiedKeychainAfter: encodedPayload,
      unifiedKeychainAfterDigest: digestSecretValue(encodedPayload),
      unifiedFlagSnapshots,
    };
  }

  const keychainBefore = await keychain.readPassword(
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  );
  const hasUnifiedTransition = unifiedKeychainBefore !== null || unifiedFlagSnapshots.length > 0;
  return {
    targetUnified: false,
    hasUnifiedTransition,
    legacyKeychainUntouched: false,
    keychainBefore,
    keychainAfter: encodedPayload,
    keychainAfterDigest: digestSecretValue(encodedPayload),
    unifiedKeychainBefore,
    unifiedKeychainAfter: null,
    unifiedKeychainAfterDigest: undefined,
    unifiedFlagSnapshots,
  };
}

export async function applyKeychainSlotTransition(
  keychain: KeychainAdapter,
  plan: KeychainSlotTransitionPlan,
): Promise<void> {
  if (!plan.legacyKeychainUntouched) {
    await keychain.writePassword(
      ANTIGRAVITY_KEYCHAIN_SERVICE,
      ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
      plan.keychainAfter,
    );
  }
  if (plan.hasUnifiedTransition) {
    if (plan.unifiedKeychainAfter !== null) {
      await keychain.writePassword(
        ANTIGRAVITY_KEYCHAIN_SERVICE,
        ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
        plan.unifiedKeychainAfter,
      );
    } else if (plan.unifiedKeychainBefore !== null) {
      await keychain.deletePassword(
        ANTIGRAVITY_KEYCHAIN_SERVICE,
        ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
      );
    }
    await applyUnifiedFlagSnapshots(plan.unifiedFlagSnapshots, 'after');
  }
}

export interface UnifiedKeychainRestoreSpec {
  legacyKeychainUntouched?: boolean;
  unifiedKeychainBefore?: string | null;
  unifiedKeychainAfter?: string | null;
  unifiedKeychainAfterDigest?: string;
  unifiedFlagSnapshots?: UnifiedFlagSnapshot[];
}

export function hasRecordedUnifiedSlotState(spec?: UnifiedKeychainRestoreSpec): boolean {
  if (!spec) return false;
  return Boolean(
    spec.legacyKeychainUntouched
    || spec.unifiedKeychainBefore !== undefined
    || spec.unifiedKeychainAfter !== undefined
    || spec.unifiedKeychainAfterDigest !== undefined
    || (spec.unifiedFlagSnapshots && spec.unifiedFlagSnapshots.length > 0),
  );
}

export function matchesRecordedKeychainValue(
  current: string | null,
  before: string | null,
  after: string | null | undefined,
  afterDigest?: string,
): { matchesBefore: boolean; matchesAfter: boolean } {
  const matchesBefore = current === before;
  const matchesAfter = after === null
    ? current === null
    : Boolean(
        (after && after !== '[REDACTED]' && current === after)
        || (afterDigest && current !== null && verifySecretDigest(current, afterDigest)),
      );
  return { matchesBefore, matchesAfter };
}
