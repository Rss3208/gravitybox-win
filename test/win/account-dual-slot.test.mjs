import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountsManager, MockKeychainAdapter, buildGoOauthPayload } from '../../dist/accounts.js';
import { AccountSwitchService } from '../../dist/account-switch.js';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  decodeKeychainSecretToJson,
  encodeKeychainOauthPayload,
} from '../../dist/account-keychain.js';
import { digestSecretValue, verifySecretDigest } from '../../dist/account-switch-slots.js';
import { Win32CredentialAdapter } from '../../dist/platform/win32.js';
import { createMockWinHelperClient, createWinTestSandbox } from './helpers.mjs';

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test('U-011: Antigravity 2.40 Unified 槽位激活时 saveCurrentAccount 优先读取 antigravity-unified 并持久化 unified=true', async (t) => {
  const sandbox = await createWinTestSandbox('gb-dual-slot-save-');
  t.after(() => sandbox.cleanup());

  await mkdir(sandbox.geminiDir, { recursive: true });
  await writeFile(join(sandbox.geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING), '');

  const nowSec = Math.floor(Date.now() / 1000);
  const keychain = new MockKeychainAdapter();
  await keychain.writePassword(
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
    encodeKeychainOauthPayload({
      email: 'stale-legacy@example.invalid',
      token: { access_token: 'legacy-at', refresh_token: '1//legacy-rt', expiry_timestamp: nowSec + 3600 },
    }),
  );
  await keychain.writePassword(
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
    encodeKeychainOauthPayload({
      email: 'fresh-unified@example.invalid',
      token: { access_token: 'unified-at', refresh_token: '1//unified-rt', expiry_timestamp: nowSec + 3600, unified: true },
    }),
  );

  const mgr = new AccountsManager(sandbox.stateDir);
  const saved = await mgr.saveCurrentAccount({
    keychain,
    homeDir: sandbox.homeDir,
    appSupportDir: sandbox.roamingAppData,
  });

  assert.equal(saved.email, 'fresh-unified@example.invalid');
  assert.equal(saved.token.refresh_token, '1//unified-rt');
  assert.equal(saved.token.unified, true);
});

