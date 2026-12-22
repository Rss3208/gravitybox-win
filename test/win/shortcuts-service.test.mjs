import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  scanShortcuts,
  applyShortcutDebugPort,
  restoreShortcutDebugPort,
  computeRestoredArguments,
} from '../../dist/platform/shortcuts.js';
import { WinHelperClient } from '../../dist/platform/win-helper-client.js';
import { createWinTestSandbox } from './helpers.mjs';

function createMockShortcutHelper(initialShortcuts, officialExePath) {
  const store = new Map();
  for (const item of initialShortcuts) {
    store.set(item.path.toLowerCase(), { ...item });
  }

  return {
    store,
    async request(method, params = {}) {
      if (method === 'shortcut_scan') {
        const list = [...store.values()].map(s => ({ ...s }));
        return { officialExePath, shortcuts: list };
      }
      if (method === 'shortcut_inspect') {
        const key = String(params.path || '').toLowerCase();
        const found = store.get(key);
        if (!found) throw new Error('Shortcut not found');
        return { ...found };
      }
      if (method === 'shortcut_set_args') {
        const key = String(params.path || '').toLowerCase();
        const found = store.get(key);
        if (!found) return { ok: false };
        found.arguments = String(params.arguments ?? '');
        return { ok: true, path: found.path, arguments: found.arguments };
      }
      if (method === 'shortcut_update') {
        const key = String(params.path || '').toLowerCase();
        const found = store.get(key);
        if (!found) return { ok: false };
        if (params.targetPath !== undefined) found.targetPath = String(params.targetPath);
        if (params.arguments !== undefined) found.arguments = String(params.arguments);
        if (params.workingDirectory !== undefined) found.workingDirectory = String(params.workingDirectory);
        if (params.iconPath !== undefined) found.iconPath = String(params.iconPath);
        if (params.iconIndex !== undefined) found.iconIndex = Number(params.iconIndex);
        return { ok: true };
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  };
}

test('T-024: 快捷方式服务覆盖空参数、已有自定义参数、重复应用幂等、用户后续加参还原与非官方/Insiders 拒改 5 类场景', async (t) => {
  const sandbox = await createWinTestSandbox('gb-shortcuts-');
  t.after(() => sandbox.cleanup());

  const officialExe = join(sandbox.appRoot, 'Antigravity.exe');
  const desktopEmptyLnk = join(sandbox.homeDir, 'Desktop', 'Antigravity.lnk');
  const startMenuCustomLnk = join(sandbox.roamingAppData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk');
  const insidersLnk = join(sandbox.homeDir, 'Desktop', 'Antigravity - Insiders.lnk');
  const thirdPartyLnk = join(sandbox.homeDir, 'Desktop', 'Notepad.lnk');

  const helper = createMockShortcutHelper(
    [
      {
        path: desktopEmptyLnk,
        location: 'desktop',
        name: 'Antigravity',
        targetPath: officialExe,
        arguments: '',
      },
      {
        path: startMenuCustomLnk,
        location: 'start-menu',
        name: 'Antigravity',
        targetPath: officialExe,
        arguments: '--disable-gpu-sandbox --locale=zh-CN',
      },
      {
        path: insidersLnk,
        location: 'desktop',
        name: 'Antigravity - Insiders',
        targetPath: join(sandbox.localAppData, 'Programs', 'Antigravity - Insiders', 'Antigravity - Insiders.exe'),
        arguments: '',
      },
      {
        path: thirdPartyLnk,
        location: 'desktop',
        name: 'Notepad',
        targetPath: 'C:\\Windows\\System32\\notepad.exe',
        arguments: '',
      },
    ],
    officialExe
  );

  // 1. 扫描：严格过滤掉 Insiders 与非官方目标，仅返回官方正式版快捷方式
  const scanned1 = await scanShortcuts({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
  });
  assert.equal(scanned1.length, 2, '应仅扫描出 2 个官方正式版快捷方式');
  assert.deepEqual(
    scanned1.map(s => s.path),
    [desktopEmptyLnk, startMenuCustomLnk]
  );
  assert.equal(scanned1[0].hasDebugPort, false);
  assert.equal(scanned1[0].hasBackup, false);

  // 2. 尝试显式传入 Insiders / 非官方 .lnk 应用补参：必须拒改并计入 failed
  const rejectRes = await applyShortcutDebugPort({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
    paths: [insidersLnk, thirdPartyLnk],
  });
  assert.equal(rejectRes.updated.length, 0);
  assert.equal(rejectRes.failed.length, 2, '非官方或 Insiders 快捷方式必须拒绝修改');
  assert.equal(helper.store.get(insidersLnk.toLowerCase()).arguments, '');
  assert.equal(helper.store.get(thirdPartyLnk.toLowerCase()).arguments, '');

  // 3. 正常应用补参（覆盖场景①空参数 与 场景②已有自定义参数）
  const applyRes1 = await applyShortcutDebugPort({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(applyRes1.updated, [desktopEmptyLnk, startMenuCustomLnk]);
  assert.deepEqual(applyRes1.skipped, []);
  assert.deepEqual(applyRes1.failed, []);
  assert.equal(
    helper.store.get(desktopEmptyLnk.toLowerCase()).arguments,
    '--remote-debugging-port=0'
  );
  assert.equal(
    helper.store.get(startMenuCustomLnk.toLowerCase()).arguments,
    '--disable-gpu-sandbox --locale=zh-CN --remote-debugging-port=0'
  );

  // 核对 shortcut-backups.json 持久化结构
  const backupDoc1 = JSON.parse(
    await readFile(join(sandbox.stateDir, 'shortcut-backups.json'), 'utf8')
  );
  assert.equal(backupDoc1.schema, 2);
  assert.equal(backupDoc1.entries.length, 2);
  assert.equal(backupDoc1.entries[0].originalArguments, '');
  assert.equal(backupDoc1.entries[0].appliedArguments, '--remote-debugging-port=0');
  assert.equal(backupDoc1.entries[1].originalArguments, '--disable-gpu-sandbox --locale=zh-CN');

  // 4. 场景③：重复应用幂等跳过，不重复追加 --remote-debugging-port=0，也不破坏原始备份
  const applyRes2 = await applyShortcutDebugPort({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(applyRes2.updated, []);
  assert.deepEqual(applyRes2.skipped, [desktopEmptyLnk, startMenuCustomLnk]);
  assert.equal(
    helper.store.get(desktopEmptyLnk.toLowerCase()).arguments,
    '--remote-debugging-port=0'
  );

  // 5. 场景④：用户在补参后又手动向桌面快捷方式追加了自定义参数 `--max-old-space-size=4096`
  helper.store.get(desktopEmptyLnk.toLowerCase()).arguments =
    '--remote-debugging-port=0 --max-old-space-size=4096';

  const restoreRes = await restoreShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(restoreRes.restored, [desktopEmptyLnk, startMenuCustomLnk]);
  assert.deepEqual(restoreRes.failed, []);

  // 桌面快捷方式保留了用户后续新增的 `--max-old-space-size=4096`，同时移除了 `--remote-debugging-port=0`
  assert.equal(
    helper.store.get(desktopEmptyLnk.toLowerCase()).arguments,
    '--max-old-space-size=4096'
  );
  // 开始菜单快捷方式无损恢复为最初的 `--disable-gpu-sandbox --locale=zh-CN`
  assert.equal(
    helper.store.get(startMenuCustomLnk.toLowerCase()).arguments,
    '--disable-gpu-sandbox --locale=zh-CN'
  );

  // 还原后备份记录已清空
  const backupDocAfter = JSON.parse(
    await readFile(join(sandbox.stateDir, 'shortcut-backups.json'), 'utf8')
  );
  assert.deepEqual(backupDocAfter.entries, []);
  assert.equal(
    computeRestoredArguments('', '--remote-debugging-port=0', '--foo --remote-debugging-port=0 --bar'),
    '--foo --bar'
  );
});

test('T-024: Windows 实机 WinHelper COM IShellLinkW .lnk 创建、补参与无损还原闭环', { skip: process.platform !== 'win32' }, async (t) => {
  const sandbox = await createWinTestSandbox('gb-shortcuts-real-');
  const client = new WinHelperClient();
  t.after(async () => {
    await client.close();
    await sandbox.cleanup();
  });

  const officialExe = join(sandbox.appRoot, 'Antigravity.exe');
  const lnkPath = join(sandbox.stateDir, 'Antigravity.lnk');
  await client.request('shortcut_create', {
    path: lnkPath,
    targetPath: officialExe,
    arguments: '--user-arg=1',
    workingDirectory: sandbox.appRoot,
  });

  const mockScanWrap = {
    async request(method, params) {
      if (method === 'shortcut_scan') {
        const info = await client.request('shortcut_inspect', { path: lnkPath });
        return {
          officialExePath: officialExe,
          shortcuts: [{ ...info, location: 'desktop', name: 'Antigravity' }],
        };
      }
      return client.request(method, params);
    },
  };

  const applied = await applyShortcutDebugPort({
    helper: mockScanWrap,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(applied.updated, [lnkPath]);

  const inspectedDuring = await client.request('shortcut_inspect', { path: lnkPath });
  assert.equal(inspectedDuring.arguments, '--user-arg=1 --remote-debugging-port=0');
  assert.equal(inspectedDuring.hasDebugPort, true);

  const restored = await restoreShortcutDebugPort({
    helper: mockScanWrap,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(restored.restored, [lnkPath]);

  const inspectedAfter = await client.request('shortcut_inspect', { path: lnkPath });
  assert.equal(inspectedAfter.arguments, '--user-arg=1');
  assert.equal(inspectedAfter.hasDebugPort, false);
});

test('FO-004: companion 模式三态闭环、schema:1 升级兼容、漂移检测与非法目标拒改', async (t) => {
  const sandbox = await createWinTestSandbox('gb-shortcuts-fo004-');
  t.after(() => sandbox.cleanup());

  const officialExe = join(sandbox.appRoot, 'Antigravity.exe');
  const companionExe = join(sandbox.localAppData, 'Programs', 'GravityBox', 'GravityBox.exe');
  const movedCompanionExe = join(sandbox.localAppData, 'Programs', 'GravityBox-Moved', 'GravityBox.exe');
  const desktopLnk = join(sandbox.homeDir, 'Desktop', 'Antigravity.lnk');
  const gbSelfLnk = join(sandbox.homeDir, 'Desktop', 'GravityBox.lnk');

  // 写入占位 GravityBox.exe 以通过存在性校验
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(sandbox.localAppData, 'Programs', 'GravityBox'), { recursive: true });
  await mkdir(join(sandbox.localAppData, 'Programs', 'GravityBox-Moved'), { recursive: true });
  await writeFile(companionExe, 'MZ-GB');
  await writeFile(movedCompanionExe, 'MZ-GB-MOVED');

  const helper = createMockShortcutHelper(
    [
      {
        path: desktopLnk,
        location: 'desktop',
        name: 'Antigravity',
        targetPath: officialExe,
        arguments: '--reuse-window',
        workingDirectory: sandbox.appRoot,
        iconPath: '',
        iconIndex: 0,
      },
      {
        path: gbSelfLnk,
        location: 'desktop',
        name: 'GravityBox',
        targetPath: companionExe,
        arguments: '--minimized',
        workingDirectory: join(sandbox.localAppData, 'Programs', 'GravityBox'),
        iconPath: '',
        iconIndex: 0,
      },
    ],
    officialExe,
  );

  // 非法 companionExePath 必须拒绝
  await assert.rejects(() => applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: 'C:\\Windows\\System32\\cmd.exe',
  }));
  await assert.rejects(() => applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: '\\\\server\\share\\GravityBox.exe',
  }));

  // 1. official -> companion（空图标锁定为官方 exe,0）
  const toCompanion = await applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: companionExe,
  });
  assert.deepEqual(toCompanion.updated, [desktopLnk]);
  const entryDuring = helper.store.get(desktopLnk.toLowerCase());
  assert.equal(entryDuring.targetPath, companionExe);
  assert.equal(entryDuring.iconPath, officialExe);
  assert.equal(entryDuring.iconIndex, 0);
  assert.equal(entryDuring.workingDirectory, sandbox.appRoot);
  assert.equal(entryDuring.arguments, `--launch-antigravity --target "${officialExe}" -- --reuse-window`);

  // 重复应用幂等
  const toCompanionAgain = await applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: companionExe,
  });
  assert.deepEqual(toCompanionAgain.updated, []);
  assert.deepEqual(toCompanionAgain.skipped, [desktopLnk]);

  // 扫描识别 companion 且排除 GravityBox.lnk；切换 companionExePath 应检测 stale
  const scannedCompanion = await scanShortcuts({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
    companionExePath: companionExe,
  });
  assert.equal(scannedCompanion.length, 1);
  assert.equal(scannedCompanion[0].mode, 'companion');
  assert.equal(scannedCompanion[0].companionExeStale, false);
  assert.equal(scannedCompanion[0].hostResetDetected, false);

  const scannedStale = await scanShortcuts({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
    companionExePath: movedCompanionExe,
  });
  assert.equal(scannedStale[0].companionExeStale, true);

  // 2. companion -> debug-port（恢复官方 TargetPath/Icon 并补调试参数，保留首次 original*）
  const toDebug = await applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'debug-port',
  });
  assert.deepEqual(toDebug.updated, [desktopLnk]);
  const entryDebug = helper.store.get(desktopLnk.toLowerCase());
  assert.equal(entryDebug.targetPath, officialExe);
  assert.equal(entryDebug.iconPath, '');
  assert.equal(entryDebug.arguments, '--reuse-window --remote-debugging-port=0');

  // 3. debug-port -> companion -> restore -> official
  await applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: companionExe,
  });
  const backupMid = JSON.parse(await readFile(join(sandbox.stateDir, 'shortcut-backups.json'), 'utf8'));
  assert.equal(backupMid.schema, 2);
  assert.equal(backupMid.entries[0].originalArguments, '--reuse-window');
  assert.equal(backupMid.entries[0].originalTargetPath, officialExe);
  assert.equal(backupMid.entries[0].originalIconPath, '');

  // 模拟 Antigravity 更新覆盖 .lnk 回原生直启 -> hostResetDetected = true
  const backupSnapshot = await readFile(join(sandbox.stateDir, 'shortcut-backups.json'), 'utf8');
  helper.store.get(desktopLnk.toLowerCase()).targetPath = officialExe;
  helper.store.get(desktopLnk.toLowerCase()).arguments = '--reuse-window';
  const scannedReset = await scanShortcuts({
    helper,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
    companionExePath: companionExe,
  });
  assert.equal(scannedReset[0].mode, 'official');
  assert.equal(scannedReset[0].hostResetDetected, true);

  // 恢复 companion 状态后测试完整还原
  await writeFile(join(sandbox.stateDir, 'shortcut-backups.json'), backupSnapshot, 'utf8');
  helper.store.get(desktopLnk.toLowerCase()).targetPath = companionExe;
  helper.store.get(desktopLnk.toLowerCase()).arguments = `--launch-antigravity --target "${officialExe}" -- --reuse-window`;
  helper.store.get(desktopLnk.toLowerCase()).iconPath = officialExe;

  const restored = await restoreShortcutDebugPort({ helper, stateDir: sandbox.stateDir });
  assert.deepEqual(restored.restored, [desktopLnk]);
  const entryFinal = helper.store.get(desktopLnk.toLowerCase());
  assert.equal(entryFinal.targetPath, officialExe);
  assert.equal(entryFinal.arguments, '--reuse-window');
  assert.equal(entryFinal.iconPath, '');
  assert.equal(entryFinal.iconIndex, 0);

  // 4. schema:1 旧备份升级到 companion 再还原，不得丢失原始参数
  const legacyBackup = {
    schema: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
    entries: [
      {
        path: desktopLnk,
        location: 'desktop',
        targetPath: officialExe,
        originalArguments: '--legacy-flag',
        appliedArguments: '--legacy-flag --remote-debugging-port=0',
        originalSha256: 'abc',
        appliedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
  };
  await writeFile(join(sandbox.stateDir, 'shortcut-backups.json'), JSON.stringify(legacyBackup), 'utf8');
  helper.store.get(desktopLnk.toLowerCase()).arguments = '--legacy-flag --remote-debugging-port=0';

  await applyShortcutDebugPort({
    helper,
    stateDir: sandbox.stateDir,
    officialExePath: officialExe,
    mode: 'companion',
    companionExePath: companionExe,
  });
  const afterLegacyRestore = await restoreShortcutDebugPort({ helper, stateDir: sandbox.stateDir });
  assert.deepEqual(afterLegacyRestore.restored, [desktopLnk]);
  assert.equal(helper.store.get(desktopLnk.toLowerCase()).arguments, '--legacy-flag');
  assert.equal(helper.store.get(desktopLnk.toLowerCase()).targetPath, officialExe);
});

test('FO-004: Windows 实机 WinHelper companion 联动应用与完整无损还原闭环', { skip: process.platform !== 'win32' }, async (t) => {
  const sandbox = await createWinTestSandbox('gb-shortcuts-comp-real-');
  const client = new WinHelperClient();
  t.after(async () => {
    await client.close();
    await sandbox.cleanup();
  });

  const { mkdir } = await import('node:fs/promises');
  const officialExe = join(sandbox.appRoot, 'Antigravity.exe');
  const gbDir = join(sandbox.localAppData, 'Programs', 'GravityBox');
  await mkdir(gbDir, { recursive: true });
  const companionExe = join(gbDir, 'GravityBox.exe');
  await writeFile(companionExe, 'MZ-GB');
  const lnkPath = join(sandbox.stateDir, 'Antigravity.lnk');

  await client.request('shortcut_create', {
    path: lnkPath,
    targetPath: officialExe,
    arguments: '--reuse-window',
    workingDirectory: sandbox.appRoot,
  });

  const mockScanWrap = {
    async request(method, params) {
      if (method === 'shortcut_scan') {
        const info = await client.request('shortcut_inspect', { path: lnkPath });
        return {
          officialExePath: officialExe,
          shortcuts: [{ ...info, location: 'desktop', name: 'Antigravity' }],
        };
      }
      return client.request(method, params);
    },
  };

  const applied = await applyShortcutDebugPort({
    helper: mockScanWrap,
    officialExePath: officialExe,
    stateDir: sandbox.stateDir,
    mode: 'companion',
    companionExePath: companionExe,
  });
  assert.deepEqual(applied.updated, [lnkPath]);

  const inspectedCompanion = await client.request('shortcut_inspect', { path: lnkPath });
  assert.equal(inspectedCompanion.isCompanionLaunch, true);
  assert.equal(inspectedCompanion.targetPath.toLowerCase(), companionExe.toLowerCase());
  assert.equal(inspectedCompanion.iconPath.toLowerCase(), officialExe.toLowerCase());
  assert.equal(inspectedCompanion.iconIndex, 0);
  assert.equal(inspectedCompanion.workingDirectory.toLowerCase(), sandbox.appRoot.toLowerCase());

  const restored = await restoreShortcutDebugPort({
    helper: mockScanWrap,
    stateDir: sandbox.stateDir,
  });
  assert.deepEqual(restored.restored, [lnkPath]);

  const inspectedRestored = await client.request('shortcut_inspect', { path: lnkPath });
  assert.equal(inspectedRestored.isCompanionLaunch, false);
  assert.equal(inspectedRestored.targetPath.toLowerCase(), officialExe.toLowerCase());
  assert.equal(inspectedRestored.arguments, '--reuse-window');
  assert.equal(inspectedRestored.workingDirectory.toLowerCase(), sandbox.appRoot.toLowerCase());
  assert.equal(inspectedRestored.iconPath, '');
  assert.equal(inspectedRestored.iconIndex, 0);
});