test('U-011: Legacy <-> Unified 双向切号、加盐 scrypt:v1 摘要、陈旧 unified 文件清理与完整回滚', async (t) => {
  const sandbox = await createWinTestSandbox('gb-dual-slot-switch-');
  t.after(() => sandbox.cleanup());

  await mkdir(sandbox.geminiDir, { recursive: true });
  await mkdir(join(sandbox.profileDir, 'User', 'globalStorage'), { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const keychain = new MockKeychainAdapter();
  const initialLegacySecret = encodeKeychainOauthPayload({
    email: 'legacy@example.invalid',
    token: { access_token: 'legacy-at', refresh_token: '1//legacy-rt', expiry_timestamp: nowSec + 3600 },
  });
  await keychain.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY, initialLegacySecret);

  const mgr = new AccountsManager(sandbox.stateDir);
  const legacyAcc = await mgr.upsertAccount({
    email: 'legacy@example.invalid',
    accessToken: 'legacy-at',
    refreshToken: '1//legacy-rt',
    expiryTimestamp: nowSec + 3600,
    unified: false,
  });
  const unifiedAcc = await mgr.upsertAccount({
    email: 'unified@example.invalid',
    accessToken: 'unified-at',
    refreshToken: '1//unified-rt',
    expiryTimestamp: nowSec + 3600,
    unified: true,
  });
  await mgr.setCurrentAccount(legacyAcc.id);

  const svc = new AccountSwitchService(mgr, {
    stateDir: sandbox.stateDir,
    profile: sandbox.profileDir,
    homeDir: sandbox.homeDir,
    geminiDir: sandbox.geminiDir,
    keychain,
    isRunning: async () => false,
  });

  const flagPath = join(sandbox.geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING);
  const unifiedCliPath = join(sandbox.geminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
  assert.equal(await fileExists(flagPath), false);

  // 1) Legacy -> Unified
  const res1 = await svc.switchAccount(unifiedAcc.id);
  assert.equal(res1.switchedTo, 'unified@example.invalid');
  assert.equal(await fileExists(flagPath), true, '切入 Unified 后必须创建 unified-session 标志文件');
  assert.equal(
    await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY),
    initialLegacySecret,
    '切入 Unified 不应破坏 Legacy 槽位凭据',
  );
  const unifiedStored = await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
  assert.ok(unifiedStored);
  const unifiedParsed = JSON.parse(decodeKeychainSecretToJson(unifiedStored));
  assert.equal(unifiedParsed.id_token_email, 'unified@example.invalid');
  assert.equal(unifiedParsed.unified, true);

  const journalRaw = await readFile(join(sandbox.stateDir, 'account-switch-journal-stable.json'), 'utf8');
  const journal = JSON.parse(journalRaw);
  assert.equal(journal.keychainSlot, 'unified');
  assert.equal(journal.legacyKeychainUntouched, true);
  assert.equal(journal.unifiedKeychainAfter, '[REDACTED]');
  assert.equal(JSON.stringify(journal.after).includes('1//unified-rt'), false, '切号完成日志 after 不得包含目标 refresh_token 明文');
  assert.ok(journal.files.filter(f => !f.path.endsWith('accounts.json')).every(f => f.after === '[REDACTED_ACCOUNT]'));
  assert.match(journal.unifiedKeychainAfterDigest, /^scrypt:v1:[0-9a-f]{32}:[0-9a-f]{64}$/);

  // 2) 回滚 Unified -> Legacy
  await svc.rollback();
  assert.equal(await fileExists(flagPath), false, '回滚后必须移除新建的 unified-session 标志文件');
  assert.equal(await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED), null);
  assert.equal(await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY), initialLegacySecret);

  // 3) 再次切入 Unified，写入残留文件模式 token，再切回 Legacy 应清理残留 unified 文件
  await svc.switchAccount(unifiedAcc.id);
  await writeFile(unifiedCliPath, buildGoOauthPayload(unifiedAcc));
  assert.equal(await fileExists(unifiedCliPath), true);

  const res2 = await svc.switchAccount(legacyAcc.id);
  assert.equal(res2.switchedTo, 'legacy@example.invalid');
  assert.equal(await fileExists(flagPath), false, '切回 Legacy 必须清除 unified-session 标志文件');
  assert.equal(await fileExists(unifiedCliPath), false, '切回 Legacy 必须清除残留 unified token 文件');
  assert.equal(await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED), null);

  // 4) 回滚 Legacy -> Unified 恢复 unified 槽位与标志
  await svc.rollback();
  assert.equal(await fileExists(flagPath), true);
  assert.ok(await keychain.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED));
});

test('U-010: Win32CredentialAdapter 支持 gemini:antigravity-unified 读写删且 scrypt:v1 与旧版 SHA-256 摘要兼容', async () => {
  const helper = createMockWinHelperClient();
  const adapter = new Win32CredentialAdapter(() => helper);
  const encoded = encodeKeychainOauthPayload({
    email: 'win-unified@example.invalid',
    token: { access_token: 'win-at', refresh_token: '1//win-rt', expiry_timestamp: 1900000000, unified: true },
  });

  await adapter.writePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED, encoded);
  const writeCall = helper.calls.find(c => c.method === 'cred_write');
  assert.equal(writeCall.params.target, 'gemini:antigravity-unified');
  assert.ok(Buffer.byteLength(writeCall.params.secret, 'utf8') < 2560);

  const readBack = await adapter.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
  assert.equal(JSON.parse(decodeKeychainSecretToJson(readBack)).unified, true);

  await adapter.deletePassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED);
  assert.equal(await adapter.readPassword(ANTIGRAVITY_KEYCHAIN_SERVICE, ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED), null);

  const d = digestSecretValue('synthetic-secret');
  assert.equal(verifySecretDigest('synthetic-secret', d), true);
  assert.equal(verifySecretDigest('wrong-secret', d), false);
  const legacySha = createHash('sha256').update('legacy-secret').digest('hex');
  assert.equal(verifySecretDigest('legacy-secret', legacySha), true);
  assert.equal(verifySecretDigest('other-secret', legacySha), false);
});
